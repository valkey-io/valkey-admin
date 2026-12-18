import { describe, expect, it, vi } from "vitest"

vi.mock("@valkey/valkey-glide", () => ({ InfoOptions: { Server: "server" } }))

import {
  MAX_TOPOLOGY_NODES,
  REMOVE_AFTER_MS,
  TopologyError,
  makeTopologyTracker,
  nodeIdOf,
  parseClusterShards,
  parseRunId
} from "./tracker.js"

const ID = (n) => String(n).padStart(2, "0").repeat(20)
const kv = (record) => Object.entries(record).map(([key, value]) => ({ key, value }))

/** A `CLUSTER SHARDS` reply in the shape that Glide returns: arrays of `{ key, value }`. */
const node = (fields) => kv({
  id: ID(1), port: 7001, ip: "10.0.0.1", endpoint: "10.0.0.1", role: "master", "replication-offset": 1, health: "online",
  ...fields,
})
const shard = (slots, nodes) => kv({ slots, nodes, id: "f".repeat(40) })

const threeShards = () => [
  shard([0, 5460], [node({ id: ID(1), port: 7001 }), node({ id: ID(4), port: 7004, role: "replica" })]),
  shard([5461, 10922], [node({ id: ID(2), port: 7002, role: "primary" }), node({ id: ID(5), port: 7005, role: "slave" })]),
  shard([10923, 16383], [node({ id: ID(3), port: 7003 }), node({ id: ID(6), port: 7006, role: "replica" })]),
]

const log = () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() })

describe("parseClusterShards", () => {
  it("reads the Glide { key, value } shape, master and primary, replicas and slots", () => {
    const nodes = parseClusterShards(threeShards())
    expect(nodes).toHaveLength(6)
    expect(nodes.filter((n) => n.role === "primary").map((n) => n.port)).toEqual([7001, 7002, 7003])
    expect(nodes.filter((n) => n.role === "replica").map((n) => n.port)).toEqual([7004, 7005, 7006])
    expect(nodes[0]).toMatchObject({
      nodeId: "10-0-0-1-7001", host: "10.0.0.1", port: 7001, valkeyNodeId: ID(1), health: "online", hasSlots: true,
    })
  })

  it("also reads a reply of plain objects", () => {
    const plain = { id: ID(1), port: 7001, ip: "10.0.0.1", endpoint: "10.0.0.1", role: "master", health: "online" }
    const reply = [{ slots: [0, 16383], nodes: [plain] }]
    expect(parseClusterShards(reply)).toHaveLength(1)
  })

  it("marks a primary with no slots", () => {
    const [n] = parseClusterShards([shard([], [node({})])])
    expect(n).toMatchObject({ role: "primary", hasSlots: false })
  })

  it("uses the endpoint, and the ip when the endpoint is ? or empty", () => {
    const nodes = parseClusterShards([shard([0, 16383], [
      node({ id: ID(1), endpoint: "valkey-1.internal", ip: "10.0.0.1" }),
      node({ id: ID(2), endpoint: "?", ip: "10.0.0.2", role: "replica" }),
      node({ id: ID(3), endpoint: "", ip: "10.0.0.3", role: "replica" }),
    ])])
    expect(nodes.map((n) => n.host)).toEqual(["valkey-1.internal", "10.0.0.2", "10.0.0.3"])
    expect(nodes[0].nodeId).toBe("valkey-1-internal-7001")
  })

  it("uses tls-port with TLS", () => {
    const [n] = parseClusterShards([shard([0, 16383], [node({ port: 7001, "tls-port": 8001 })])], { tls: true })
    expect(n.port).toBe(8001)
  })

  it("keeps health and role to known values", () => {
    const nodes = parseClusterShards([shard([0, 16383], [
      node({ id: ID(1), port: 7001, health: "loading" }),
      node({ id: ID(2), port: 7002, health: "<script>", role: "replica" }),
      node({ id: ID(3), port: 7003, role: "witch" }),
    ])])
    expect(nodes.map((n) => n.health)).toEqual(["loading", "unknown", "online"])
    expect(nodes.map((n) => n.role)).toEqual(["primary", "replica", "unknown"])
  })

  it.each([
    ["__proto__"],
    ["A".repeat(40)],
    [ID(1).slice(1)],
    [42],
  ])("rejects the whole reply for the node id %s", (id) => {
    const reply = [shard([0, 16383], [node({ id: ID(1) }), node({ id, role: "replica", port: 7002 })])]
    expect(() => parseClusterShards(reply)).toThrow(TopologyError)
  })

  it.each([
    [{ endpoint: "a/b", ip: "a/b" }],
    [{ endpoint: "has space", ip: "has space" }],
    [{ endpoint: "", ip: "" }],
    [{ port: 0 }],
    [{ port: 70000 }],
    [{ port: "7001" }],
  ])("rejects the whole reply for the address %j", (fields) => {
    expect(() => parseClusterShards([shard([0, 16383], [node(fields)])])).toThrow(TopologyError)
  })

  it("rejects two nodes with the same address", () => {
    const reply = [shard([0, 16383], [node({ id: ID(1) }), node({ id: ID(2), role: "replica" })])]
    expect(() => parseClusterShards(reply)).toThrow(TopologyError)
  })

  it(`rejects more than ${MAX_TOPOLOGY_NODES} nodes`, () => {
    const nodes = Array.from({ length: MAX_TOPOLOGY_NODES + 1 }, (_, i) =>
      node({ id: i.toString(16).padStart(40, "0"), port: 1000 + i, role: i === 0 ? "master" : "replica" }))
    expect(() => parseClusterShards([shard([0, 16383], nodes)])).toThrow(TopologyError)
    expect(() => parseClusterShards([shard([0, 16383], nodes.slice(0, MAX_TOPOLOGY_NODES))])).not.toThrow()
  })

  it("rejects a reply that is not a list", () => {
    expect(() => parseClusterShards("nope")).toThrow(TopologyError)
    expect(() => parseClusterShards([shard([0, 16383], "nodes")])).toThrow(TopologyError)
  })
})

describe("parseRunId", () => {
  it("reads run_id from INFO server", () => {
    expect(parseRunId(`# Server\r\nredis_version:7.2.4\r\nrun_id:${ID(7)}\r\ntcp_port:6379\r\n`)).toBe(ID(7))
  })

  it.each([["run_id:__proto__"], [`run_id:${"ab".repeat(20).toUpperCase()}`], ["tcp_port:6379"], [""]])("rejects %j", (raw) => {
    expect(() => parseRunId(raw)).toThrow(TopologyError)
  })
})

describe("makeTopologyTracker (cluster)", () => {
  const setup = (reply = threeShards(), logger = log()) => {
    let t = 1_000_000
    let current = reply
    const client = { customCommand: vi.fn(async () => current) }
    const tracker = makeTopologyTracker({
      client, mode: "cluster", seed: { host: "10.0.0.1", port: 7001 }, now: () => t, log: logger,
    })
    return {
      tracker,
      client,
      setReply: (next) => { current = next },
      advance: (ms) => { t += ms },
    }
  }

  it("has no target before the first read", () => {
    expect(setup().tracker.targets()).toEqual([])
  })

  it("collects the primaries that serve slots and are online, and lists the other nodes", async () => {
    const reply = threeShards()
    reply.push(shard([], [node({ id: ID(7), port: 7007 })]))
    reply[2] = shard([10923, 16383], [node({ id: ID(3), port: 7003, health: "failed" }), node({ id: ID(6), port: 7006, role: "replica" })])
    const { tracker, client } = setup(reply)
    await tracker.refresh()
    expect(client.customCommand).toHaveBeenCalledWith(["CLUSTER", "SHARDS"])
    expect(tracker.targets()).toEqual([
      { nodeId: "10-0-0-1-7001", host: "10.0.0.1", port: 7001 },
      { nodeId: "10-0-0-1-7002", host: "10.0.0.1", port: 7002 },
    ])
    const byPort = new Map(tracker.topology().map((n) => [n.port, n]))
    expect(byPort.get(7003)).toMatchObject({ collected: false, health: "failed" })
    expect(byPort.get(7004)).toMatchObject({ collected: false, role: "replica", removed: false })
    expect(byPort.get(7007)).toMatchObject({ collected: false, role: "primary" })
    expect(tracker.get("10-0-0-1-7001")).toMatchObject({ collected: true, valkeyNodeId: ID(1) })
    expect(tracker.get("__proto__")).toBeUndefined()
  })

  it("follows a failover: the new primary is collected at once, the old one is removed after 60 s", async () => {
    const { tracker, setReply, advance } = setup()
    const removed = []
    tracker.changes$.subscribe(({ removedNodeIds }) => removed.push(...removedNodeIds))
    await tracker.refresh()

    const failedOver = threeShards()
    failedOver[0] = shard([0, 5460], [node({ id: ID(1), port: 7001, role: "replica" }), node({ id: ID(4), port: 7004, role: "master" })])
    setReply(failedOver)
    advance(5000)
    await tracker.refresh()
    expect(tracker.targets().map((t) => t.port)).toEqual([7004, 7002, 7003])
    expect(tracker.get("10-0-0-1-7001")).toMatchObject({ collected: false, removed: false })

    advance(REMOVE_AFTER_MS - 5000 - 1)
    await tracker.refresh()
    expect(tracker.get("10-0-0-1-7001").removed).toBe(false)
    expect(removed).toEqual([])

    advance(1)
    await tracker.refresh()
    expect(tracker.get("10-0-0-1-7001")).toMatchObject({ collected: false, removed: true, role: "replica" })
    expect(removed).toEqual(["10-0-0-1-7001"])

    // Removed once, not again on the next read.
    advance(5000)
    await tracker.refresh()
    expect(removed).toEqual(["10-0-0-1-7001"])
  })

  it("keeps a node that left the reply for 60 s, then drops it", async () => {
    const { tracker, setReply, advance } = setup()
    await tracker.refresh()
    setReply(threeShards().slice(0, 2))
    advance(5000)
    await tracker.refresh()
    expect(tracker.get("10-0-0-1-7003")).toMatchObject({ collected: false, removed: false })
    advance(REMOVE_AFTER_MS)
    await tracker.refresh()
    expect(tracker.get("10-0-0-1-7003")).toBeUndefined()
    expect(tracker.get("10-0-0-1-7006")).toBeUndefined()
  })

  it("collects a node again when it serves slots again", async () => {
    const { tracker, setReply, advance } = setup()
    await tracker.refresh()
    const scaledIn = threeShards()
    scaledIn[1] = shard([], [node({ id: ID(2), port: 7002 }), node({ id: ID(5), port: 7005, role: "replica" })])
    setReply(scaledIn)
    advance(5000)
    await tracker.refresh()
    expect(tracker.get("10-0-0-1-7002").collected).toBe(false)
    setReply(threeShards())
    advance(5000)
    await tracker.refresh()
    expect(tracker.get("10-0-0-1-7002")).toMatchObject({ collected: true, removed: false })
  })

  it("keeps the last good topology when a reply is not valid, and logs once", async () => {
    const logger = log()
    const { tracker, setReply, advance } = setup(threeShards(), logger)
    const { warn } = logger
    await tracker.refresh()
    const bad = threeShards()
    bad[0] = shard([0, 5460], [node({ id: "__proto__", port: 7001 })])
    setReply(bad)
    advance(5000)
    await tracker.refresh()
    advance(5000)
    await tracker.refresh()
    expect(tracker.targets()).toHaveLength(3)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).not.toContain("__proto__")
  })

  it("keeps the topology when the read fails", async () => {
    const { tracker, client, advance } = setup()
    await tracker.refresh()
    client.customCommand.mockRejectedValueOnce(new Error("timed out"))
    advance(5000)
    await tracker.refresh()
    expect(tracker.targets()).toHaveLength(3)
  })
})

describe("makeTopologyTracker (standalone)", () => {
  it("collects the seed at once, and replaces run_id on each read", async () => {
    let runId = ID(1)
    const client = { info: vi.fn(async () => `run_id:${runId}\r\n`) }
    const tracker = makeTopologyTracker({
      client, mode: "standalone", seed: { host: "valkey.internal", port: 6379 }, now: () => 1, log: log(),
    })
    expect(tracker.targets()).toEqual([{ nodeId: "valkey-internal-6379", host: "valkey.internal", port: 6379 }])
    expect(tracker.get("valkey-internal-6379").runId).toBeNull()

    await tracker.refresh()
    expect(client.info).toHaveBeenCalledWith(["server"])
    expect(tracker.topology()).toEqual([expect.objectContaining({
      nodeId: "valkey-internal-6379", runId: ID(1), role: "primary", collected: true,
    })])

    runId = ID(2)
    await tracker.refresh()
    expect(tracker.get("valkey-internal-6379").runId).toBe(ID(2))

    runId = "__proto__"
    await tracker.refresh()
    expect(tracker.get("valkey-internal-6379").runId).toBe(ID(2))
  })
})

describe("nodeIdOf", () => {
  it("builds the node id that the server builds", () => {
    expect(nodeIdOf("Valkey-1.Internal.", 6379)).toBe("valkey-1-internal-6379")
    expect(nodeIdOf("10.0.0.1", 7001)).toBe("10-0-0-1-7001")
  })
})
