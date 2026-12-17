import { afterEach, beforeEach, describe, it, mock } from "node:test"
import assert from "node:assert"
import {
  SERVER_ID_PATTERN,
  _resetClusterRecords,
  clusterRecordOf,
  findRecord,
  joinRecord,
  leaveRecord,
  mintServerId,
  primaryNodeIds,
  recordFor,
  setTopology,
  topologyOf
} from "../cluster-records"
import { findCollectorFor, resolveClusterId, resolveStandaloneCollector, COLLECTOR_WAIT_MS, STARTUP_WAIT_WINDOW_MS } from "../cluster-id"
import { createOwnerState } from "../owner"
import type { ClusterNodeMap } from "../cluster-records"
import type { CollectorHandle } from "../collector-supervisor"

const ID = (c: string) => c.repeat(40)
const node = (host: string, port: number, id: string, replicas: Array<[string, number, string]> = []) => ({
  id, host, port, tls: false, verifyTlsCertificate: false,
  replicas: replicas.map(([h, p, rid]) => ({ id: rid, host: h, port: p })),
})

// The real cluster: three primaries, one replica each.
const real: ClusterNodeMap = {
  "10-0-0-1-7001": node("10.0.0.1", 7001, ID("1"), [["10.0.0.4", 7004, ID("4")]]),
  "10-0-0-2-7002": node("10.0.0.2", 7002, ID("2"), [["10.0.0.5", 7005, ID("5")]]),
  "10-0-0-3-7003": node("10.0.0.3", 7003, ID("3"), [["10.0.0.6", 7006, ID("6")]]),
}
const ALICE = "password~alice"
const seed1 = { host: "10.0.0.1", port: 7001 }
const seed2 = { host: "10.0.0.2", port: 7002 }

const open = (identity: string, seed: { host: string; port: number }, topology: ClusterNodeMap, ownerKey = `${identity}@${seed.host}:${seed.port}`, connectionId = `c-${seed.port}`) => {
  const owner = createOwnerState(ownerKey)
  const record = recordFor({ identity, seed, topology, collectorName: undefined })
  joinRecord(record, { owner, connectionId, seed })
  return { record, owner, connectionId }
}

beforeEach(() => _resetClusterRecords())

describe("server ids", () => {
  it("mints `~` and 8 characters from [a-z0-9], never an id that a collector name can have", () => {
    for (let i = 0; i < 50; i++) assert.match(mintServerId(), SERVER_ID_PATTERN)
    assert.match(mintServerId(), /^~[a-z0-9]{8}$/)
    assert.doesNotMatch("prod", SERVER_ID_PATTERN)
  })

  it("keeps the primary node ids only", () => {
    assert.deepStrictEqual([...primaryNodeIds(real)].sort(), [ID("1"), ID("2"), ID("3")])
  })
})

describe("findRecord (rules 2 and 3)", () => {
  it("rule 2: the same seed and at least half of the primary node ids gives the record", () => {
    const { record } = open(ALICE, seed1, real)
    const moved = { ...real, "10-0-0-3-7003": node("10.0.0.3", 7003, ID("9")) }
    assert.strictEqual(findRecord(ALICE, seed1, moved), record)
  })

  it("rule 2: the same seed with other primary node ids gives no record (a rebuilt cluster)", () => {
    open(ALICE, seed1, real)
    const rebuilt: ClusterNodeMap = {
      "10-0-0-1-7001": node("10.0.0.1", 7001, ID("a")),
      "10-0-0-2-7002": node("10.0.0.2", 7002, ID("b")),
      "10-0-0-3-7003": node("10.0.0.3", 7003, ID("c")),
    }
    assert.strictEqual(findRecord(ALICE, seed1, rebuilt), undefined)
  })

  it("rule 2: a change in replicas does not change the match", () => {
    const { record } = open(ALICE, seed1, real)
    const noReplicas = Object.fromEntries(Object.entries(real).map(([k, v]) => [k, { ...v, replicas: [] }]))
    assert.strictEqual(findRecord(ALICE, seed1, noReplicas), record)
  })

  it("rule 3: another seed passes the two-way check for a second real seed", () => {
    const { record } = open(ALICE, seed1, real)
    assert.strictEqual(findRecord(ALICE, seed2, real), record)
  })

  it("rule 3: a fake seed fails when the real cluster opened first", () => {
    open(ALICE, seed1, real)
    const fake = { ...real, "6-6-6-6-6379": node("6.6.6.6", 6379, ID("f")) }
    assert.strictEqual(findRecord(ALICE, { host: "6.6.6.6", port: 6379 }, fake), undefined)
  })

  it("rule 3: the real cluster fails to join a fake record when the fake opened first", () => {
    const fake = { ...real, "6-6-6-6-6379": node("6.6.6.6", 6379, ID("f")) }
    open(ALICE, { host: "6.6.6.6", port: 6379 }, fake)
    assert.strictEqual(findRecord(ALICE, seed1, real), undefined)
  })

  it("rule 3: compares hosts after normalization", () => {
    const topo: ClusterNodeMap = {
      "valkey-7001-7001": node("Valkey-7001", 7001, ID("1")),
      "valkey-7002-7002": node("valkey-7002.", 7002, ID("2")),
    }
    const { record } = open(ALICE, { host: "valkey-7001", port: 7001 }, topo)
    const other: ClusterNodeMap = { a: node("VALKEY-7001", 7001, ID("1")), b: node("valkey-7002", 7002, ID("2")) }
    assert.strictEqual(findRecord(ALICE, { host: "valkey-7002", port: 7002 }, other), record)
  })

  it("never matches a record of another Valkey user", () => {
    open("password~bob", seed1, real)
    assert.strictEqual(findRecord(ALICE, seed1, real), undefined)
    assert.strictEqual(findRecord(ALICE, seed2, real), undefined)
  })

  it("gives the latest connect when several records match", () => {
    const first = open(ALICE, seed1, real).record
    // Same proof for a second record: it is possible after a topology change on one of them.
    const second = recordFor({ identity: ALICE, seed: seed1, topology: real, collectorName: undefined })
    assert.notStrictEqual(first.clusterId, second.clusterId)
    joinRecord(second, { owner: createOwnerState("o2"), connectionId: "c2", seed: seed1 })
    assert.strictEqual(findRecord(ALICE, seed1, real), second)
    joinRecord(first, { owner: createOwnerState("o3"), connectionId: "c3", seed: seed1 })
    assert.strictEqual(findRecord(ALICE, seed1, real), first)
  })

  it("never matches a record named after a collector", () => {
    const record = recordFor({ identity: ALICE, seed: seed1, topology: real, collectorName: "prod" })
    joinRecord(record, { owner: createOwnerState("o"), connectionId: "c", seed: seed1 })
    assert.strictEqual(record.clusterId, "prod")
    assert.strictEqual(findRecord(ALICE, seed1, real), undefined)
    assert.strictEqual(findRecord(ALICE, seed2, real), undefined)
  })
})

describe("records: join, leave and topology", () => {
  it("replaces the topology and the node ids of the record", () => {
    const a = open(ALICE, seed1, real)
    const ownerB = createOwnerState("password~alice@10.0.0.2:7002")
    joinRecord(a.record, { owner: ownerB, connectionId: "c-b", seed: seed2 })
    const next = { ...real, "10-0-0-3-7003": node("10.0.0.3", 7003, ID("9")) }
    setTopology(a.record, next)
    assert.deepStrictEqual(topologyOf(a.owner, a.record.clusterId), next)
    assert.deepStrictEqual(topologyOf(ownerB, a.record.clusterId), next)
    assert.deepStrictEqual([...a.record.nodeIds].sort(), [ID("1"), ID("2"), ID("9")])
  })

  it("keeps the record until the last member leaves", () => {
    const a = open(ALICE, seed1, real)
    joinRecord(a.record, { owner: a.owner, connectionId: "c-db1", seed: seed1 })
    assert.strictEqual(leaveRecord(a.owner, a.connectionId, a.record.clusterId), false, "the owner still has a member")
    assert.strictEqual(clusterRecordOf(ALICE, a.record.clusterId), a.record)
    assert.strictEqual(leaveRecord(a.owner, "c-db1", a.record.clusterId), true)
    assert.strictEqual(clusterRecordOf(ALICE, a.record.clusterId), undefined)
  })

  it("treats a copy of the owner state as the same owner", () => {
    const a = open(ALICE, seed1, real)
    joinRecord(a.record, { owner: { ...a.owner }, connectionId: "c-copy", seed: seed1 })
    assert.strictEqual(leaveRecord(a.owner, a.connectionId, a.record.clusterId), false)
  })

  it("says that one owner left when it has no member left, while the other owner stays", () => {
    const a = open(ALICE, seed1, real)
    const ownerB = createOwnerState("password~alice@10.0.0.2:7002")
    joinRecord(a.record, { owner: ownerB, connectionId: "c-b", seed: seed2 })
    assert.strictEqual(leaveRecord(ownerB, "c-b", a.record.clusterId), true)
    assert.strictEqual(clusterRecordOf(ALICE, a.record.clusterId), a.record)
  })

  it("keeps the seeds of its members for rule 2", () => {
    const a = open(ALICE, seed1, real)
    joinRecord(a.record, { owner: createOwnerState("o"), connectionId: "c-b", seed: seed2 })
    assert.strictEqual(findRecord(ALICE, seed2, real), a.record)
  })
})

describe("findCollectorFor and resolveClusterId (rule 1)", () => {
  const handle = (name: string, state: CollectorHandle["state"], valkeyNodeIds: string[] | undefined, mode = "cluster"): CollectorHandle => ({
    name, state, metricsURI: "http://127.0.0.1:1", pid: 1, lastSeen: 0, key: "k", config: {} as never,
    everReady: state === "ready", firstStartAt: Date.now(),
    topology: valkeyNodeIds && {
      name, mode: mode as "cluster",
      nodes: valkeyNodeIds.map((id, i) => ({ nodeId: `n${i}`, valkeyNodeId: id, collected: true })),
    },
  })

  afterEach(() => mock.timers.reset())

  it("picks the collector with the most node-id matches", async () => {
    const handles = [handle("other", "ready", [ID("1")]), handle("prod", "ready", [ID("1"), ID("2"), ID("3")])]
    const found = await findCollectorFor(new Set([ID("1"), ID("2"), ID("3")]), { all: () => handles })
    assert.strictEqual(found?.name, "prod")
  })

  it("gives no collector when no node id matches, and skips a collector in error", async () => {
    const handles = [handle("prod", "error", [ID("1")]), handle("other", "ready", [ID("9")])]
    assert.strictEqual(await findCollectorFor(new Set([ID("1")]), { all: () => handles }), undefined)
  })

  it("waits for a starting collector, and for a ready one with no topology, for at most 10 s", async () => {
    mock.timers.enable({ apis: ["setTimeout", "Date"] })
    // Step the fake clock, and let the polling loop run between steps.
    const advance = async (ms: number) => {
      for (let t = 0; t < ms; t += 100) {
        mock.timers.tick(100)
        await new Promise((r) => setImmediate(r))
      }
    }
    const starting = handle("prod", "starting", undefined)
    const pending = findCollectorFor(new Set([ID("1")]), { all: () => [starting] })
    await advance(3000)
    starting.state = "ready"
    await advance(1000)
    starting.topology = handle("prod", "ready", [ID("1")]).topology
    await advance(500)
    assert.strictEqual((await pending)?.name, "prod")

    const stuck = handle("slow", "starting", undefined)
    let settled = false
    const late = findCollectorFor(new Set([ID("1")]), { all: () => [stuck] }).finally(() => { settled = true })
    await advance(COLLECTOR_WAIT_MS - 1000)
    assert.strictEqual(settled, false)
    await advance(1500)
    assert.strictEqual(await late, undefined)
    assert.strictEqual(COLLECTOR_WAIT_MS, 10_000)
  })

  it("does not wait for a collector that was ready before and now restarts", async () => {
    mock.timers.enable({ apis: ["setTimeout", "Date"] })
    // A collector whose seed is down: it was ready, then it exits and restarts with a backoff.
    const restarting = { ...handle("broken", "starting", undefined), everReady: true }
    const ready = handle("prod", "ready", [ID("1")])
    let settled = false
    const result = findCollectorFor(new Set([ID("1")]), { all: () => [restarting, ready] }).finally(() => { settled = true })
    await new Promise((r) => setImmediate(r))
    assert.strictEqual(settled, true, "the connect does not wait")
    assert.strictEqual((await result)?.name, "prod")
  })

  it("does not wait for a collector that is still not ready a minute after its first start", async () => {
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 })
    // A collector whose seed is down: it exits and restarts with a backoff, and it was never ready.
    const broken = { ...handle("broken", "starting", undefined), firstStartAt: 1_000_000 - STARTUP_WAIT_WINDOW_MS }
    const ready = handle("prod", "ready", [ID("1")])
    let settled = false
    const result = findCollectorFor(new Set([ID("1")]), { all: () => [broken, ready] }).finally(() => { settled = true })
    await new Promise((r) => setImmediate(r))
    assert.strictEqual(settled, true, "the connect does not wait")
    assert.strictEqual((await result)?.name, "prod")
    assert.strictEqual(STARTUP_WAIT_WINDOW_MS, 60_000)
  })

  it("uses the collector name when the collector finds the nonce with the expected user", async () => {
    const handles = [handle("prod", "ready", [ID("1"), ID("2"), ID("3")])]
    const bind = mock.fn<(handle: CollectorHandle, nonce: string) => Promise<{ found: boolean; users: string[] }>>(
      async () => ({ found: true, users: ["alice"] }),
    )
    const id = await resolveClusterId({
      identity: ALICE, valkeyUser: "alice", seed: seed1, topology: real, nonce: "valkey_admin_" + "0".repeat(24),
    }, { supervisor: { all: () => handles }, bind })
    assert.deepStrictEqual({ clusterId: id.clusterId, collectorName: id.collectorName }, { clusterId: "prod", collectorName: "prod" })
    assert.strictEqual(bind.mock.calls.length, 1)
    assert.strictEqual(bind.mock.calls[0].arguments[0], handles[0])
  })

  it("does not bind when the nonce shows another user, and falls back to a server id", async () => {
    const handles = [handle("prod", "ready", [ID("1"), ID("2"), ID("3")])]
    const id = await resolveClusterId({
      identity: ALICE, valkeyUser: "alice", seed: seed1, topology: real, nonce: "valkey_admin_" + "0".repeat(24),
    }, { supervisor: { all: () => handles }, bind: async () => ({ found: true, users: ["mallory"] }) })
    assert.match(id.clusterId, SERVER_ID_PATTERN)
    assert.strictEqual(id.collectorName, undefined)
  })

  it("falls back to rule 2 or 3, then to a new server id", async () => {
    const none = { supervisor: { all: () => [] }, bind: async () => ({ found: false, users: [] }) }
    const input = { identity: ALICE, valkeyUser: "alice", seed: seed1, topology: real, nonce: "valkey_admin_" + "0".repeat(24) }
    const first = await resolveClusterId(input, none)
    assert.match(first.clusterId, SERVER_ID_PATTERN)
    joinRecord(first.record, { owner: createOwnerState("o"), connectionId: "c", seed: seed1 })
    const second = await resolveClusterId({ ...input, seed: seed2 }, none)
    assert.strictEqual(second.clusterId, first.clusterId)
  })

  it("gives a bind error no collector, and the connect still gets an id", async () => {
    const handles = [handle("prod", "ready", [ID("1")])]
    const id = await resolveClusterId({
      identity: ALICE, valkeyUser: "alice", seed: seed1, topology: real, nonce: "valkey_admin_" + "0".repeat(24),
    }, { supervisor: { all: () => handles }, bind: async () => { throw new Error("collector down") } })
    assert.match(id.clusterId, SERVER_ID_PATTERN)
  })
})

describe("resolveStandaloneCollector", () => {
  const RUN = "a".repeat(40)
  const standalone = (name: string, runId: string | null, state: CollectorHandle["state"] = "ready"): CollectorHandle => ({
    name, state, metricsURI: "u", pid: 1, lastSeen: 0, key: "k", config: {} as never,
    everReady: state === "ready", firstStartAt: Date.now(),
    topology: { name, mode: "standalone", nodes: [{ nodeId: "n", runId, collected: true }] },
  })

  it("binds the standalone collector with the same run_id", async () => {
    const bind = mock.fn(async () => ({ found: true, users: ["default"] }))
    const name = await resolveStandaloneCollector({ runId: RUN, valkeyUser: "default", nonce: "valkey_admin_" + "1".repeat(24) },
      { supervisor: { all: () => [standalone("other", "b".repeat(40)), standalone("solo", RUN)] }, bind })
    assert.strictEqual(name, "solo")
    assert.strictEqual(bind.mock.calls.length, 1)
  })

  it("gives no collector with no run_id match, and with no valid run_id", async () => {
    const bind = mock.fn(async () => ({ found: true, users: ["default"] }))
    const deps = { supervisor: { all: () => [standalone("solo", RUN)] }, bind }
    assert.strictEqual(await resolveStandaloneCollector({ runId: "b".repeat(40), valkeyUser: "default", nonce: "n" }, deps), undefined)
    assert.strictEqual(await resolveStandaloneCollector({ runId: undefined, valkeyUser: "default", nonce: "n" }, deps), undefined)
    assert.strictEqual(bind.mock.calls.length, 0)
  })
})
