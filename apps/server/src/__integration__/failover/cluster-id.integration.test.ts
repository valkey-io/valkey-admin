import { after, describe, it } from "node:test"
import assert from "node:assert/strict"
import { VALKEY, buildConnectionId } from "valkey-common"
import { WsClient } from "../harness/wsClient"
import { WS_URL, defaultConnectionDetails } from "../harness/fixture"
import { onNode } from "../harness/nodeClient"

/**
 * Runs alone, after the main suite (`npm run test:integration:failover`),
 * because it fails over a primary of the shared cluster. It fails back
 * before it ends.
 *
 * The admin commands go to one node at a time, through its published port,
 * with a static-discovery client (`nodeClient`).
 */
const PUBLISHED = [7001, 7002, 7003, 7004, 7005, 7006]

const roleOf = (port: number) => onNode(port, async (c) => String((await c.customCommand(["ROLE"]) as unknown[])[0]))
const masterPortOf = (port: number) => onNode(port, async (c) => Number(/master_port:(\d+)/.exec(String(await c.info()))?.[1]))
const failover = (port: number) => onNode(port, (c) => c.customCommand(["CLUSTER", "FAILOVER"]))
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe("integration / cluster id after a failover", async () => {
  const ws = await WsClient.connect(WS_URL)
  const details = defaultConnectionDetails()
  const connectionId = buildConnectionId(details.host, details.port, 0)
  let failedOver: { replica: number; primary: number } | undefined

  after(async () => {
    if (failedOver) {
      await failover(failedOver.primary)
      for (let i = 0; i < 60 && (await roleOf(failedOver.primary)) !== "master"; i++) await sleep(500)
    }
    await ws.close()
  })

  it("keeps the collector name as the cluster id, and gives allowed again within 60 s", { timeout: 180_000 }, async () => {
    ws.send({ type: VALKEY.CONNECTION.connectPending, payload: { connectionId, connectionDetails: details } })
    const connected = await ws.waitFor(VALKEY.CONNECTION.clusterConnectFulfilled, 30000)
    const clusterId = connected.payload.connectionDetails.clusterId as string
    assert.equal(clusterId, "integration")

    const check = async () => {
      ws.send({ type: VALKEY.COLLECTOR_ACCESS.collectorAccessRequested, payload: { connectionId, clusterId, page: "activity" } })
      return (await ws.waitFor(VALKEY.COLLECTOR_ACCESS.collectorAccessFulfilled, 15000)).payload.features.commandLogs.state as string
    }
    for (let i = 0; i < 60 && (await check()) !== "allowed"; i++) await sleep(1000)
    assert.equal(await check(), "allowed")

    // A replica of a primary that is not the seed. `master_port` is the announced port, which is the published port here.
    let replica: number | undefined
    let primary: number | undefined
    for (const port of PUBLISHED.slice(1)) {
      if ((await roleOf(port)) !== "slave") continue
      const master = await masterPortOf(port)
      if (master !== 7001) { replica = port; primary = master; break }
    }
    assert.ok(replica && primary, "a replica of a primary other than the seed")
    await failover(replica)
    failedOver = { replica, primary }
    for (let i = 0; i < 60 && (await roleOf(replica)) !== "master"; i++) await sleep(500)
    assert.equal(await roleOf(replica), "master")

    const promotedAt = Date.now()
    let state = await check()
    while (state !== "allowed" && Date.now() - promotedAt < 60_000) {
      assert.ok(["allowed", "not-verified"].includes(state), `state after the failover: ${state}`)
      await sleep(1000)
      state = await check()
    }
    assert.equal(state, "allowed", "allowed again within 60 s")

    ws.send({ type: VALKEY.CLUSTER.setClusterData, payload: { connectionId, clusterId } })
    const data = await ws.waitFor(VALKEY.CLUSTER.setClusterData, 15000)
    assert.equal(data.payload.clusterId, "integration", "the cluster id does not change")
  })
})
