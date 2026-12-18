import { after, before, describe, it } from "node:test"
import assert from "node:assert/strict"
import { GlideClient } from "@valkey/valkey-glide"
import { buildConnectionId, VALKEY } from "valkey-common"
import { WsClient, type InboundMessage } from "./harness/wsClient"
import { WS_URL } from "./harness/fixture"

/**
 * Node pages use the cluster connection's own client.
 *
 * The user `nodepages` is used by this file only, so no other test or
 * collector opens connections as it. The test reads `CLIENT LIST` on each
 * primary from the host, as `appuser`, through the published ports.
 */
const USER = { username: "nodepages", password: "nodepages" }
const NONCE = /^valkey_admin_[0-9a-f]{24}$/
const PRIMARIES = [7001, 7002, 7003]

const details = (db: number) => ({
  host: "valkey-7001", port: "7001", ...USER, tls: false, verifyTlsCertificate: false, endpointType: "node" as const, db,
})

type ClientLine = Record<string, string>

const parseClientList = (raw: string): ClientLine[] => raw.trim().split("\n").filter(Boolean).map((line) =>
  Object.fromEntries(line.trim().split(" ").map((kv) => {
    const at = kv.indexOf("=")
    return [kv.slice(0, at), kv.slice(at + 1)]
  })))

describe("integration / node pages", async () => {
  const ws = await WsClient.connect(WS_URL)
  const observers = new Map<number, GlideClient>()
  let connectionId = ""
  let clusterId = ""
  let nodeIds: Record<number, string> = {}

  // The server's connections of `nodepages` on one node: the nonce clients and the Glide management connections.
  const serverLines = async (port: number): Promise<ClientLine[]> => {
    const raw = String(await observers.get(port)!.customCommand(["CLIENT", "LIST"]))
    const lines = parseClientList(raw).filter((l) => l.user === USER.username)
    const nonceAddrs = new Set(lines.filter((l) => NONCE.test(l.name)).map((l) => l.addr.slice(0, l.addr.lastIndexOf(":"))))
    return lines.filter((l) =>
      (NONCE.test(l.name) || l.name === "glide_management_connection")
      && nonceAddrs.has(l.addr.slice(0, l.addr.lastIndexOf(":"))))
  }
  const counts = async () => Object.fromEntries(await Promise.all(PRIMARIES.map(async (p) => [p, (await serverLines(p)).length])))
  const nonces = async (port: number) => new Set((await serverLines(port)).filter((l) => NONCE.test(l.name)).map((l) => l.name))

  const reply = async (types: string[], timeoutMs = 10000): Promise<InboundMessage> =>
    Promise.race(types.map((type) => ws.waitFor(type, timeoutMs)))

  const connect = async (db: number) => {
    const id = buildConnectionId("valkey-7001", "7001", db)
    ws.send({ type: VALKEY.CONNECTION.connectPending, payload: { connectionId: id, connectionDetails: details(db) } })
    const fulfilled = await ws.waitFor(VALKEY.CONNECTION.clusterConnectFulfilled, 45000)
    const added = await ws.waitFor(VALKEY.CLUSTER.addCluster, 5000)
    return {
      id,
      clusterId: fulfilled.payload.connectionDetails.clusterId as string,
      nodes: added.payload.clusterNodes as Record<string, { port: number }>,
    }
  }

  // The reply of this command on this connection. Replies of other requests stay unread.
  const send = async (id: string, command: string, nodeId?: string): Promise<InboundMessage> => {
    ws.send({ type: VALKEY.COMMAND.sendRequested, payload: { connectionId: id, command, ...(nodeId && { clusterId, nodeId }) } })
    const deadline = Date.now() + 10000
    while (Date.now() < deadline) {
      const r = await reply([VALKEY.COMMAND.sendFulfilled, VALKEY.COMMAND.sendFailed], deadline - Date.now())
      if (r.meta?.command === command && r.meta?.connectionId === id) return r
    }
    throw new Error(`no reply to ${command} on ${id}`)
  }

  before(async () => {
    for (const port of PRIMARIES) {
      observers.set(port, await GlideClient.createClient({
        addresses: [{ host: "localhost", port }], credentials: { username: "appuser", password: "admin" }, requestTimeout: 5000,
      }))
    }
    const c = await connect(0)
    connectionId = c.id
    clusterId = c.clusterId
    nodeIds = Object.fromEntries(Object.entries(c.nodes).map(([nodeId, n]) => [n.port, nodeId]))
    assert.deepEqual(Object.keys(nodeIds).map(Number).sort(), PRIMARIES)
  })

  after(async () => {
    ws.send({ type: VALKEY.CONNECTION.closeConnection, payload: { connectionId } })
    await ws.close()
    for (const o of observers.values()) o.close()
  })

  it("runs a keyless command on the node that the nodeId names", async () => {
    for (const port of PRIMARIES) {
      const r = await send(connectionId, "CONFIG GET port", nodeIds[port])
      assert.equal(r.type, VALKEY.COMMAND.sendFulfilled, JSON.stringify(r.payload))
      assert.equal(r.meta?.nodeId, nodeIds[port])
      assert.ok(JSON.stringify(r.payload).includes(String(port)), `node ${port} answered ${JSON.stringify(r.payload)}`)
    }
  })

  it("refuses MULTI from a node page, so the other views of the connection are not queued (#472)", async () => {
    // Read the frame with a listener: `send` races two waiters, and a waiter of an earlier
    // `send` that lost its race stays registered and would take this reply.
    const frames: InboundMessage[] = []
    ws.onAnyMessage((raw) => {
      const frame = JSON.parse(raw) as InboundMessage
      if (frame.meta?.command === "MULTI") frames.push(frame)
    })
    ws.send({ type: VALKEY.COMMAND.sendRequested, payload: { connectionId, clusterId, command: "MULTI", nodeId: nodeIds[PRIMARIES[0]] } })
    const deadline = Date.now() + 5000
    while (frames.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50))
    const [r] = frames
    assert.equal(r?.type, VALKEY.COMMAND.sendFailed)
    assert.match(String(r.payload), /Command blocked: MULTI changes the transaction state of the shared connection/)
    // The shared client still answers a normal command.
    const after = await send(connectionId, "PING", nodeIds[PRIMARIES[0]])
    assert.equal(after.type, VALKEY.COMMAND.sendFulfilled, JSON.stringify(after.payload))
  })

  it("rejects a nodeId that is not a primary of the cluster", async () => {
    ws.send({ type: VALKEY.COMMAND.sendRequested, payload: { connectionId, clusterId, command: "PING", nodeId: "valkey-7004-7004" } })
    const rejected = await ws.waitFor(VALKEY.ERROR.actionRejected, 5000)
    assert.equal(rejected.payload.actionType, VALKEY.COMMAND.sendRequested)
  })

  it("has one nonce client on each primary, and node pages open no connection", async () => {
    for (const port of PRIMARIES) assert.equal((await nonces(port)).size, 1, `one nonce on ${port}`)
    const before = await counts()
    for (const port of PRIMARIES) {
      await send(connectionId, "INFO server", nodeIds[port])
      ws.send({ type: VALKEY.STATS.setData, payload: { connectionId, clusterId, nodeId: nodeIds[port] } })
      await reply([VALKEY.STATS.setData, VALKEY.STATS.setError])
    }
    await new Promise((r) => setTimeout(r, 2000))
    assert.deepEqual(await counts(), before)
  })

  it("gives a database 1 connection its own client, and its keys stay in database 1", async () => {
    const db1 = await connect(1)
    try {
      for (const port of PRIMARIES) assert.equal((await nonces(port)).size, 2, `two nonces on ${port}`)
      const key = `node-pages-${Date.now()}`
      const set = await send(db1.id, `SET ${key} one`)
      assert.equal(set.type, VALKEY.COMMAND.sendFulfilled)
      const inDb0 = await send(connectionId, `EXISTS ${key}`)
      assert.equal(String(inDb0.payload), "0")
      const inDb1 = await send(db1.id, `EXISTS ${key}`)
      assert.equal(String(inDb1.payload), "1")
      await send(db1.id, `DEL ${key}`)
    } finally {
      ws.send({ type: VALKEY.CONNECTION.closeConnection, payload: { connectionId: db1.id } })
      await ws.waitFor(VALKEY.CONNECTION.closeConnectionFulfilled, 10000)
    }
  })
})
