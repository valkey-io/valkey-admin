import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@valkey/valkey-glide", () => ({
  Batch: class {},
  ClusterBatch: class {},
  Decoder: { Bytes: 0, String: 1 },
  InfoOptions: { Memory: "memory", Keyspace: "keyspace", Cpu: "cpu" },
}))

const { BadRequest, NodeUnavailable, makeNodeData } = await import("./node-data.js")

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
