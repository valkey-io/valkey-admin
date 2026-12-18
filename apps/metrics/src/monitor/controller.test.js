import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { firstValueFrom } from "rxjs"

vi.mock("../effects/monitor-stream.js", () => ({ collectLogs: vi.fn() }))

import { DEFAULT_MAX_RUN_MS, MonitorNotConfigured, makeMonitorController } from "./controller.js"

const A = { nodeId: "10-0-0-1-7001", host: "10.0.0.1", port: 7001 }
const B = { nodeId: "10-0-0-2-7002", host: "10.0.0.2", port: 7002 }
const epic = { name: "monitor", monitoringDuration: 1000, monitoringInterval: 2000, maxCommandsPerRun: 50 }

/**
 * A fake MONITOR connection for each node. `collect` waits for the run to
 * end (the duration or the abort), then returns the rows of that node.
 */
const setup = ({
  targets = [A, B], connectImpl, rowsFor = (target) => [{ ts: 1, args: ["GET", `k:${target.port}`] }], epicFields = {},
} = {}) => {
  const handles = []
  const connect = vi.fn(connectImpl ?? (async (target) => {
    const handle = { target, monitor: { disconnect: vi.fn(async () => {}) } }
    handles.push(handle)
    return handle
  }))
  const collect = vi.fn(async (handle, limits, abort$) => {
    await Promise.race([
      new Promise((resolve) => setTimeout(resolve, limits.monitoringDuration)),
      firstValueFrom(abort$, { defaultValue: undefined }),
    ])
    await handle.monitor.disconnect()
    return rowsFor(handle.target)
  })
  const appended = []
  const appendRows = vi.fn(async (nodeId, rows) => { appended.push({ nodeId, rows }) })
  const log = { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }
  const controller = makeMonitorController({
    targets: () => targets, connect, collect, appendRows, epic: { ...epic, ...epicFields }, log,
  })
  return { controller, connect, collect, appendRows, appended, handles, log }
}

describe("makeMonitorController", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(10_000)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("is stopped at first, with no start and no stop", () => {
    const { controller } = setup()
    expect(controller.state()).toMatchObject({
      running: false, startedBy: null, startedAt: null, stoppedBy: null, stoppedAt: null, willCompleteAt: null,
    })
  })

  it("runs one MONITOR run for all collected nodes, with the limits of the settings", async () => {
    const { controller, connect, collect, appended } = setup()
    controller.start("alice")
    await vi.advanceTimersByTimeAsync(0)
    expect(connect.mock.calls.map(([t]) => t.nodeId)).toEqual([A.nodeId, B.nodeId])
    expect(collect.mock.calls[0][1]).toEqual({ monitoringDuration: 1000, maxCommandsPerRun: 50 })

    await vi.advanceTimersByTimeAsync(1000)
    expect(appended.map((a) => a.nodeId).sort()).toEqual([A.nodeId, B.nodeId])
    expect(appended.find((a) => a.nodeId === A.nodeId).rows).toEqual([{ ts: 1, args: ["GET", "k:7001"] }])
    await controller.shutdown()
  })

  it("records who started the run and when, and the end of the current run", async () => {
    const { controller } = setup()
    expect(controller.start("alice")).toMatchObject({ running: true, startedBy: "alice", startedAt: 10_000 })
    await vi.advanceTimersByTimeAsync(0)
    expect(controller.state().willCompleteAt).toBe(11_000)
    await controller.shutdown()
  })

  it("does nothing on a start while running, and keeps the first user", async () => {
    const { controller, connect } = setup()
    controller.start("alice")
    await vi.advanceTimersByTimeAsync(0)
    vi.setSystemTime(10_500)
    expect(controller.start("bob")).toMatchObject({ running: true, startedBy: "alice", startedAt: 10_000 })
    await vi.advanceTimersByTimeAsync(0)
    expect(connect).toHaveBeenCalledTimes(2)
    await controller.shutdown()
  })

  it("repeats the run every monitoringInterval with a new connection to each node", async () => {
    const { controller, connect, handles } = setup()
    controller.start("alice")
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(2000)
    expect(connect).toHaveBeenCalledTimes(4)
    expect(new Set(handles).size).toBe(4)
    expect(handles.slice(0, 2).every((h) => h.monitor.disconnect.mock.calls.length > 0)).toBe(true)
    await controller.shutdown()
  })

  it("stops for every user, records who stopped it, and disconnects at once", async () => {
    const { controller, handles, connect } = setup()
    controller.start("alice")
    await vi.advanceTimersByTimeAsync(0)
    vi.setSystemTime(10_300)
    const state = controller.stop("bob")
    expect(state).toMatchObject({
      running: false, startedBy: "alice", startedAt: 10_000, stoppedBy: "bob", stoppedAt: 10_300, willCompleteAt: null,
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(handles.every((h) => h.monitor.disconnect.mock.calls.length > 0)).toBe(true)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(connect).toHaveBeenCalledTimes(2)
  })

  it("keeps the last stop after a new start", async () => {
    const { controller } = setup()
    controller.start("alice")
    controller.stop("bob")
    vi.setSystemTime(20_000)
    expect(controller.start("carol")).toMatchObject({
      running: true, startedBy: "carol", startedAt: 20_000, stoppedBy: "bob", stoppedAt: 10_000,
    })
    await controller.shutdown()
  })

  it("does nothing on a stop while stopped", () => {
    const { controller } = setup()
    expect(controller.stop("bob")).toMatchObject({ running: false, stoppedBy: null, stoppedAt: null })
  })

  it("keeps the other nodes running when one node fails, and tries it again in the next run", async () => {
    let failB = true
    const handles = []
    const { controller, appended, log } = setup({
      connectImpl: async (target) => {
        if (target.port === 7002 && failB) throw new Error("connect ECONNREFUSED")
        const handle = { target, monitor: { disconnect: vi.fn(async () => {}) } }
        handles.push(handle)
        return handle
      },
    })
    controller.start("alice")
    await vi.advanceTimersByTimeAsync(1000)
    expect(appended.map((a) => a.nodeId)).toEqual([A.nodeId])
    expect(controller.state().nodes).toEqual(expect.arrayContaining([
      expect.objectContaining({ nodeId: B.nodeId, error: "connect ECONNREFUSED" }),
    ]))

    failB = false
    await vi.advanceTimersByTimeAsync(2000)
    expect(appended.filter((a) => a.nodeId === B.nodeId)).toHaveLength(1)
    expect(controller.state().nodes.find((n) => n.nodeId === B.nodeId).error).toBeNull()
    expect(log.warn).toHaveBeenCalledTimes(1)
    await controller.shutdown()
  })

  it("does not wait for a node whose connection never opens", async () => {
    const late = []
    const { controller, appended } = setup({
      connectImpl: async (target) => {
        const handle = { target, monitor: { disconnect: vi.fn(async () => {}) } }
        if (target.port === 7002) {
          late.push(handle)
          return new Promise(() => {})
        }
        return handle
      },
    })
    controller.start("alice")
    // The run of node B gives up after the duration and the connect grace.
    await vi.advanceTimersByTimeAsync(1000 + 15_000 + 2000)
    expect(appended.filter((a) => a.nodeId === A.nodeId).length).toBeGreaterThanOrEqual(2)
    expect(controller.state().nodes.find((n) => n.nodeId === B.nodeId).error).toMatch(/did not finish/)
    const stopped = controller.shutdown()
    await vi.advanceTimersByTimeAsync(2000)
    await stopped
  })

  it("closes a connection that opens after its run gave up", async () => {
    const releases = []
    const handle = { target: B, monitor: { disconnect: vi.fn(async () => {}) } }
    const { controller } = setup({
      targets: [B],
      connectImpl: () => new Promise((resolve) => { releases.push(() => resolve(handle)) }),
    })
    controller.start("alice")
    await vi.advanceTimersByTimeAsync(1000 + 15_000)
    // The first run gave up. Its connection opens now.
    releases[0]()
    await vi.advanceTimersByTimeAsync(0)
    expect(handle.monitor.disconnect).toHaveBeenCalled()
    const stopped = controller.shutdown()
    await vi.advanceTimersByTimeAsync(2000)
    await stopped
  })

  it("uses the targets of the moment for each run", async () => {
    const targets = [A]
    const { controller, connect } = setup({ targets })
    controller.start("alice")
    await vi.advanceTimersByTimeAsync(0)
    targets.push(B)
    await vi.advanceTimersByTimeAsync(2000)
    expect(connect.mock.calls.map(([t]) => t.nodeId)).toEqual([A.nodeId, A.nodeId, B.nodeId])
    await controller.shutdown()
  })

  it("stops MONITOR when the collector stops, waits for the connections to close, and keeps the last stop", async () => {
    const { controller, handles, connect } = setup()
    controller.start("alice")
    controller.stop("bob")
    controller.start("alice")
    await vi.advanceTimersByTimeAsync(0)
    await controller.shutdown()
    expect(controller.state()).toMatchObject({ running: false, stoppedBy: "bob" })
    expect(handles.every((h) => h.monitor.disconnect.mock.calls.length > 0)).toBe(true)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(connect).toHaveBeenCalledTimes(2)
  })

  it("stops the run by itself after maxRunMs, also with no user, and records the reason", async () => {
    const { controller, connect, handles, log } = setup({ epicFields: { maxRunMs: 60_000 } })
    expect(controller.start("alice")).toMatchObject({ running: true, willStopAt: 70_000, stopReason: null })
    await vi.advanceTimersByTimeAsync(59_000)
    expect(controller.state().running).toBe(true)
    const runsBefore = connect.mock.calls.length
    await vi.advanceTimersByTimeAsync(1_000)
    expect(controller.state()).toMatchObject({
      running: false, startedBy: "alice", stoppedBy: null, stoppedAt: 70_000, stopReason: "maxRunMs", willStopAt: null,
    })
    expect(handles.every((h) => h.monitor.disconnect.mock.calls.length > 0)).toBe(true)
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining("maxRunMs"))
    await vi.advanceTimersByTimeAsync(10_000)
    expect(connect.mock.calls.length).toBe(runsBefore)
  })

  it("uses 15 minutes when the epic sets no maxRunMs", async () => {
    const { controller } = setup()
    expect(DEFAULT_MAX_RUN_MS).toBe(15 * 60_000)
    expect(controller.start("alice").willStopAt).toBe(10_000 + DEFAULT_MAX_RUN_MS)
    await vi.advanceTimersByTimeAsync(DEFAULT_MAX_RUN_MS)
    expect(controller.state()).toMatchObject({ running: false, stopReason: "maxRunMs" })
  })

  it("starts a new maxRunMs at each start, and a user stop clears the timer", async () => {
    const { controller } = setup({ epicFields: { maxRunMs: 60_000 } })
    controller.start("alice")
    await vi.advanceTimersByTimeAsync(30_000)
    expect(controller.stop("bob")).toMatchObject({ stopReason: "user", stoppedBy: "bob" })
    controller.start("carol")
    await vi.advanceTimersByTimeAsync(45_000)
    expect(controller.state()).toMatchObject({ running: true, startedBy: "carol" })
    await vi.advanceTimersByTimeAsync(15_000)
    expect(controller.state()).toMatchObject({ running: false, stopReason: "maxRunMs" })
  })

  it("refuses to start with no monitor epic", () => {
    const controller = makeMonitorController({
      targets: () => [A], connect: vi.fn(), appendRows: vi.fn(), epic: undefined, log: { warn: vi.fn() },
    })
    expect(() => controller.start("alice")).toThrow(MonitorNotConfigured)
    expect(controller.state().running).toBe(false)
  })
})
