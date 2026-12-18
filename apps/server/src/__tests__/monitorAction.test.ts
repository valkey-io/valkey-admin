/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, beforeEach, afterEach, mock } from "node:test"
import assert from "node:assert"
import { VALKEY, MONITOR_ACTION } from "valkey-common"
import { monitorRequested } from "../actions/monitorAction"
import { collectorSettingsRequested } from "../actions/config"
import { createOwnerState, type OwnerState } from "../owner"
import { _resetClusterRecords, joinRecord, recordFor } from "../cluster-records"
import { accessSessions, setUserCollectorSupervisor } from "../user-collectors"

const CLUSTER_CONN = "valkey-7001-7001-db0"
const STANDALONE_CONN = "h-6379-db2"
const URI = "http://127.0.0.1:45123"
const KEY = "k".repeat(64)
const nonce = (digit: string) => `valkey_admin_${digit.repeat(24)}`

const RUN = {
  running: true, startedBy: "alice", startedAt: 100, stoppedBy: "bob", stoppedAt: 50, stopReason: "user", willCompleteAt: 200,
  willStopAt: 900_100,
  nodes: [{ nodeId: "10.0.0.1-7001", lastRunAt: 90, error: null }, { nodeId: "10.0.0.2-7002", lastRunAt: null, error: "timed out" }],
}

type Call = { path: string; method: string; body: any }

describe("monitorRequested: the shared run of the connection's collector", () => {
  const originalFetch = globalThis.fetch
  let calls: Call[]
  let verdict: (body: any) => string
  let monitorReply: { status: number; body: any }
  const cluster = { name: "prod", state: "ready", metricsURI: URI, key: KEY, pid: 1, lastSeen: 0, config: {},
    topology: { name: "prod", mode: "cluster", nodes: [{ nodeId: "10.0.0.1-7001", valkeyNodeId: "a".repeat(40), collected: true }] } } as any
  const solo = { ...cluster, name: "solo", topology: { name: "solo", mode: "standalone", nodes: [{ nodeId: "h-6379",
    collected: true }] } } as any

  const socket = () => {
    const sent: any[] = []
    return { sent, ws: { OPEN: 1, readyState: 1, send: (m: string) => sent.push(JSON.parse(m)) } as any }
  }

  const clusterOwner = (user: string, digit: string): OwnerState => {
    const owner = createOwnerState(`password~${user}@valkey-7001:7001`)
    const record = recordFor({ identity: owner.identity, seed: { host: "valkey-7001", port: 7001 }, collectorName: "prod", topology: {} })
    joinRecord(record, { owner, connectionId: CLUSTER_CONN, seed: { host: "valkey-7001", port: 7001 } })
    owner.clients.set(CLUSTER_CONN, { client: {} as any, clusterId: "prod", clientName: nonce(digit), collectorName: "prod", valkeyUser: user })
    return owner
  }

  const deps = (ws: any, owner: OwnerState) => ({ ws, clients: owner.clients, connectionId: CLUSTER_CONN, ownerKey: owner.ownerKey,
    ownerState: owner, binding: {} } as any)
  const request = (connectionId: string, monitorAction: string, clusterId?: string) =>
    ({ type: VALKEY.MONITOR.monitorRequested, payload: { connectionId, clusterId, monitorAction } }) as any

  beforeEach(() => {
    _resetClusterRecords()
    calls = []
    verdict = () => "allowed"
    monitorReply = { status: 200, body: RUN }
    setUserCollectorSupervisor({ get: (name) => ({ prod: cluster, solo }[name]), all: () => [cluster, solo] })
    globalThis.fetch = (async (url: any, init: RequestInit = {}) => {
      const path = new URL(String(url)).pathname
      const body = init.body ? JSON.parse(String(init.body)) : undefined
      calls.push({ path, method: init.method ?? "GET", body })
      if (path === "/access") {
        const state = verdict(body)
        return { ok: true, status: 200, json: async () => ({
          binding: { bound: true, users: [body.expectedUser] },
          features: Object.fromEntries(["commandLogs", "bigKeys", "hotKeysSlots", "hotKeysMonitor", "monitor", "settings"]
            .map((f) => [f, { state, ...(state === "denied" && { reasons: [{ nodeId: "10.0.0.1-7001",
              reason: "no permissions to run the 'monitor' command" }] }) }])),
        }) } as Response
      }
      if (path === "/settings") {
        return { ok: true, status: 200, json: async () => ({ epics: { monitor: {
          monitoringDuration: 12000, monitoringInterval: 34000, maxCommandsPerRun: 5600, cutoffFrequency: 78, maxRunMs: 900000,
          data_retention_mb: 12,
        } } }) } as Response
      }
      return { ok: monitorReply.status < 400, status: monitorReply.status, json: async () => monitorReply.body } as Response
    }) as any
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    setUserCollectorSupervisor(undefined)
    _resetClusterRecords()
    mock.restoreAll()
  })

  it("reads GET /monitor for a status, and replies once for the collector with who started and who stopped", async () => {
    const { ws, sent } = socket()
    await monitorRequested(deps(ws, clusterOwner("alice", "1")))(request(CLUSTER_CONN, MONITOR_ACTION.STATUS, "prod"))
    assert.deepStrictEqual(calls.filter((c) => c.path !== "/access").map((c) => `${c.method} ${c.path}`), ["GET /monitor"])
    const replies = sent.filter((m) => m.type === VALKEY.MONITOR.monitorFulfilled)
    assert.strictEqual(replies.length, 1)
    assert.deepStrictEqual(replies[0].payload, {
      connectionId: CLUSTER_CONN, clusterId: "prod",
      parsedResponse: {
        monitorRunning: true, checkAt: 200, startedAt: 100, startedBy: "alice", stoppedAt: 50, stoppedBy: "bob", stopReason: "user",
        willCompleteAt: 200, willStopAt: 900_100, nodes: RUN.nodes,
      },
    })
  })

  it("starts and stops with the Valkey user of the connection, never a user from the payload", async () => {
    const { ws } = socket()
    const owner = clusterOwner("alice", "1")
    const action = request(CLUSTER_CONN, MONITOR_ACTION.START, "prod")
    action.payload.user = "mallory"
    await monitorRequested(deps(ws, owner))(action)
    await monitorRequested(deps(ws, owner))(request(CLUSTER_CONN, MONITOR_ACTION.STOP, "prod"))
    assert.deepStrictEqual(calls.filter((c) => c.path.startsWith("/monitor/")).map((c) => [c.method, c.path, c.body]), [
      ["POST", "/monitor/start", { user: "alice" }],
      ["POST", "/monitor/stop", { user: "alice" }],
    ])
  })

  it("keys a standalone reply by the db-less node id of the connection", async () => {
    const { ws, sent } = socket()
    const owner = createOwnerState("password~alice@h:6379")
    owner.clients.set(STANDALONE_CONN, { client: {} as any, clientName: nonce("3"), collectorName: "solo", valkeyUser: "alice" })
    await monitorRequested({ ...deps(ws, owner), connectionId: STANDALONE_CONN })(request(STANDALONE_CONN, MONITOR_ACTION.STATUS))
    const [reply] = sent.filter((m) => m.type === VALKEY.MONITOR.monitorFulfilled)
    assert.strictEqual(reply.payload.nodeId, "h-6379")
    assert.strictEqual(reply.payload.connectionId, STANDALONE_CONN)
    assert.strictEqual(reply.payload.clusterId, undefined)
  })

  it("sends monitorError with the access state when MONITOR is denied, and calls no monitor route", async () => {
    verdict = () => "denied"
    const { ws, sent } = socket()
    await monitorRequested(deps(ws, clusterOwner("erin", "1")))(request(CLUSTER_CONN, MONITOR_ACTION.START, "prod"))
    assert.deepStrictEqual(calls.filter((c) => c.path.startsWith("/monitor")), [])
    const [error] = sent.filter((m) => m.type === VALKEY.MONITOR.monitorError)
    assert.strictEqual(error.payload.accessState, "denied")
    assert.strictEqual(error.payload.errorKind, "collector-access")
    assert.match(error.payload.error, /monitor/)
  })

  it("sends monitorError with the collector's error for a failed call", async () => {
    monitorReply = { status: 409, body: { error: "No \"monitor\" epic is configured" } }
    const { ws, sent } = socket()
    await monitorRequested(deps(ws, clusterOwner("alice", "1")))(request(CLUSTER_CONN, MONITOR_ACTION.START, "prod"))
    const [error] = sent.filter((m) => m.type === VALKEY.MONITOR.monitorError)
    assert.match(error.payload.error, /monitor/)
    assert.strictEqual(error.payload.accessState, undefined)
  })

  it("pushes a start to the other sockets whose own verdict allows MONITOR, with their own connection", async () => {
    const alice = clusterOwner("alice", "1")
    const bob = clusterOwner("bob", "2")
    const erin = clusterOwner("erin", "3")
    verdict = (body) => (body.expectedUser === "erin" ? "denied" : "allowed")
    const a = socket()
    const b = socket()
    const e = socket()
    // Each socket opens its Activity page first.
    for (const [s, owner] of [[a, alice], [b, bob], [e, erin]] as const) {
      await accessSessions().request(s.ws, owner, { connectionId: CLUSTER_CONN, page: "activity" })
    }
    await monitorRequested(deps(a.ws, alice))(request(CLUSTER_CONN, MONITOR_ACTION.START, "prod"))
    const pushed = (s: ReturnType<typeof socket>) => s.sent.filter((m) => m.type === VALKEY.MONITOR.monitorFulfilled)
    assert.strictEqual(pushed(a).length, 1, "the originator gets one reply")
    assert.strictEqual(pushed(b).length, 1, "bob is allowed")
    assert.strictEqual(pushed(b)[0].payload.connectionId, CLUSTER_CONN)
    assert.strictEqual(pushed(e).length, 0, "erin may not see MONITOR")
    for (const s of [a, b, e]) accessSessions().releaseSocket(s.ws)
  })

  it("does not push a status", async () => {
    const alice = clusterOwner("alice", "1")
    const bob = clusterOwner("bob", "2")
    const a = socket()
    const b = socket()
    await accessSessions().request(b.ws, bob, { connectionId: CLUSTER_CONN, page: "activity" })
    await monitorRequested(deps(a.ws, alice))(request(CLUSTER_CONN, MONITOR_ACTION.STATUS, "prod"))
    assert.strictEqual(b.sent.filter((m) => m.type === VALKEY.MONITOR.monitorFulfilled).length, 0)
    accessSessions().releaseSocket(b.ws)
  })

  it("reads the read-only MONITOR settings, with only the dialog values", async () => {
    const { ws, sent } = socket()
    const owner = clusterOwner("alice", "1")
    await collectorSettingsRequested(deps(ws, owner))({
      type: VALKEY.CONFIG.collectorSettingsRequested, payload: { connectionId: CLUSTER_CONN, clusterId: "prod" },
    } as any)
    const [reply] = sent.filter((m) => m.type === VALKEY.CONFIG.collectorSettingsFulfilled)
    assert.deepStrictEqual(reply.payload, {
      connectionId: CLUSTER_CONN, clusterId: "prod",
      settings: { monitoringDuration: 12000, monitoringInterval: 34000, maxCommandsPerRun: 5600, cutoffFrequency: 78, maxRunMs: 900000 },
    })
    assert.deepStrictEqual(calls.map((c) => c.path), ["/access", "/settings"])
  })
})
