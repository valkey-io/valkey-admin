/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, beforeEach, afterEach, mock } from "node:test"
import assert from "node:assert"
import { FRESH_VERDICT_MS, createAccessSessions, type AccessSessionDeps } from "../access-sessions"
import { createOwnerState, type OwnerState } from "../owner"
import { _resetClusterRecords, joinRecord, recordFor } from "../cluster-records"
import type { ClusterNodeMap } from "../cluster-records"

const VA = "a".repeat(40)
const VB = "b".repeat(40)
const VC = "c".repeat(40)
const CONN = "valkey-7001-7001-db0"
const NONCE = `valkey_admin_${"1".repeat(24)}`

// The record spells the hosts as the user typed them. The collector topology
// uses its own address spelling, so the mapping must go by Valkey node id.
const TOPOLOGY: ClusterNodeMap = {
  "valkey-7001-7001": { host: "valkey-7001", port: 7001, id: VA, replicas: [] },
  "valkey-7002-7002": { host: "valkey-7002", port: 7002, id: VB, replicas: [] },
} as any

const collectorNodes = (ids: Array<[string, string, number]>) => ids.map(([valkeyNodeId, host, port]): {
  nodeId: string; host: string; port: number; valkeyNodeId: string | null; collected: boolean; runId?: string
} => ({
  nodeId: `${host}-${port}`, host, port, valkeyNodeId, collected: true,
}))

const HANDLE = (nodes = collectorNodes([[VA, "10.0.0.1", 7001], [VB, "10.0.0.2", 7002]])) => ({
  name: "prod", state: "ready", metricsURI: "http://127.0.0.1:1", key: "k", pid: 1, lastSeen: 0, config: {} as any,
  topology: { name: "prod", mode: "cluster", nodes },
}) as any

/** A verdict with one state on each node, for each feature. */
const verdict = (features: Record<string, Array<[string, string, string?]>>) => ({
  binding: { bound: true, users: ["alice"] },
  checkedAt: Date.now(),
  nodeIds: [],
  features: Object.fromEntries(Object.entries(features).map(([name, perNode]) => {
    const nodes = perNode.map(([nodeId, state, reason]) => ({ nodeId, state, ...(reason && { reason }) }))
    const order = ["denied", "check-unavailable", "not-verified", "allowed"]
    const state = order.find((s) => nodes.some((n) => n.state === s))!
    return [name, { state, nodes, ...(state === "denied" && { reasons: nodes.filter((n) => n.state === "denied") }) }]
  })),
})

type Timer = { fn: () => void; ms: number; cleared: boolean }

describe("access sessions", () => {
  let alice: OwnerState
  let clusterId: string
  let messages: any[]
  let ws: any
  let timers: Timer[]
  let postAccess: ReturnType<typeof mock.fn>
  let handle: any
  let sessions: ReturnType<typeof createAccessSessions>

  const makeWs = () => {
    const sent: any[] = []
    return { sent, OPEN: 1, readyState: 1, send: mock.fn((m: string) => sent.push(JSON.parse(m))) } as any
  }

  const deps = (overrides: Partial<AccessSessionDeps> = {}): AccessSessionDeps => ({
    collector: (name) => (name === handle.name ? handle : undefined),
    configured: () => true,
    postAccess: postAccess as any,
    recheckMs: 30_000,
    timers: {
      setTimeout: (fn: () => void, ms: number) => {
        const t = { fn, ms, cleared: false }
        timers.push(t)
        return t as any
      },
      clearTimeout: (t: any) => { if (t) t.cleared = true },
    },
    ...overrides,
  })

  beforeEach(() => {
    _resetClusterRecords()
    alice = createOwnerState("password~alice@valkey-7001:7001")
    const record = recordFor({ identity: alice.identity, seed: { host: "valkey-7001", port: 7001 }, topology: TOPOLOGY, collectorName: "prod" })
    clusterId = record.clusterId
    joinRecord(record, { owner: alice, connectionId: CONN, seed: { host: "valkey-7001", port: 7001 } })
    alice.clients.set(CONN, {
      client: {} as any, clusterId, clientName: NONCE, collectorName: "prod", valkeyUser: "alice",
    } as any)
    ws = makeWs()
    messages = ws.sent
    timers = []
    handle = HANDLE()
    postAccess = mock.fn(async (_h: unknown, body: any) => verdict(body.page === "activity"
      ? { commandLogs: [["10.0.0.1-7001", "allowed"], ["10.0.0.2-7002", "allowed"]] }
      : { nodeDashboard: [[body.nodeId, "allowed"]], dashboard: [[body.nodeId, "allowed"]] }))
    sessions = createAccessSessions(deps())
  })

  afterEach(() => {
    mock.restoreAll()
    _resetClusterRecords()
  })

  const fulfilled = () => messages.filter((m) => m.type === "collectorAccess/collectorAccessFulfilled")

  describe("node pages", () => {
    it("sends the database of the connection for the key gate", async () => {
      alice.clients.get(CONN)!.db = 2
      await sessions.request(ws, alice, { connectionId: CONN, clusterId, page: "activity" })
      assert.strictEqual((postAccess.mock.calls[0].arguments[1] as any).db, 2)
    })

    it("maps the record nodeId to the collected node by Valkey node id, and checks only that node", async () => {
      await sessions.request(ws, alice, { connectionId: CONN, clusterId, page: "nodeDashboard", nodeId: "valkey-7002-7002" })
      assert.strictEqual(postAccess.mock.callCount(), 1)
      const body = postAccess.mock.calls[0].arguments[1] as any
      assert.deepStrictEqual(body, { nonce: NONCE, expectedUser: "alice", page: "nodeDashboard", db: 0, nodeId: "10.0.0.2-7002" })
      assert.strictEqual(fulfilled().length, 1, "one reply for one request")
      const [reply] = fulfilled()
      assert.strictEqual(reply.payload.nodeId, "valkey-7002-7002")
      assert.strictEqual(reply.payload.features.nodeDashboard.state, "allowed")
      assert.strictEqual(reply.payload.features.dashboard.state, "allowed")
      assert.strictEqual(reply.payload.recheckMs, 30_000)
      assert.strictEqual(reply.payload.user, "alice")
      assert.ok(!JSON.stringify(reply).includes(NONCE), "the reply has no nonce")
    })

    it("gives not-verified with no collector call when no collected node has the Valkey node id", async () => {
      handle = HANDLE(collectorNodes([[VA, "10.0.0.1", 7001], [VC, "10.0.0.3", 7003]]))
      await sessions.request(ws, alice, { connectionId: CONN, clusterId, page: "nodeDashboard", nodeId: "valkey-7002-7002" })
      assert.strictEqual(postAccess.mock.callCount(), 0)
      assert.strictEqual(fulfilled()[0].payload.features.nodeDashboard.state, "not-verified")
    })

    it("names the node of a denial as host:port, with the reason", async () => {
      postAccess = mock.fn(async () => verdict({
        nodeDashboard: [["10.0.0.1-7001", "denied", "no permissions to run the 'memory|stats' command"]],
        dashboard: [["10.0.0.1-7001", "allowed"]],
      }))
      sessions = createAccessSessions(deps())
      await sessions.request(ws, alice, { connectionId: CONN, clusterId, page: "nodeDashboard", nodeId: "valkey-7001-7001" })
      const { features } = fulfilled()[0].payload
      assert.strictEqual(features.nodeDashboard.state, "denied")
      assert.match(features.nodeDashboard.reason, /memory\|stats/)
      assert.strictEqual(features.nodeDashboard.node, "10.0.0.1:7001")
      assert.strictEqual(features.dashboard.state, "allowed")
    })

    it("starts an early check for a node page only when its own node is new to the collector topology", async () => {
      handle = HANDLE(collectorNodes([[VA, "10.0.0.1", 7001]]))
      await sessions.request(ws, alice, { connectionId: CONN, clusterId, page: "nodeDashboard", nodeId: "valkey-7001-7001" })
      const before = postAccess.mock.callCount()
      // A new node C: no early check for node A's page.
      handle.topology.nodes.push(...collectorNodes([[VC, "10.0.0.3", 7003]]))
      await sessions.onCollectorTopology("prod")
      assert.strictEqual(postAccess.mock.callCount(), before)
    })

    it("checks a node page again at once when its node was missing and appears", async () => {
      handle = HANDLE(collectorNodes([[VA, "10.0.0.1", 7001]]))
      await sessions.request(ws, alice, { connectionId: CONN, clusterId, page: "nodeDashboard", nodeId: "valkey-7002-7002" })
      assert.strictEqual(postAccess.mock.callCount(), 0)
      handle.topology.nodes.push(...collectorNodes([[VB, "10.0.0.2", 7002]]))
      await sessions.onCollectorTopology("prod")
      assert.strictEqual(postAccess.mock.callCount(), 1)
      assert.strictEqual(fulfilled().at(-1).payload.features.nodeDashboard.state, "allowed")
    })
  })

  describe("cluster-wide pages", () => {
    it("checks every node, and a new collected node gives not-verified at once and an early check", async () => {
      await sessions.request(ws, alice, { connectionId: CONN, clusterId, page: "activity" })
      assert.strictEqual(fulfilled()[0].payload.features.commandLogs.state, "allowed")
      assert.strictEqual((postAccess.mock.calls[0].arguments[1] as any).nodeId, undefined)
      let release!: () => void
      postAccess.mock.mockImplementation(() => new Promise((resolve) => {
        release = () => resolve(verdict({
          commandLogs: [["10.0.0.1-7001", "allowed"], ["10.0.0.2-7002", "allowed"], ["10.0.0.3-7003", "allowed"]],
        }))
      }))
      messages.length = 0
      handle.topology.nodes.push(...collectorNodes([[VC, "10.0.0.3", 7003]]))
      const pending = sessions.onCollectorTopology("prod")
      // At once, before the early check ends.
      assert.strictEqual(fulfilled()[0]?.payload.features.commandLogs.state, "not-verified")
      await new Promise((r) => setImmediate(r))
      assert.strictEqual(postAccess.mock.callCount(), 2, "an early check")
      release()
      await pending
      assert.strictEqual(fulfilled().at(-1).payload.features.commandLogs.state, "allowed")
    })
  })

  describe("checks and the timer", () => {
    it("runs one check at a time for each session, and data requests wait for it", async () => {
      let release!: () => void
      postAccess = mock.fn(() => new Promise((resolve) => {
        release = () => resolve(verdict({ commandLogs: [["10.0.0.1-7001", "allowed"], ["10.0.0.2-7002", "allowed"]] }))
      }))
      sessions = createAccessSessions(deps())
      const first = sessions.request(ws, alice, { connectionId: CONN, clusterId, page: "activity" })
      const data = sessions.featureAccess(ws, alice, { connectionId: CONN, feature: "commandLogs" })
      const second = sessions.request(ws, alice, { connectionId: CONN, clusterId, page: "activity" })
      await new Promise((r) => setImmediate(r))
      assert.strictEqual(postAccess.mock.callCount(), 1)
      release()
      await first
      await second
      assert.strictEqual((await data).state, "allowed")
      assert.strictEqual(postAccess.mock.callCount(), 1)
    })

    it("runs a check first for a data request with no session", async () => {
      const access = await sessions.featureAccess(ws, alice, { connectionId: CONN, feature: "commandLogs" })
      assert.strictEqual(access.state, "allowed")
      assert.strictEqual(postAccess.mock.callCount(), 1)
      assert.strictEqual((postAccess.mock.calls[0].arguments[1] as any).page, "activity")
    })

    it("rechecks on the timer and sends collectorAccessFulfilled again only when a state changes", async () => {
      await sessions.request(ws, alice, { connectionId: CONN, clusterId, page: "activity" })
      const tick = async () => {
        const timer = timers.filter((t) => !t.cleared).at(-1)!
        assert.strictEqual(timer.ms, 30_000)
        timer.fn()
        await new Promise((r) => setImmediate(r))
      }
      messages.length = 0
      await tick()
      assert.strictEqual(postAccess.mock.callCount(), 2)
      assert.strictEqual(fulfilled().length, 0, "no change, no reply")
      postAccess.mock.mockImplementation(async () => verdict({
        commandLogs: [["10.0.0.1-7001", "denied", "no permissions"], ["10.0.0.2-7002", "allowed"]],
      }))
      await tick()
      assert.strictEqual(postAccess.mock.callCount(), 3)
      assert.strictEqual(fulfilled().length, 1)
      assert.strictEqual(fulfilled()[0].payload.features.commandLogs.state, "denied")
    })

    it("never keeps an old allowed when a check fails", async () => {
      await sessions.request(ws, alice, { connectionId: CONN, clusterId, page: "activity" })
      const timer = timers.find((t) => !t.cleared)!
      postAccess.mock.mockImplementation(async () => { throw new Error("connect ECONNREFUSED") })
      timer.fn()
      await new Promise((r) => setImmediate(r))
      const access = await sessions.featureAccess(ws, alice, { connectionId: CONN, feature: "commandLogs" })
      assert.notStrictEqual(access.state, "allowed")
      assert.strictEqual(fulfilled().at(-1).payload.features.commandLogs.state, "not-verified")
    })

    it("uses the minimum of 5000 ms for the recheck", () => {
      assert.strictEqual(createAccessSessions(deps({ recheckMs: 100 })).recheckMs, 5000)
    })

    it("gives a request the verdict of a check that ended less than 5 s ago, with no new check", async () => {
      let clock = 1_000_000
      sessions = createAccessSessions(deps({ now: () => clock }))
      await sessions.request(ws, alice, { connectionId: CONN, clusterId, page: "activity" })
      assert.strictEqual(postAccess.mock.callCount(), 1)
      messages.length = 0
      for (let i = 0; i < 20; i++) await sessions.request(ws, alice, { connectionId: CONN, clusterId, page: "activity" })
      assert.strictEqual(postAccess.mock.callCount(), 1, "no check inside the window")
      assert.strictEqual(fulfilled().length, 20, "one reply for each request")
      assert.strictEqual(fulfilled()[0].payload.features.commandLogs.state, "allowed")
      clock += FRESH_VERDICT_MS
      await sessions.request(ws, alice, { connectionId: CONN, clusterId, page: "activity" })
      assert.strictEqual(postAccess.mock.callCount(), 2, "a new check after the window")
    })

    it("keeps the window for each session, so another page or node checks at once", async () => {
      const clock = 1_000_000
      sessions = createAccessSessions(deps({ now: () => clock }))
      await sessions.request(ws, alice, { connectionId: CONN, clusterId, page: "activity" })
      await sessions.request(ws, alice, { connectionId: CONN, clusterId, page: "nodeDashboard", nodeId: "valkey-7001-7001" })
      await sessions.request(ws, alice, { connectionId: CONN, clusterId, page: "nodeDashboard", nodeId: "valkey-7002-7002" })
      assert.strictEqual(postAccess.mock.callCount(), 3)
    })

    it("checks again at once when the verdict waits for the collector", async () => {
      const clock = 1_000_000
      handle.state = "starting"
      sessions = createAccessSessions(deps({ now: () => clock }))
      await sessions.request(ws, alice, { connectionId: CONN, clusterId, page: "activity" })
      assert.strictEqual(fulfilled().at(-1).payload.features.commandLogs.state, "not-ready")
      handle.state = "ready"
      await sessions.request(ws, alice, { connectionId: CONN, clusterId, page: "activity" })
      assert.strictEqual(postAccess.mock.callCount(), 1)
      assert.strictEqual(fulfilled().at(-1).payload.features.commandLogs.state, "allowed")
    })

    it("sends one reply for each of two requests that share one check", async () => {
      let release!: () => void
      postAccess = mock.fn(() => new Promise((resolve) => {
        release = () => resolve(verdict({ commandLogs: [["10.0.0.1-7001", "allowed"], ["10.0.0.2-7002", "allowed"]] }))
      }))
      sessions = createAccessSessions(deps())
      const first = sessions.request(ws, alice, { connectionId: CONN, clusterId, page: "activity" })
      const second = sessions.request(ws, alice, { connectionId: CONN, clusterId, page: "activity" })
      await new Promise((r) => setImmediate(r))
      release()
      await Promise.all([first, second])
      assert.strictEqual(postAccess.mock.callCount(), 1)
      assert.strictEqual(fulfilled().length, 2)
    })
  })

  describe("states without a check", () => {
    it("gives not-configured with no collector file entry", async () => {
      alice.clients.get(CONN)!.collectorName = undefined
      sessions = createAccessSessions(deps({ configured: () => false }))
      await sessions.request(ws, alice, { connectionId: CONN, clusterId, page: "activity" })
      assert.ok(Object.values(fulfilled()[0].payload.features).every((f: any) => f.state === "not-configured"))
      assert.strictEqual(postAccess.mock.callCount(), 0)
    })

    it("gives not-bound when collectors exist but none bound the connection", async () => {
      alice.clients.get(CONN)!.collectorName = undefined
      await sessions.request(ws, alice, { connectionId: CONN, clusterId, page: "activity" })
      assert.ok(Object.values(fulfilled()[0].payload.features).every((f: any) => f.state === "not-bound"))
    })

    it("gives not-ready while the collector is starting or in error", async () => {
      for (const state of ["starting", "error"]) {
        messages.length = 0
        handle.state = state
        await sessions.request(ws, alice, { connectionId: CONN, clusterId, page: "activity" })
        assert.ok(Object.values(fulfilled()[0].payload.features).every((f: any) => f.state === "not-ready"), state)
      }
      assert.strictEqual(postAccess.mock.callCount(), 0)
    })
  })

  describe("release", () => {
    it("ends a session on collectorAccessReleased, on socket close and on connection release", async () => {
      for (const end of ["release", "socket", "connection"] as const) {
        timers = []
        await sessions.request(ws, alice, { connectionId: CONN, clusterId, page: "activity" })
        const timer = timers.find((t) => !t.cleared)!
        if (end === "release") sessions.release(ws, { connectionId: CONN, page: "activity" })
        if (end === "socket") sessions.releaseSocket(ws)
        if (end === "connection") sessions.releaseConnection(alice, CONN)
        assert.ok(timer.cleared, end)
        const calls = postAccess.mock.callCount()
        await sessions.featureAccess(ws, alice, { connectionId: CONN, feature: "commandLogs" })
        assert.strictEqual(postAccess.mock.callCount(), calls + 1, `${end}: a new check after the end`)
        sessions.releaseSocket(ws)
      }
    })
  })

  describe("pushes", () => {
    it("pushes only to sockets whose own verdict allows the feature", async () => {
      const bob = createOwnerState("password~bob@valkey-7001:7001")
      const record = recordFor({ identity: bob.identity, seed: { host: "valkey-7001", port: 7001 }, topology: TOPOLOGY, collectorName: "prod" })
      joinRecord(record, { owner: bob, connectionId: CONN, seed: { host: "valkey-7001", port: 7001 } })
      bob.clients.set(CONN, { client: {} as any, clusterId: "prod", clientName: `valkey_admin_${"2".repeat(24)}`, collectorName: "prod", valkeyUser: "bob" } as any)
      const wsBob = makeWs()
      postAccess = mock.fn(async (_h: unknown, body: any) => verdict({
        monitor: [["10.0.0.1-7001", body.expectedUser === "bob" ? "denied" : "allowed"], ["10.0.0.2-7002", "allowed"]],
      }))
      sessions = createAccessSessions(deps())
      await sessions.request(ws, alice, { connectionId: CONN, clusterId, page: "activity" })
      await sessions.request(wsBob, bob, { connectionId: CONN, clusterId: "prod", page: "activity" })
      const targets = sessions.allowedTargets("prod", "monitor")
      assert.deepStrictEqual(targets.map((t) => t.ws), [ws])
      assert.deepStrictEqual(targets.map((t) => t.connectionId), [CONN])
    })

    it("pushes to each socket of one user on one connection, once for each socket", async () => {
      postAccess = mock.fn(async () => verdict({ monitor: [["10.0.0.1-7001", "allowed"], ["10.0.0.2-7002", "allowed"]] }))
      sessions = createAccessSessions(deps())
      const tab2 = makeWs()
      await sessions.request(ws, alice, { connectionId: CONN, clusterId, page: "activity" })
      await sessions.request(tab2, alice, { connectionId: CONN, clusterId, page: "activity" })
      await sessions.request(tab2, alice, { connectionId: CONN, clusterId, page: "nodeDashboard", nodeId: "valkey-7001-7001" })
      const targets = sessions.allowedTargets("prod", "monitor")
      assert.deepStrictEqual(targets.map((t) => t.ws), [ws, tab2])
    })
  })

  describe("probe fallback", () => {
    it("probes the user's client for probe: true, and denies command logs when COMMANDLOG GET 0 fails", async () => {
      const probeClient = {
        customCommand: mock.fn(async (args: string[]) => {
          if (args[0] === "COMMANDLOG") throw new Error("NOPERM this user has no permissions to run the 'commandlog|get' command")
          return "ok"
        }),
        info: mock.fn(async () => "# Server\r\n"),
      }
      alice.clients.get(CONN)!.client = probeClient as any
      const probeVerdict = (names: string[]) => ({
        binding: { bound: true, users: ["alice"] },
        checkedAt: Date.now(),
        nodeIds: [],
        features: Object.fromEntries(names.map((n) => [n, {
          state: "not-verified", probe: true, nodeIds: ["10.0.0.1-7001", "10.0.0.2-7002"],
          nodes: [{ nodeId: "10.0.0.1-7001", state: "not-verified", probe: true }, { nodeId: "10.0.0.2-7002", state: "not-verified",
            probe: true }],
        }])),
      })
      postAccess = mock.fn(async (_h: unknown, body: any) => probeVerdict(body.page === "activity" ? ["commandLogs"] : ["nodeDashboard",
        "dashboard"]))
      sessions = createAccessSessions(deps())
      await sessions.request(ws, alice, { connectionId: CONN, clusterId, page: "activity" })
      assert.strictEqual(fulfilled().at(-1).payload.features.commandLogs.state, "denied")
      await sessions.request(ws, alice, { connectionId: CONN, clusterId, page: "nodeDashboard", nodeId: "valkey-7001-7001" })
      assert.strictEqual(fulfilled().at(-1).payload.features.dashboard.state, "allowed")
      assert.strictEqual(fulfilled().at(-1).payload.features.nodeDashboard.state, "allowed")
      // The probes run on the user's own client, routed to the collected node's address.
      const routed = probeClient.customCommand.mock.calls.map((c: any) => c.arguments[1]?.route)
      assert.ok(routed.every((r: any) => r?.type === "routeByAddress"))
    })
  })

  describe("standalone", () => {
    it("checks the one collected node of a standalone collector, with no nodeId in the payload", async () => {
      const sa = createOwnerState("password~alice@h:6379")
      sa.clients.set("h-6379-db0", { client: {} as any, clientName: NONCE, collectorName: "prod", valkeyUser: "alice" } as any)
      handle = HANDLE(collectorNodes([["", "h", 6379]]).map((n) => ({ ...n, valkeyNodeId: null, runId: "f".repeat(40) })))
      handle.topology.mode = "standalone"
      postAccess = mock.fn(async () => verdict({ nodeDashboard: [["h-6379", "allowed"]], dashboard: [["h-6379", "allowed"]] }))
      sessions = createAccessSessions(deps())
      await sessions.request(ws, sa, { connectionId: "h-6379-db0", page: "nodeDashboard" })
      assert.strictEqual((postAccess.mock.calls[0].arguments[1] as any).nodeId, "h-6379")
      assert.strictEqual(fulfilled()[0].payload.features.dashboard.state, "allowed")
      assert.strictEqual(fulfilled()[0].payload.nodeId, undefined)
    })
  })

  it("drops collector data for a feature that is not allowed, also when the collector returns it", async () => {
    postAccess = mock.fn(async () => verdict({ commandLogs: [["10.0.0.1-7001", "denied", "no"], ["10.0.0.2-7002", "allowed"]] }))
    sessions = createAccessSessions(deps())
    const access = await sessions.featureAccess(ws, alice, { connectionId: CONN, feature: "commandLogs" })
    assert.strictEqual(access.state, "denied")
    assert.strictEqual(access.allowed, false)
  })

  it("keeps user names such as __proto__ and constructor apart", async () => {
    for (const name of ["__proto__", "constructor"]) {
      const owner = createOwnerState(`password~${name}@valkey-7001:7001`)
      owner.clients.set(CONN, { client: {} as any, clusterId, clientName: NONCE, collectorName: "prod", valkeyUser: name } as any)
      await sessions.request(ws, owner, { connectionId: CONN, clusterId, page: "activity" })
      assert.strictEqual((postAccess.mock.calls.at(-1)!.arguments[1] as any).expectedUser, name)
    }
  })
})
