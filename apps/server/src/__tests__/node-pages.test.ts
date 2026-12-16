/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, mock, beforeEach, afterEach } from "node:test"
import assert from "node:assert"
import { GlideClusterClient } from "@valkey/valkey-glide"
import { ORCHESTRATOR_AUTH_HEADER, VALKEY } from "valkey-common"
import { bindConnection, createSocketBinding, resolveAction } from "../socket-binding"
import { createOwnerState, type OwnerState } from "../owner"
import { _resetClusterRecords, joinRecord, leaveRecord, recordFor } from "../cluster-records"
import { sendRequested } from "../actions/command"
import { setData } from "../actions/stats"
import { cpuUsageRequested } from "../actions/cpuUsage"
import { memoryUsageRequested } from "../actions/memoryUsage"
import { __test__ as probeInternals } from "../auth-probe"
import { setUserCollectorSupervisor } from "../user-collectors"
import type { ClusterNodeMap } from "../cluster-records"

const NODE_A = "a".repeat(40)
const NODE_B = "b".repeat(40)
const CONN = "valkey-7001-7001-db0"

// The record topology. Keys are the node ids that the node pages use.
const TOPOLOGY: ClusterNodeMap = {
  "valkey-7001-7001": { host: "valkey-7001", port: 7001, id: NODE_A, replicas: [{ id: "c".repeat(40), host: "valkey-7004", port: 7004 }] },
  "valkey-7002-7002": { host: "valkey-7002", port: 7002, id: NODE_B, replicas: [] },
} as any

const COLLECTOR_KEY = "f".repeat(64)

const SEED = { host: "valkey-7001", port: 7001 }

const action = (type: string, payload: Record<string, unknown>) => ({ type, payload }) as any

/** A cluster client stub that records each customCommand call with its options. */
const fakeClusterClient = () => {
  const calls: { args: unknown[]; options: any }[] = []
  const client = Object.create(GlideClusterClient.prototype)
  client.customCommand = mock.fn(async (args: unknown[], options?: unknown) => {
    calls.push({ args, options })
    return "OK"
  })
  client.close = mock.fn()
  return { client, calls }
}

describe("node pages", () => {
  const newRecord = () => recordFor({ identity: alice.identity, seed: SEED, topology: TOPOLOGY, collectorName: undefined })
  let alice: OwnerState
  let messages: any[]
  let ws: any
  let clusterId: string
  let probeConnect: any
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    _resetClusterRecords()
    alice = createOwnerState("password~alice@valkey-7001:7001")
    const record = newRecord()
    clusterId = record.clusterId
    joinRecord(record, { owner: alice, connectionId: CONN, seed: { host: "valkey-7001", port: 7001 } })
    messages = []
    ws = { OPEN: 1, readyState: 1, send: mock.fn((m: string) => messages.push(JSON.parse(m))) }
    // A node action must never open an AUTH probe.
    probeConnect = mock.method(probeInternals, "connect", async () => { throw new Error("no probe on a node action") })
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    mock.restoreAll()
    _resetClusterRecords()
  })

  const deps = (overrides: Record<string, unknown> = {}) => ({
    ws,
    clients: alice.clients,
    connectionId: CONN,
    ownerKey: alice.ownerKey,
    ownerState: alice,
    binding: createSocketBinding(),
    ...overrides,
  }) as any

  describe("resolveAction", () => {
    const lookup = (key: string) => (key === alice.ownerKey ? alice : undefined)

    it("accepts a nodeId that is a primary in the record of the bound connection", () => {
      const { client } = fakeClusterClient()
      alice.clients.set(CONN, { client, clusterId })
      const binding = createSocketBinding()
      bindConnection(binding, alice.ownerKey, CONN)
      const result = resolveAction(binding, action(VALKEY.STATS.setData, { connectionId: CONN, clusterId, nodeId: "valkey-7002-7002" }), lookup)
      assert.ok(result.ok)
    })

    it("rejects a nodeId that is a replica, or not in the record", () => {
      const { client } = fakeClusterClient()
      alice.clients.set(CONN, { client, clusterId })
      const binding = createSocketBinding()
      bindConnection(binding, alice.ownerKey, CONN)
      for (const nodeId of ["valkey-7004-7004", "evil-6379", "__proto__", "constructor"]) {
        const result = resolveAction(binding, action(VALKEY.COMMAND.sendRequested, { connectionId: CONN, clusterId, nodeId }), lookup)
        assert.strictEqual(result.ok, false, nodeId)
      }
    })

    it("rejects a nodeId on a standalone connection", () => {
      alice.clients.set("h-6379-db0", { client: { close: mock.fn() } as any })
      const binding = createSocketBinding()
      bindConnection(binding, alice.ownerKey, "h-6379-db0")
      const result = resolveAction(binding, action(VALKEY.COMMAND.sendRequested, { connectionId: "h-6379-db0", nodeId: "h-6379" }), lookup)
      assert.strictEqual(result.ok, false)
    })

    it("rejects a db-less node id in place of the bound connectionId", () => {
      const { client } = fakeClusterClient()
      alice.clients.set(CONN, { client, clusterId })
      const binding = createSocketBinding()
      bindConnection(binding, alice.ownerKey, CONN)
      const result = resolveAction(binding, action(VALKEY.MONITOR.monitorRequested, { connectionId: "valkey-7001-7001", clusterId }), lookup)
      assert.strictEqual(result.ok, false)
    })
  })

  describe("sendRequested", () => {
    it("routes to the address of the nodeId in the record, and puts the nodeId in meta", async () => {
      const { client, calls } = fakeClusterClient()
      alice.clients.set(CONN, { client, clusterId })
      const payload = { connectionId: CONN, command: "CONFIG GET port", nodeId: "valkey-7002-7002" }
      await sendRequested(deps())(action(VALKEY.COMMAND.sendRequested, payload))
      assert.strictEqual(calls.length, 1)
      assert.deepStrictEqual(calls[0].options?.route, { type: "routeByAddress", host: "valkey-7002", port: 7002 })
      await new Promise((r) => setImmediate(r))
      const reply = messages.find((m) => m.type === VALKEY.COMMAND.sendFulfilled)
      assert.strictEqual(reply?.meta?.nodeId, "valkey-7002-7002")
      assert.strictEqual(probeConnect.mock.callCount(), 0)
    })

    it("ignores a host and port in the payload", async () => {
      const { client, calls } = fakeClusterClient()
      alice.clients.set(CONN, { client, clusterId })
      await sendRequested(deps())(action(VALKEY.COMMAND.sendRequested, {
        connectionId: CONN, command: "INFO", nodeId: "valkey-7002-7002", host: "evil", port: 1,
      }))
      assert.deepStrictEqual(calls[0].options?.route, { type: "routeByAddress", host: "valkey-7002", port: 7002 })
    })

    it("sends with no route when there is no nodeId", async () => {
      const { client, calls } = fakeClusterClient()
      alice.clients.set(CONN, { client, clusterId })
      await sendRequested(deps())(action(VALKEY.COMMAND.sendRequested, { connectionId: CONN, command: "PING" }))
      assert.strictEqual(calls[0].options?.route, undefined)
    })

    it("still resolves a node action after another member of the record closes", async () => {
      const { client, calls } = fakeClusterClient()
      const OTHER = "valkey-7001-7001-db1"
      alice.clients.set(CONN, { client, clusterId })
      const record = newRecord()
      joinRecord(record, { owner: alice, connectionId: OTHER, seed: { host: "valkey-7001", port: 7001 } })
      leaveRecord(alice, OTHER, clusterId)
      const binding = createSocketBinding()
      bindConnection(binding, alice.ownerKey, CONN)
      const lookup = (key: string) => (key === alice.ownerKey ? alice : undefined)
      const payload = { connectionId: CONN, clusterId, command: "INFO", nodeId: "valkey-7002-7002" }
      assert.ok(resolveAction(binding, action(VALKEY.COMMAND.sendRequested, payload), lookup).ok)
      await sendRequested(deps())(action(VALKEY.COMMAND.sendRequested, payload))
      assert.deepStrictEqual(calls[0].options?.route, { type: "routeByAddress", host: "valkey-7002", port: 7002 })
    })
  })

  describe("collector reads with a nodeId", () => {
    const fetched: string[] = []
    const NONCE = `valkey_admin_${"1".repeat(24)}`
    // The collector names the nodes by its own address spelling. The record nodeId maps by Valkey node id.
    const handle = {
      name: "prod", state: "ready", metricsURI: "http://127.0.0.1:9001", key: COLLECTOR_KEY, config: {},
      topology: { mode: "cluster", nodes: [
        { nodeId: "10-0-0-1-7001", host: "10.0.0.1", port: 7001, valkeyNodeId: NODE_A, collected: true },
        { nodeId: "10-0-0-2-7002", host: "10.0.0.2", port: 7002, valkeyNodeId: NODE_B, collected: true },
      ] },
    } as any
    const solo = { ...handle, name: "solo", topology: { mode: "standalone", nodes: [{ nodeId: "h-6379", host: "h", port: 6379,
      collected: true }] } }
    const paths = () => fetched.map((u) => new URL(u).pathname).filter((p) => p !== "/access")

    beforeEach(() => {
      fetched.length = 0
      const { client } = fakeClusterClient()
      alice.clients.set(CONN, { client, clusterId, clientName: NONCE, collectorName: "prod", valkeyUser: "alice" })
      setUserCollectorSupervisor({ get: (n) => ({ prod: handle, solo }[n]), all: () => [handle, solo] })
      globalThis.fetch = (async (url: any, init?: any) => {
        fetched.push(String(url))
        assert.ok(init?.headers?.[ORCHESTRATOR_AUTH_HEADER])
        const path = new URL(String(url)).pathname
        if (path === "/access") {
          const page = JSON.parse(init.body).page
          return { ok: true, status: 200, json: async () => ({
            binding: { bound: true, users: ["alice"] },
            features: page === "nodeDashboard" ? { nodeDashboard: { state: "allowed" }, dashboard: { state: "allowed" } } : {},
          }) } as any
        }
        const body = path.endsWith("/info") ? { info: {}, memory: {} } : path.endsWith("/cpu") ? [] : {}
        return { ok: true, status: 200, json: async () => body } as any
      }) as any
    })

    afterEach(() => setUserCollectorSupervisor(undefined))

    it("setData reads the collected node with the nodeId's Valkey node id and replies with connectionId, clusterId and nodeId", async () => {
      await setData(deps())(action(VALKEY.STATS.setData, { connectionId: CONN, clusterId, nodeId: "valkey-7002-7002" }))
      assert.deepStrictEqual(paths(), ["/nodes/10-0-0-2-7002/info"])
      const reply = messages.find((m) => m.type === VALKEY.STATS.setData)
      assert.deepStrictEqual(
        { connectionId: reply.payload.connectionId, clusterId: reply.payload.clusterId, nodeId: reply.payload.nodeId },
        { connectionId: CONN, clusterId, nodeId: "valkey-7002-7002" },
      )
    })

    it("setData with no nodeId on a cluster connection reads the seed node", async () => {
      await setData(deps())(action(VALKEY.STATS.setData, { connectionId: CONN }))
      assert.deepStrictEqual(paths(), ["/nodes/10-0-0-1-7001/info"])
      const reply = messages.find((m) => m.type === VALKEY.STATS.setData)
      assert.strictEqual(reply.payload.nodeId, "valkey-7001-7001")
    })

    it("cpuUsageRequested and memoryUsageRequested read one node and reply with its nodeId", async () => {
      await cpuUsageRequested(deps())(action(VALKEY.CPU.cpuUsageRequested, { connectionId: CONN, clusterId, nodeId: "valkey-7002-7002" }))
      const payload = { connectionId: CONN, clusterId, nodeId: "valkey-7002-7002" }
      await memoryUsageRequested(deps())(action(VALKEY.MEMORY.memoryUsageRequested, payload))
      assert.deepStrictEqual(paths(), ["/nodes/10-0-0-2-7002/cpu", "/nodes/10-0-0-2-7002/memory"])
      const cpu = messages.find((m) => m.type === VALKEY.CPU.cpuUsageFulfilled)
      const memory = messages.find((m) => m.type === VALKEY.MEMORY.memoryUsageFulfilled)
      for (const reply of [cpu, memory]) {
        assert.strictEqual(reply.payload.connectionId, CONN)
        assert.strictEqual(reply.payload.clusterId, clusterId)
        assert.strictEqual(reply.payload.nodeId, "valkey-7002-7002")
      }
    })

    it("a standalone setData reply carries only the connectionId", async () => {
      alice.clients.set("h-6379-db0", { client: { close: mock.fn() } as any, clientName: NONCE, collectorName: "solo", valkeyUser: "alice" })
      await setData(deps({ connectionId: "h-6379-db0" }))(action(VALKEY.STATS.setData, { connectionId: "h-6379-db0" }))
      const reply = messages.find((m) => m.type === VALKEY.STATS.setData)
      assert.strictEqual(reply.payload.connectionId, "h-6379-db0")
      assert.strictEqual(reply.payload.nodeId, undefined)
      assert.strictEqual(reply.payload.clusterId, undefined)
    })
  })
})
