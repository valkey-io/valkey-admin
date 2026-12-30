import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/** A batch that records its commands, for the hot key enrichment. */
class FakeBatch {
  commands = []
  customCommand(args) { this.commands.push(args) }
}

vi.mock("@valkey/valkey-glide", () => ({
  Batch: FakeBatch,
  ClusterBatch: FakeBatch,
  Decoder: { Bytes: 0, String: 1 },
  InfoOptions: { Memory: "memory", Keyspace: "keyspace", Cpu: "cpu" },
}))

const { BadRequest, NodeUnavailable, makeNodeData } = await import("./node-data.js")
const { MAX_HOT_KEYS_COUNT } = await import("valkey-common")

const TARGET = { nodeId: "10-0-0-1-7001", host: "10.0.0.1", port: 7001 }

const cfg = {
  databases: [0, 2],
  epics: [
    { name: "bigkeys", poll_ms: 600000, topN: 80 },
    { name: "hotslots", poll_ms: 60000 },
    { name: "monitor", cutoffFrequency: 1 },
  ],
}

let dataDir
let meta
let client

/** Write rows to the epic file of the target node, as the writer does. */
const writeRows = (epic, rows) => {
  const dir = path.join(dataDir, TARGET.nodeId)
  fs.mkdirSync(dir, { recursive: true })
  fs.appendFileSync(path.join(dir, `${epic}_1.ndjson`), rows.map((r) => `${JSON.stringify(r)}\n`).join(""))
}

const data = () => makeNodeData({
  client,
  isCluster: true,
  nodeDir: (nodeId) => path.join(dataDir, nodeId),
  nodeMeta: (nodeId, epic) => meta[epic],
  retentionStart: () => 0,
  cfg,
})

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "node-data-"))
  meta = {}
  client = { customCommand: vi.fn(), exec: vi.fn(), info: vi.fn() }
})

afterEach(() => fs.rmSync(dataDir, { recursive: true, force: true }))

describe("memory and cpu ranges", () => {
  const DAY = 86400000
  const windowData = () => makeNodeData({
    client, isCluster: true, nodeDir: (nodeId) => path.join(dataDir, nodeId), nodeMeta: () => undefined,
    retentionStart: () => Date.now() - 30 * DAY, cfg,
  })
  // The smallest and largest Date values, values past them, and a range that ends before it starts.
  const ranges = [
    { since: "-8640000000000000", until: "8640000000000000" },
    { since: "0", until: "9000000000000000" },
    { until: "9000000000000000" },
    { since: "9000000000000000" },
    { since: "8640000000000000", until: "0" },
  ]

  it("keeps since and until inside the retention window, so a large range does not run out of heap", async () => {
    const now = Date.now()
    writeRows("memory", [{ ts: now - 1000, metric: "used_memory", value: 100 }])
    writeRows("cpu", [
      { ts: now - 2000, metric: "used_cpu_user", value: 1 }, { ts: now - 2000, metric: "used_cpu_sys", value: 1 },
      { ts: now - 1000, metric: "used_cpu_user", value: 2 }, { ts: now - 1000, metric: "used_cpu_sys", value: 2 },
    ])
    for (const query of ranges.slice(0, 2)) {
      const memory = await windowData().memory({ target: TARGET, query })
      expect(memory.allocated_bytes.series, JSON.stringify(query)).toEqual([{ timestamp: now - 1000, value: 100 }])
      expect(await windowData().cpu({ target: TARGET, query }), JSON.stringify(query)).toHaveLength(1)
    }
    for (const query of ranges.slice(2)) {
      await expect(windowData().memory({ target: TARGET, query }), JSON.stringify(query)).resolves.toBeDefined()
      await expect(windowData().cpu({ target: TARGET, query }), JSON.stringify(query)).resolves.toBeDefined()
    }
    // After the clamp, `since` is now and `until` is the start of the window, so no row matches.
    const reversed = ranges.at(-1)
    expect((await windowData().memory({ target: TARGET, query: reversed })).allocated_bytes.series).toEqual([])
    expect(await windowData().cpu({ target: TARGET, query: reversed })).toEqual([])
  })
})

describe("big keys from stored scans", () => {
  it("returns the latest scan of the database, and sends no command to Valkey", async () => {
    const now = Date.now()
    writeRows("bigkeys", [
      { ts: now - 2000, db: 0, keys: [{ key: "old" }], scanned: 1, totalKeys: 1 },
      { ts: now - 1000, db: 2, keys: [{ key: "db2" }], scanned: 4, totalKeys: 4 },
      { ts: now - 500, db: 0, keys: [{ key: "new" }], scanned: 2, totalKeys: 2 },
    ])
    meta.bigkeys = { lastUpdatedAt: now - 500, error: null }
    const reply = await data()["big-keys"]({ target: TARGET, query: { db: "0" } })
    expect(reply).toEqual({
      nodeId: TARGET.nodeId, db: 0, maxTopN: 80, intervalMs: 600000, keys: [{ key: "new" }], scanned: 2, totalKeys: 2, scannedAt: now - 500,
    })
    expect((await data()["big-keys"]({ target: TARGET, query: { db: "2" } })).keys).toEqual([{ key: "db2" }])
    expect(client.customCommand).not.toHaveBeenCalled()
    expect(client.exec).not.toHaveBeenCalled()
    expect(client.info).not.toHaveBeenCalled()
  })

  it("answers no scan before the first scan, and the error after a failed first scan", async () => {
    const reply = await data()["big-keys"]({ target: TARGET, query: {} })
    expect(reply).toMatchObject({ db: 0, keys: [], scannedAt: null, maxTopN: 80 })
    meta.bigkeys = { lastUpdatedAt: undefined, error: "timed out" }
    await expect(data()["big-keys"]({ target: TARGET, query: {} })).rejects.toBeInstanceOf(NodeUnavailable)
  })

  it("answers the error of a database whose last scan failed", async () => {
    writeRows("bigkeys", [{ ts: Date.now(), db: 2, error: "timed out" }])
    meta.bigkeys = { lastUpdatedAt: Date.now(), error: null }
    await expect(data()["big-keys"]({ target: TARGET, query: { db: "2" } })).rejects.toThrow("timed out")
  })

  it("refuses a database that the collector does not scan", async () => {
    for (const db of ["1", "-1", "x", "__proto__"]) {
      await expect(data()["big-keys"]({ target: TARGET, query: { db } }), db).rejects.toBeInstanceOf(BadRequest)
    }
  })
})

describe("hot keys from stored hot slot scans", () => {
  it("returns the latest scan of the database, and sends no command", async () => {
    const now = Date.now()
    writeRows("hotslots", [{ ts: now, db: 0, hotKeys: [["k", 9, 100, -1, 7]] }])
    meta.hotslots = { lastUpdatedAt: now, error: null }
    const reply = await data()["hot-keys"]({ target: TARGET, query: { source: "hotSlots", db: "0" } })
    expect(reply).toEqual({
      nodeId: TARGET.nodeId, db: 0, maxTopN: 50, intervalMs: 60000, source: "hotSlots", hotKeys: [["k", 9, 100, -1, 7]], lastCollectedAt: now,
    })
    expect(client.customCommand).not.toHaveBeenCalled()
    expect(client.exec).not.toHaveBeenCalled()
  })

  it("answers unavailable, with the reason, for a node with no slot stats, for any database", async () => {
    meta.hotslots = { error: "cluster-slot-stats-enabled is not yes on this node", unavailable: true }
    for (const db of ["0", "7"]) {
      const reply = await data()["hot-keys"]({ target: TARGET, query: { source: "hotSlots", db } })
      expect(reply).toMatchObject({ source: "hotSlots", unavailable: "cluster-slot-stats-enabled is not yes on this node" })
      expect(reply.hotKeys).toBeUndefined()
    }
  })

  it("answers unavailable when the epic is not configured", async () => {
    const saved = cfg.epics
    cfg.epics = saved.filter((e) => e.name !== "hotslots")
    try {
      const reply = await data()["hot-keys"]({ target: TARGET, query: { source: "hotSlots" } })
      expect(reply.unavailable).toBe("The hotslots epic is not configured")
    } finally {
      cfg.epics = saved
    }
  })
})

describe("hot keys from MONITOR", () => {
  /** MONITOR rows: each key is read `reads` times in database `db`. */
  const monitorRows = (keys, { db = 0, reads = 2 } = {}) => keys.flatMap((key) =>
    Array.from({ length: reads }, () => ({ ts: 1, db, args: ["GET", key] })))

  /** The client of each database. `exec` answers TTL and MEMORY USAGE for each key of a batch. */
  const dbClients = () => {
    const opened = []
    const clientOf = vi.fn(async (db) => {
      const c = { db, exec: vi.fn(async (batch) => batch.commands.map(([cmd]) => (cmd === "TTL" ? -1 : 64))) }
      opened.push(c)
      return c
    })
    return { opened, clientOf }
  }

  const monitorData = (clientOf) => makeNodeData({
    client, clientOf, isCluster: true, nodeDir: (nodeId) => path.join(dataDir, nodeId),
    nodeMeta: (nodeId, epic) => meta[epic], retentionStart: () => 0, cfg,
    monitorState: () => ({ running: false, willCompleteAt: null, startedAt: null, startedBy: null, nodes: [] }),
  })

  it("reads at most MAX_HOT_KEYS_COUNT keys, whatever count the request names", async () => {
    writeRows("monitor", monitorRows(Array.from({ length: MAX_HOT_KEYS_COUNT + 200 }, (_, i) => `k:${i}`)))
    const { clientOf, opened } = dbClients()
    const reply = await monitorData(clientOf)["hot-keys"]({ target: TARGET, query: { count: "100000", db: "0" } })
    expect(reply.hotKeys).toHaveLength(MAX_HOT_KEYS_COUNT)
    const sent = opened.flatMap((c) => c.exec.mock.calls.flatMap(([batch]) => batch.commands))
    expect(sent).toHaveLength(2 * MAX_HOT_KEYS_COUNT)
    for (const count of ["-1", "abc"]) {
      const r = await monitorData(clientOf)["hot-keys"]({ target: TARGET, query: { count, db: "0" } })
      expect(r.hotKeys).toHaveLength(50)
    }
  })

  it("reads the size and the TTL with the client of a database that the collector scans", async () => {
    writeRows("monitor", monitorRows(["a"], { db: 2 }))
    const { clientOf } = dbClients()
    const reply = await monitorData(clientOf)["hot-keys"]({ target: TARGET, query: { db: "2" } })
    expect(clientOf.mock.calls).toEqual([[2]])
    expect(reply.hotKeys).toEqual([["a", 2, 64, -1]])
    expect(reply.sizeUnavailable).toBeUndefined()
  })

  it("opens no client for a database that the collector does not scan, and gives no size and no TTL", async () => {
    writeRows("monitor", monitorRows(["a", "b"], { db: 3 }))
    const { clientOf } = dbClients()
    const reply = await monitorData(clientOf)["hot-keys"]({ target: TARGET, query: { db: "3" } })
    expect(clientOf).not.toHaveBeenCalled()
    expect(reply.hotKeys).toEqual([["a", 2, null, null], ["b", 2, null, null]])
    expect(reply.sizeUnavailable).toBe("The collector does not scan database 3.")
  })

  it("uses no client when no key is counted, also in a database that the collector scans", async () => {
    writeRows("monitor", monitorRows(["a"], { db: 0 }))
    const { clientOf } = dbClients()
    const reply = await monitorData(clientOf)["hot-keys"]({ target: TARGET, query: { db: "2" } })
    expect(reply.hotKeys).toEqual([])
    expect(clientOf).not.toHaveBeenCalled()
  })
})
