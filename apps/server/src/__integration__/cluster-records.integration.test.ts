import { after, before, describe, it } from "node:test"
import assert from "node:assert/strict"
import { buildConnectionId, VALKEY } from "valkey-common"
import { WsClient, type InboundMessage } from "./harness/wsClient"
import { WS_URL } from "./harness/fixture"
import { startFakeClusterNode, type FakeClusterNode, type FakeSlotRange } from "./harness/fakeClusterNode"

/**
 * Cluster records on `valkey-u7011..7013`, a second cluster that
 * no collector covers. Every case uses `appuser`, so the attacker is the same
 * Valkey user as the victim.
 *
 * The fake nodes run on the host. The server in the compose stack reaches
 * them as `host.docker.internal` (set FAKE_NODE_HOST for other setups).
 */
const FAKE_NODE_HOST = process.env.FAKE_NODE_HOST ?? "host.docker.internal"
const SERVER_ID = /^~[a-z0-9]{8}$/

const user = { username: "appuser", password: "admin" }
const details = (host: string, port: number, db = 0) => ({
  host, port: String(port), ...user, tls: false, verifyTlsCertificate: false, endpointType: "node" as const, db,
})

type Connected = { connectionId: string; clusterId: string; clusterNodes: Record<string, { host: string; port: number; id?: string }> }

/** Connect, and wait for the cluster reply, or a rejection. */
const connect = async (ws: WsClient, host: string, port: number, db = 0, timeoutMs = 45000): Promise<Connected | InboundMessage> => {
  const connectionId = buildConnectionId(host, String(port), db)
  ws.send({ type: VALKEY.CONNECTION.connectPending, payload: { connectionId, connectionDetails: details(host, port, db) } })
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const [fulfilled, rejected] = await Promise.all([
      ws.collectFor(VALKEY.CONNECTION.clusterConnectFulfilled, 1000),
      ws.collectFor(VALKEY.CONNECTION.connectRejected, 100),
    ])
    const mine = fulfilled.find((m) => m.payload?.connectionId === connectionId)
    if (mine) {
      const added = await ws.waitFor(VALKEY.CLUSTER.addCluster, 5000)
      return { connectionId, clusterId: mine.payload.connectionDetails.clusterId, clusterNodes: added.payload.clusterNodes }
    }
    const no = rejected.find((m) => m.payload?.connectionId === connectionId)
    if (no) return no
  }
  throw new Error(`connect to ${host}:${port} did not settle`)
}

const isConnected = (c: Connected | InboundMessage): c is Connected => "clusterId" in c

const close = async (ws: WsClient, connectionId: string) => {
  ws.send({ type: VALKEY.CONNECTION.closeConnection, payload: { connectionId } })
  await ws.waitFor(VALKEY.CONNECTION.closeConnectionFulfilled, 10000)
}

/** Three fake nodes that announce each other, with the given node ids. `extra` adds slot ranges. */
const startFakeCluster = async (
  nodeIds: string[],
  extra: FakeSlotRange[] = [],
): Promise<{ nodes: FakeClusterNode[]; slots: FakeSlotRange[] }> => {
  const slots: FakeSlotRange[] = []
  const nodes = await Promise.all(nodeIds.map(() => startFakeClusterNode(slots)))
  const ranges = nodes.length + extra.length
  nodes.forEach((n, i) => {
    const from = Math.floor((16384 / ranges) * i)
    const to = Math.floor((16384 / ranges) * (i + 1)) - 1
    slots.push([from, to, [FAKE_NODE_HOST, n.port, nodeIds[i]]])
  })
  extra.forEach(([, , ...owners], j) => {
    const i = nodes.length + j
    const from = Math.floor((16384 / ranges) * i)
    const to = i === ranges - 1 ? 16383 : Math.floor((16384 / ranges) * (i + 1)) - 1
    slots.push([from, to, ...owners])
  })
  return { nodes, slots }
}

describe("integration / cluster records", async () => {
  const victim = await WsClient.connect(WS_URL)
  const attacker = await WsClient.connect(WS_URL)
  let realIds: string[] = []
  const fakes: FakeClusterNode[] = []

  before(async () => {
    const first = await connect(victim, "valkey-u7011", 7011)
    assert.ok(isConnected(first), `the second cluster connects: ${JSON.stringify(first)}`)
    realIds = Object.values(first.clusterNodes).map((n) => n.id ?? "").sort()
    assert.equal(realIds.length, 3)
    await close(victim, first.connectionId)
  })

  after(async () => {
    await victim.close()
    await attacker.close()
    await Promise.all(fakes.map((f) => f.close()))
  })

  it("rule 1: a connection to the collected cluster gets the collector name, through any seed", async () => {
    const a = await connect(victim, "valkey-7001", 7001)
    const b = await connect(victim, "valkey-7002", 7002)
    try {
      assert.ok(isConnected(a) && isConnected(b))
      assert.equal(a.clusterId, "integration")
      assert.equal(b.clusterId, "integration")
    } finally {
      if (isConnected(b)) await close(victim, b.connectionId)
      if (isConnected(a)) await close(victim, a.connectionId)
    }
  })

  it("rule 2: a second connection through the same seed in database 1 gets the first one's server id", async () => {
    const db0 = await connect(victim, "valkey-u7011", 7011, 0)
    const db1 = await connect(victim, "valkey-u7011", 7011, 1)
    try {
      assert.ok(isConnected(db0) && isConnected(db1))
      assert.match(db0.clusterId, SERVER_ID)
      assert.equal(db1.clusterId, db0.clusterId)
    } finally {
      if (isConnected(db1)) await close(victim, db1.connectionId)
      if (isConnected(db0)) await close(victim, db0.connectionId)
    }
  })

  it("rule 3: a connection through another primary of the same cluster gets the same server id", async () => {
    const a = await connect(victim, "valkey-u7011", 7011)
    const b = await connect(victim, "valkey-u7012", 7012)
    try {
      assert.ok(isConnected(a) && isConnected(b))
      assert.equal(b.clusterId, a.clusterId)
    } finally {
      if (isConnected(b)) await close(victim, b.connectionId)
      if (isConnected(a)) await close(victim, a.connectionId)
    }
  })

  it("a closed cluster gets a new server id at its next connect", async () => {
    const a = await connect(victim, "valkey-u7011", 7011)
    assert.ok(isConnected(a))
    await close(victim, a.connectionId)
    const b = await connect(victim, "valkey-u7011", 7011)
    try {
      assert.ok(isConnected(b))
      assert.notEqual(b.clusterId, a.clusterId)
    } finally {
      if (isConnected(b)) await close(victim, b.connectionId)
    }
  })

  it("fake A (real node ids, fake addresses): a new server id when the real cluster opened first", async () => {
    const real = await connect(victim, "valkey-u7011", 7011)
    const fake = await startFakeCluster(realIds)
    fakes.push(...fake.nodes)
    try {
      assert.ok(isConnected(real))
      const forged = await connect(attacker, FAKE_NODE_HOST, fake.nodes[0].port)
      assert.ok(isConnected(forged), `the fake connects: ${JSON.stringify(forged)}`)
      assert.match(forged.clusterId, SERVER_ID)
      assert.notEqual(forged.clusterId, real.clusterId)
      await close(attacker, forged.connectionId)
    } finally {
      if (isConnected(real)) await close(victim, real.connectionId)
    }
  })

  it("fake A: the real cluster gets a new server id when the fake opened first", async () => {
    const fake = await startFakeCluster(realIds)
    fakes.push(...fake.nodes)
    const forged = await connect(attacker, FAKE_NODE_HOST, fake.nodes[0].port)
    assert.ok(isConnected(forged), `the fake connects: ${JSON.stringify(forged)}`)
    try {
      const real = await connect(victim, "valkey-u7011", 7011)
      assert.ok(isConnected(real))
      assert.notEqual(real.clusterId, forged.clusterId)
      assert.ok(!JSON.stringify(real.clusterNodes).includes(FAKE_NODE_HOST))
      await close(victim, real.connectionId)
    } finally {
      await close(attacker, forged.connectionId)
    }
  })

  it("fake B (the fake topology lists the real seed): a new server id, and the real topology does not change", async () => {
    const real = await connect(victim, "valkey-u7011", 7011)
    assert.ok(isConnected(real))
    const seedId = Object.values(real.clusterNodes).find((n) => n.port === 7011)?.id
    assert.ok(seedId)
    // Only the side "the new topology lists a record seed" passes.
    const fake = await startFakeCluster(["d".repeat(40), "e".repeat(40), "f".repeat(40)], [[0, 0, ["valkey-u7011", 7011, seedId]]])
    fakes.push(...fake.nodes)
    try {
      const forged = await connect(attacker, FAKE_NODE_HOST, fake.nodes[0].port)
      assert.ok(isConnected(forged), `the fake connects: ${JSON.stringify(forged)}`)
      assert.notEqual(forged.clusterId, real.clusterId)
      await close(attacker, forged.connectionId)

      victim.send({ type: VALKEY.CLUSTER.setClusterData, payload: { connectionId: real.connectionId, clusterId: real.clusterId } })
      const data = await victim.waitFor(VALKEY.CLUSTER.setClusterData, 15000)
      assert.deepEqual(Object.keys(data.payload.clusterNodes ?? {}).sort(), Object.keys(real.clusterNodes).sort())
      assert.ok(!JSON.stringify(data.payload.clusterNodes).includes(FAKE_NODE_HOST))
    } finally {
      await close(victim, real.connectionId)
    }
  })
})
