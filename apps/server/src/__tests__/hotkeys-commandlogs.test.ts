/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, beforeEach, afterEach } from "node:test"
import assert from "node:assert"
import { VALKEY, COMMANDLOG_TYPE, MAX_HOT_KEYS_COUNT } from "valkey-common"
import { hotKeysRequested } from "../actions/hotkeys"
import { commandLogsRequested } from "../actions/commandLogs"
import { bigKeysRequested } from "../actions/bigkeys"
import { createOwnerState, type OwnerState } from "../owner"
import { _resetClusterRecords, joinRecord, recordFor } from "../cluster-records"
import { setUserCollectorSupervisor } from "../user-collectors"
import type { ClusterNodeMap } from "../cluster-records"

const VA = "a".repeat(40)
const VB = "b".repeat(40)
const URI = "http://127.0.0.1:45123"
const NONCE = `valkey_admin_${"1".repeat(24)}`

// The record keys are the frontend's node ids; the collector names the same
// nodes by its own address spelling.
const TOPOLOGY: ClusterNodeMap = {
  "valkey-7001-7001": { id: VA, host: "valkey-7001", port: 7001, tls: false, verifyTlsCertificate: false },
  "valkey-7002-7002": { id: VB, host: "valkey-7002", port: 7002, tls: false, verifyTlsCertificate: false },
}
const COLLECTOR_NODES = [
  { nodeId: "10-0-0-1-7001", host: "10.0.0.1", port: 7001, valkeyNodeId: VA, collected: true },
  { nodeId: "10-0-0-2-7002", host: "10.0.0.2", port: 7002, valkeyNodeId: VB, collected: true },
]

const allowAll = {
  binding: { bound: true, users: ["alice"] },
  features: Object.fromEntries(["commandLogs", "bigKeys", "hotKeysSlots", "hotKeysMonitor", "monitor"].map((f) => [f, { state: "allowed" }])),
}

describe("aggregate replies keep the frontend ids", () => {
  const originalFetch = globalThis.fetch
  let messages: any[]
  let routes: Record<string, { status?: number; body: unknown }>
  let fetched: string[]
  const cluster = { name: "prod", state: "ready", metricsURI: URI, key: "k".repeat(64), topology: { mode: "cluster",
    nodes: COLLECTOR_NODES } } as any
  const solo = { ...cluster, name: "solo", topology: { mode: "standalone", nodes: [{ nodeId: "10-0-0-9-6379", host: "10.0.0.9",
    port: 6379, collected: true }] } } as any

  beforeEach(() => {
    _resetClusterRecords()
    messages = []
    fetched = []
    routes = {}
    setUserCollectorSupervisor({ get: (n) => ({ prod: cluster, solo }[n]), all: () => [cluster, solo] })
    globalThis.fetch = (async (url: any) => {
      const path = new URL(String(url)).pathname
      fetched.push(path)
      if (path === "/access") return { ok: true, status: 200, json: async () => allowAll } as Response
      const route = routes[path] ?? { status: 404, body: { error: "not found" } }
      const status = route.status ?? 200
      return { ok: status < 400, status, json: async () => route.body } as Response
    }) as any
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    setUserCollectorSupervisor(undefined)
    _resetClusterRecords()
  })

  const ws = { OPEN: 1, readyState: 1, send: (m: string) => messages.push(JSON.parse(m)) } as any

  const clusterOwner = (): OwnerState => {
    const owner = createOwnerState("password~alice@valkey-7001:7001")
    const record = recordFor({ identity: owner.identity, seed: { host: "valkey-7001", port: 7001 }, collectorName: "prod", topology: TOPOLOGY })
    joinRecord(record, { owner, connectionId: "valkey-7001-7001-db0", seed: { host: "valkey-7001", port: 7001 } })
    owner.clients.set("valkey-7001-7001-db0", { client: {} as any, clusterId: "prod", clientName: NONCE, collectorName: "prod",
      valkeyUser: "alice" })
    return owner
  }

  const standaloneOwner = (): OwnerState => {
    const owner = createOwnerState("password~alice@host:6379")
    owner.clients.set("host-6379-db2", { client: {} as any, clientName: NONCE, collectorName: "solo", valkeyUser: "alice" })
    return owner
  }

  const deps = (owner: OwnerState, connectionId: string) =>
    ({ ws, clients: owner.clients, connectionId, ownerKey: owner.ownerKey, ownerState: owner, binding: {} }) as any

  it("standalone hotKeysFulfilled carries the db-less { nodeId } of the connection", async () => {
    routes["/nodes/10-0-0-9-6379/hot-keys"] = { body: { nodeId: "10-0-0-9-6379", hotKeys: [["k", 5, 10, -1]], monitorRunning: true,
      checkAt: null } }
    await hotKeysRequested(deps(standaloneOwner(), "host-6379-db2"))({
      type: VALKEY.HOTKEYS.hotKeysRequested, payload: { connectionId: "host-6379-db2" },
    } as any)
    const [reply] = messages.filter((m) => m.type === VALKEY.HOTKEYS.hotKeysFulfilled)
    assert.strictEqual(reply.payload.nodeId, "host-6379")
    assert.strictEqual(reply.payload.parsedResponse.nodeId, "host-6379")
    assert.strictEqual(reply.payload.clusterId, undefined)
  })

  it("standalone hotKeysError carries the db-less { nodeId }", async () => {
    routes["/nodes/10-0-0-9-6379/hot-keys"] = { status: 503, body: { error: "node down" } }
    await hotKeysRequested(deps(standaloneOwner(), "host-6379-db2"))({
      type: VALKEY.HOTKEYS.hotKeysRequested, payload: { connectionId: "host-6379-db2" },
    } as any)
    const [reply] = messages.filter((m) => m.type === VALKEY.HOTKEYS.hotKeysError)
    assert.strictEqual(reply.payload.nodeId, "host-6379")
    assert.match(reply.payload.error, /node down/)
  })

  it("cluster hotKeysFulfilled carries { clusterId }, record node ids in the keys and in nodeErrors", async () => {
    routes["/cluster/hot-keys"] = { body: { nodeResults: [
      { nodeId: "10-0-0-1-7001", success: true, message: "", data: { nodeId: "10-0-0-1-7001", hotKeys: [["__proto__", 3, 1, -1]],
        monitorRunning: true, checkAt: null } },
      { nodeId: "10-0-0-2-7002", success: false, message: "timed out" },
    ] } }
    await hotKeysRequested(deps(clusterOwner(), "valkey-7001-7001-db0"))({
      type: VALKEY.HOTKEYS.hotKeysRequested, payload: { connectionId: "valkey-7001-7001-db0", clusterId: "prod" },
    } as any)
    const [reply] = messages.filter((m) => m.type === VALKEY.HOTKEYS.hotKeysFulfilled)
    assert.strictEqual(reply.payload.clusterId, "prod")
    assert.deepStrictEqual(reply.payload.parsedResponse.hotKeys[0].slice(0, 2), ["__proto__", 3])
    assert.strictEqual(reply.payload.parsedResponse.hotKeys[0][4], "valkey-7001-7001")
    assert.deepStrictEqual(reply.payload.nodeErrors, [{ nodeId: "valkey-7002-7002", error: "timed out" }])
  })

  it("standalone commandLogsFulfilled carries the db-less { nodeId }", async () => {
    routes["/nodes/10-0-0-9-6379/commandlog"] = { body: { rows: [], count: 100, nodeId: "10-0-0-9-6379", lastUpdatedAt: 1 } }
    await commandLogsRequested(deps(standaloneOwner(), "host-6379-db2"))({
      type: VALKEY.COMMANDLOGS.commandLogsRequested, payload: { connectionId: "host-6379-db2", commandLogType: COMMANDLOG_TYPE.SLOW },
    } as any)
    const [reply] = messages.filter((m) => m.type === VALKEY.COMMANDLOGS.commandLogsFulfilled)
    assert.strictEqual(reply.payload.nodeId, "host-6379")
  })

  it("standalone commandLogsError carries the db-less { nodeId }", async () => {
    routes["/nodes/10-0-0-9-6379/commandlog"] = { status: 503, body: { error: "not collected" } }
    await commandLogsRequested(deps(standaloneOwner(), "host-6379-db2"))({
      type: VALKEY.COMMANDLOGS.commandLogsRequested, payload: { connectionId: "host-6379-db2", commandLogType: COMMANDLOG_TYPE.SLOW },
    } as any)
    const [reply] = messages.filter((m) => m.type === VALKEY.COMMANDLOGS.commandLogsError)
    assert.strictEqual(reply.payload.nodeId, "host-6379")
  })

  it("cluster commandLogsFulfilled carries { clusterId }, and each entry the record node id", async () => {
    routes["/cluster/commandlog"] = { body: { nodeResults: [
      { nodeId: "10-0-0-1-7001", success: true, message: "", data: {
        count: 100, lastUpdatedAt: 1, rows: [{ ts: 1, metric: "slow", values: [{ ts: 1, duration_us: 9, argv: ["GET", "k"] }] }],
      } },
      { nodeId: "10-0-0-2-7002", success: false, message: "boom" },
    ] } }
    await commandLogsRequested(deps(clusterOwner(), "valkey-7001-7001-db0"))({
      type: VALKEY.COMMANDLOGS.commandLogsRequested,
      payload: { connectionId: "valkey-7001-7001-db0", clusterId: "prod", commandLogType: COMMANDLOG_TYPE.SLOW },
    } as any)
    const [reply] = messages.filter((m) => m.type === VALKEY.COMMANDLOGS.commandLogsFulfilled)
    assert.strictEqual(reply.payload.clusterId, "prod")
    assert.strictEqual(reply.payload.parsedResponse.rows[0].values[0].nodeId, "valkey-7001-7001")
    assert.deepStrictEqual(reply.payload.nodeErrors, [{ nodeId: "valkey-7002-7002", error: "boom" }])
  })

  it("reads big keys of the connection's database, sends no scan setting, and caps topN at the stored topN", async () => {
    const node = (nodeId: string, keys: number[], scannedAt: number | null) => ({
      nodeId, success: true, message: "", data: {
        nodeId, keys: keys.map((sizeBytes) => ({ key: `${nodeId}:${sizeBytes}`, sizeBytes })), scanned: keys.length, totalKeys: keys.length,
        scannedAt, db: 2, maxTopN: 3, intervalMs: 600000,
      },
    })
    routes["/cluster/big-keys"] = { body: { nodeResults: [node("10-0-0-1-7001", [5, 4, 1], 200), node("10-0-0-2-7002", [9, 3], 100)] } }
    const owner = clusterOwner()
    owner.clients.get("valkey-7001-7001-db0")!.db = 2
    let query = ""
    const fetchWithQuery = globalThis.fetch
    globalThis.fetch = (async (url: any, init: any) => {
      if (new URL(String(url)).pathname === "/cluster/big-keys") query = new URL(String(url)).search
      return fetchWithQuery(url, init)
    }) as any
    await bigKeysRequested(deps(owner, "valkey-7001-7001-db0"))({
      type: VALKEY.BIGKEYS.bigKeysRequested,
      payload: { connectionId: "valkey-7001-7001-db0", clusterId: "prod", topN: 100, scanLimit: 1_000_000 },
    } as any)
    assert.strictEqual(query, "?db=2")
    const [reply] = messages.filter((m) => m.type === VALKEY.BIGKEYS.bigKeysFulfilled)
    const response = reply.payload.parsedResponse
    assert.deepStrictEqual(response.keys.map((k: any) => k.sizeBytes), [9, 5, 4])
    assert.deepStrictEqual(
      { db: response.db, maxTopN: response.maxTopN, intervalMs: response.intervalMs }, { db: 2, maxTopN: 3, intervalMs: 600000 },
    )
    // The oldest scan, so the time is true for every key.
    assert.strictEqual(response.scannedAt, 100)
  })

  it("reads stored hot slot keys when a node has hot slots, and makes a node with none a node error", async () => {
    cluster.topology.nodes = COLLECTOR_NODES.map((n, i) => (i === 1 ? { ...n, hotSlotsUnavailable: "no slot stats" } : n))
    let query = ""
    const fetchWithQuery = globalThis.fetch
    globalThis.fetch = (async (url: any, init: any) => {
      if (new URL(String(url)).pathname === "/cluster/hot-keys") query = new URL(String(url)).search
      return fetchWithQuery(url, init)
    }) as any
    routes["/cluster/hot-keys"] = { body: { nodeResults: [
      { nodeId: "10-0-0-1-7001", success: true, message: "", data: {
        source: "hotSlots", hotKeys: [["a", 9, 1, -1, 5], ["b", 8, 1, -1, 5], ["c", 7, 1, -1, 5]],
        lastCollectedAt: 10, maxTopN: 2, intervalMs: 60000,
      } },
      { nodeId: "10-0-0-2-7002", success: true, message: "", data: { source: "hotSlots", unavailable: "no slot stats" } },
    ] } }
    try {
      await hotKeysRequested(deps(clusterOwner(), "valkey-7001-7001-db0"))({
        type: VALKEY.HOTKEYS.hotKeysRequested, payload: { connectionId: "valkey-7001-7001-db0", clusterId: "prod", count: 50 },
      } as any)
    } finally {
      cluster.topology.nodes = COLLECTOR_NODES
    }
    assert.match(query, /source=hotSlots/)
    assert.match(query, /db=0/)
    const [reply] = messages.filter((m) => m.type === VALKEY.HOTKEYS.hotKeysFulfilled)
    assert.strictEqual(reply.payload.parsedResponse.source, "hotSlots")
    assert.deepStrictEqual(reply.payload.parsedResponse.hotKeys.map((k: any) => k[0]), ["a", "b"])
    assert.strictEqual(reply.payload.parsedResponse.maxTopN, 2)
    assert.deepStrictEqual(reply.payload.nodeErrors, [{ nodeId: "valkey-7002-7002", error: "no slot stats" }])
  })

  it("reads MONITOR hot keys when no collected node has hot slots", async () => {
    cluster.topology.nodes = COLLECTOR_NODES.map((n) => ({ ...n, hotSlotsUnavailable: "no LFU policy" }))
    routes["/cluster/hot-keys"] = { body: { nodeResults: [
      { nodeId: "10-0-0-1-7001", success: true, message: "", data: { source: "monitor", hotKeys: [], monitorRunning: false, checkAt: null } },
    ] } }
    let query = ""
    const fetchWithQuery = globalThis.fetch
    globalThis.fetch = (async (url: any, init: any) => {
      if (new URL(String(url)).pathname === "/cluster/hot-keys") query = new URL(String(url)).search
      return fetchWithQuery(url, init)
    }) as any
    try {
      await hotKeysRequested(deps(clusterOwner(), "valkey-7001-7001-db0"))({
        type: VALKEY.HOTKEYS.hotKeysRequested, payload: { connectionId: "valkey-7001-7001-db0", clusterId: "prod" },
      } as any)
    } finally {
      cluster.topology.nodes = COLLECTOR_NODES
    }
    assert.doesNotMatch(query, /source/)
    assert.match(query, /db=0/)
    assert.match(query, /count=50/, "no count in the request gives the default")
    const [reply] = messages.filter((m) => m.type === VALKEY.HOTKEYS.hotKeysFulfilled)
    assert.strictEqual(reply.payload.parsedResponse.source, "monitor")
  })

  it("caps the count of a MONITOR read at MAX_HOT_KEYS_COUNT, and uses the default for a count that is not valid", async () => {
    cluster.topology.nodes = COLLECTOR_NODES.map((n) => ({ ...n, hotSlotsUnavailable: "no LFU policy" }))
    routes["/cluster/hot-keys"] = { body: { nodeResults: [
      { nodeId: "10-0-0-1-7001", success: true, message: "", data: { source: "monitor", hotKeys: [], monitorRunning: false, checkAt: null } },
    ] } }
    const counts: string[] = []
    const fetchWithQuery = globalThis.fetch
    globalThis.fetch = (async (url: any, init: any) => {
      const u = new URL(String(url))
      if (u.pathname === "/cluster/hot-keys") counts.push(u.searchParams.get("count")!)
      return fetchWithQuery(url, init)
    }) as any
    try {
      for (const count of [100_000, -1, "abc", 120]) {
        await hotKeysRequested(deps(clusterOwner(), "valkey-7001-7001-db0"))({
          type: VALKEY.HOTKEYS.hotKeysRequested, payload: { connectionId: "valkey-7001-7001-db0", clusterId: "prod", count },
        } as any)
      }
    } finally {
      cluster.topology.nodes = COLLECTOR_NODES
    }
    assert.deepStrictEqual(counts, [String(MAX_HOT_KEYS_COUNT), "50", "50", "120"])
  })

  it("keeps the null size and TTL of MONITOR keys, and the reason, in the cluster reply", async () => {
    cluster.topology.nodes = COLLECTOR_NODES.map((n) => ({ ...n, hotSlotsUnavailable: "no LFU policy" }))
    const reason = "The collector does not scan database 3."
    routes["/cluster/hot-keys"] = { body: { nodeResults: [
      { nodeId: "10-0-0-1-7001", success: true, message: "", data: {
        source: "monitor", hotKeys: [["a", 5, null, null]], monitorRunning: false, checkAt: null, sizeUnavailable: reason,
      } },
      { nodeId: "10-0-0-2-7002", success: true, message: "", data: {
        source: "monitor", hotKeys: [["a", 2, null, null], ["b", 1, null, null]], monitorRunning: false, checkAt: null, sizeUnavailable: reason,
      } },
    ] } }
    try {
      await hotKeysRequested(deps(clusterOwner(), "valkey-7001-7001-db0"))({
        type: VALKEY.HOTKEYS.hotKeysRequested, payload: { connectionId: "valkey-7001-7001-db0", clusterId: "prod" },
      } as any)
    } finally {
      cluster.topology.nodes = COLLECTOR_NODES
    }
    const [reply] = messages.filter((m) => m.type === VALKEY.HOTKEYS.hotKeysFulfilled)
    assert.strictEqual(reply.payload.parsedResponse.sizeUnavailable, reason)
    assert.deepStrictEqual(reply.payload.parsedResponse.hotKeys.map((k: any) => k.slice(0, 4)), [["a", 7, null, null], ["b", 1, null, null]])
  })

  it("cluster bigKeysFulfilled tags each key with the record node id", async () => {
    routes["/cluster/big-keys"] = { body: { nodeResults: [
      { nodeId: "10-0-0-2-7002", success: true, message: "", data: {
        nodeId: "10-0-0-2-7002", keys: [{ key: "big", sizeBytes: 9 }], scanned: 1, totalKeys: 1, scannedAt: 5,
      } },
    ] } }
    await bigKeysRequested(deps(clusterOwner(), "valkey-7001-7001-db0"))({
      type: VALKEY.BIGKEYS.bigKeysRequested, payload: { connectionId: "valkey-7001-7001-db0", clusterId: "prod" },
    } as any)
    const [reply] = messages.filter((m) => m.type === VALKEY.BIGKEYS.bigKeysFulfilled)
    assert.strictEqual(reply.payload.parsedResponse.keys[0].nodeId, "valkey-7002-7002")
    assert.ok(fetched.includes("/cluster/big-keys"))
  })
})
