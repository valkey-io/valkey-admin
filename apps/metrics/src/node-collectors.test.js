import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("./epics/collector-rx.js", () => ({ startCollector: vi.fn() }))
vi.mock("./effects/ndjson-writer.js", () => ({ makeNdjsonWriter: vi.fn() }))

import { startCollector } from "./epics/collector-rx.js"
import { makeNodeCollectors } from "./node-collectors.js"

const cfg = {
  server: { data_dir: "/data/collectors/prod" },
  collector: { batch_ms: 100, batch_max: 10 },
  epics: [
    { name: "memory", poll_ms: 5000, data_retention_mb: 15 },
    { name: "cpu", poll_ms: 5000, data_retention_mb: 5 },
    { name: "monitor", data_retention_mb: 12 },
    { name: "slowlog_len", poll_ms: 60000, data_retention_mb: 3 },
  ],
}

describe("makeNodeCollectors", () => {
  let writers
  let makeWriter

  beforeEach(() => {
    vi.clearAllMocks()
    writers = []
    makeWriter = vi.fn((dir, epic) => {
      const writer = {
        dir, epic: epic.name, rows: [], appendRows: vi.fn(async (rows) => { writer.rows.push(...rows) }), close: vi.fn(async () => {}),
      }
      writers.push(writer)
      return writer
    })
  })

  afterEach(() => vi.useRealTimers())

  const sinkOf = (epicName) => startCollector.mock.calls.find(([options]) => options.name === epicName)[0].writer

  it("starts one poller for each epic with a fetcher, and none for monitor", async () => {
    const fetcher = { memory: vi.fn(), cpu: vi.fn() }
    await makeNodeCollectors({ cfg, fetcher, makeWriter }).start()
    expect(startCollector.mock.calls.map(([options]) => options.name)).toEqual(["memory", "cpu"])
    expect(startCollector.mock.calls[0][0]).toMatchObject({ pollMs: 5000, fetch: fetcher.memory, batchMs: 100, batchMax: 10 })
  })

  it("writes the first fetch of each epic at once, before the first batch", async () => {
    const fetcher = { memory: vi.fn(async () => [{ nodeId: "a", row: { ts: 1, metric: "used_memory", value: 1 } }]) }
    const collectors = makeNodeCollectors({ cfg, fetcher, makeWriter })
    await collectors.start()
    expect(fetcher.memory).toHaveBeenCalledTimes(1)
    expect(writers.map((w) => [w.dir, w.rows.length])).toEqual([["/data/collectors/prod/a", 1]])
    expect(startCollector).toHaveBeenCalledTimes(1)
    expect(collectors.nodeMeta("a", "memory").lastUpdatedAt).toEqual(expect.any(Number))
  })

  it("starts the poller even when the first fetch fails", async () => {
    const fetcher = { memory: vi.fn(async () => { throw new Error("timed out") }) }
    await makeNodeCollectors({ cfg, fetcher, makeWriter }).start()
    expect(startCollector).toHaveBeenCalledTimes(1)
    expect(writers).toHaveLength(0)
  })

  it("writes the rows of each node to its own directory", async () => {
    await makeNodeCollectors({ cfg, fetcher: { memory: vi.fn() }, makeWriter }).start()
    await sinkOf("memory").appendRows([
      { nodeId: "10-0-0-1-7001", row: { ts: 1, metric: "used_memory", value: 1 } },
      { nodeId: "10-0-0-2-7002", row: { ts: 1, metric: "used_memory", value: 2 } },
      { nodeId: "10-0-0-1-7001", row: { ts: 2, metric: "used_memory", value: 3 } },
    ])
    expect(writers.map((w) => w.dir)).toEqual(["/data/collectors/prod/10-0-0-1-7001", "/data/collectors/prod/10-0-0-2-7002"])
    expect(writers[0].rows.map((r) => r.value)).toEqual([1, 3])
    expect(writers[1].rows.map((r) => r.value)).toEqual([2])
    expect(writers[0].appendRows).toHaveBeenCalledTimes(1)
  })

  it("keeps one writer for each node and epic", async () => {
    await makeNodeCollectors({ cfg, fetcher: { memory: vi.fn(), cpu: vi.fn() }, makeWriter }).start()
    const row = { nodeId: "10-0-0-1-7001", row: { ts: 1 } }
    await sinkOf("memory").appendRows([row])
    await sinkOf("memory").appendRows([row])
    await sinkOf("cpu").appendRows([row])
    expect(writers.map((w) => `${w.dir}|${w.epic}`)).toEqual([
      "/data/collectors/prod/10-0-0-1-7001|memory",
      "/data/collectors/prod/10-0-0-1-7001|cpu",
    ])
  })

  it("closes the writers of a removed node, and opens new ones if it comes back", async () => {
    const collectors = makeNodeCollectors({ cfg, fetcher: { memory: vi.fn() }, makeWriter })
    await collectors.start()
    await sinkOf("memory").appendRows([{ nodeId: "a", row: { ts: 1 } }, { nodeId: "b", row: { ts: 1 } }])
    await collectors.removeNode("a")
    expect(writers[0].close).toHaveBeenCalled()
    expect(writers[1].close).not.toHaveBeenCalled()
    expect(collectors.nodeMeta("a", "memory")).toBeUndefined()
    await sinkOf("memory").appendRows([{ nodeId: "a", row: { ts: 2 } }])
    expect(writers).toHaveLength(3)
  })

  it("keeps the last update of each epic and node, and the error of a node", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1000)
    const collectors = makeNodeCollectors({ cfg, fetcher: { memory: vi.fn() }, makeWriter })
    await collectors.start()
    expect(collectors.epicMeta("memory")).toEqual({ isRunning: true, lastUpdatedAt: null, nextCycleAt: 6000 })
    vi.setSystemTime(2000)
    await sinkOf("memory").appendRows([{ nodeId: "a", row: { ts: 1 } }])
    expect(collectors.epicMeta("memory")).toEqual({ isRunning: true, lastUpdatedAt: 2000, nextCycleAt: 7000 })
    expect(collectors.nodeMeta("a", "memory")).toEqual({ lastUpdatedAt: 2000 })
    collectors.onNodeResult("a", "memory", "timed out")
    expect(collectors.nodeMeta("a", "memory")).toEqual({ lastUpdatedAt: 2000, error: "timed out", unavailable: false })
    collectors.onNodeResult("a", "memory", "slot stats are off", true)
    expect(collectors.nodeMeta("a", "memory")).toMatchObject({ error: "slot stats are off", unavailable: true })
    collectors.onNodeResult("a", "memory", null, true)
    expect(collectors.nodeMeta("a", "memory")).toMatchObject({ error: null, unavailable: false })
    expect(collectors.nodeMeta("__proto__", "memory")).toBeUndefined()
  })

  it("writes each key scan at once, and does not wait for the first scan at start", async () => {
    const scanCfg = { ...cfg, epics: [{ name: "bigkeys", poll_ms: 600000 }, { name: "memory", poll_ms: 5000 }] }
    const bigkeys = vi.fn(() => new Promise(() => {}))
    const memory = vi.fn(async () => [])
    const collectors = makeNodeCollectors({ cfg: scanCfg, fetcher: { bigkeys, memory }, makeWriter })
    await collectors.start()
    expect(bigkeys).not.toHaveBeenCalled()
    expect(memory).toHaveBeenCalledTimes(1)
    const options = (name) => startCollector.mock.calls.find(([o]) => o.name === name)[0]
    expect(options("bigkeys")).toMatchObject({ pollMs: 600000, batchMax: 1 })
    expect(options("memory")).toMatchObject({ batchMax: 10 })
  })

  it("stops every poller and closes every writer", async () => {
    const stop = vi.fn()
    startCollector.mockReturnValue(stop)
    const collectors = makeNodeCollectors({ cfg, fetcher: { memory: vi.fn(), cpu: vi.fn() }, makeWriter })
    await collectors.start()
    await sinkOf("memory").appendRows([{ nodeId: "a", row: { ts: 1 } }])
    await collectors.stop()
    expect(stop).toHaveBeenCalledTimes(2)
    expect(writers[0].close).toHaveBeenCalled()
  })
})
