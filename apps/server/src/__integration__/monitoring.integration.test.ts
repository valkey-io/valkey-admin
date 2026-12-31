import { after, describe, it } from "node:test"
import assert from "node:assert/strict"
import { VALKEY, MONITOR_ACTION, buildConnectionId } from "valkey-common"
import { WsClient } from "./harness/wsClient"
import { defaultConnectionDetails, RESTRICTED_USER, WS_URL } from "./harness/fixture"

/**
 * MONITOR runs once for each configured collector, on all its primaries. A
 * start and a stop each give one reply for the collector.
 *
 * Only this file starts and stops MONITOR. The run is shared, so a start or a
 * stop in another file at the same time would push replies to these sockets.
 */
describe("integration / monitoring (shared run)", async () => {
  const ws = await WsClient.connect(WS_URL)
  const connectionDetails = defaultConnectionDetails()
  const connectionId = buildConnectionId(connectionDetails.host, connectionDetails.port, 0)
  let clusterId: string | undefined

  after(async () => {
    ws.send({
      type: VALKEY.MONITOR.monitorRequested,
      payload: { connectionId, clusterId, monitorAction: MONITOR_ACTION.STOP },
    })
    await ws.close()
  })

  it("starts and stops the shared MONITOR run of the cluster's collector", { timeout: 60_000 }, async () => {
    ws.send({ type: VALKEY.CONNECTION.connectPending, payload: { connectionId, connectionDetails } })
    const connectMsg = await ws.waitFor(VALKEY.CONNECTION.clusterConnectFulfilled, 30000)
    clusterId = connectMsg.payload?.connectionDetails?.clusterId as string
    assert.equal(clusterId, "integration")

    ws.send({
      type: VALKEY.MONITOR.monitorRequested,
      payload: { connectionId, clusterId, monitorAction: MONITOR_ACTION.START },
    })
    const started = await ws.collectFor(VALKEY.MONITOR.monitorFulfilled, 15000)
    assert.equal(started.length, 1, "one reply for the collector")
    const run = started[0].payload
    assert.equal(run.clusterId, "integration")
    assert.equal(run.parsedResponse.monitorRunning, true)
    assert.equal(run.parsedResponse.startedBy, "appuser")
    assert.ok(Array.isArray(run.parsedResponse.nodes))

    // After the first run ends (monitoringDuration of the default settings, 10 s), each primary has a run.
    await new Promise((r) => setTimeout(r, 12_000))
    ws.send({ type: VALKEY.MONITOR.monitorRequested, payload: { connectionId, clusterId, monitorAction: MONITOR_ACTION.STATUS } })
    const status = await ws.waitFor(VALKEY.MONITOR.monitorFulfilled, 10000)
    assert.equal(status.payload.parsedResponse.nodes.length, 3, "one MONITOR run for each primary")
    assert.ok(status.payload.parsedResponse.nodes.every((n: { error: string | null }) => n.error === null))

    ws.send({
      type: VALKEY.MONITOR.monitorRequested,
      payload: { connectionId, clusterId, monitorAction: MONITOR_ACTION.STOP },
    })
    const stopped = await ws.collectFor(VALKEY.MONITOR.monitorFulfilled, 5000)
    assert.equal(stopped.length, 1)
    assert.equal(stopped[0].payload.parsedResponse.monitorRunning, false)
    assert.equal(stopped[0].payload.parsedResponse.stoppedBy, "appuser")
  })

  it("shares one MONITOR run between users, and the second sees who started it", async () => {
    const second = await WsClient.connect(WS_URL)
    try {
      const details = { ...connectionDetails, ...RESTRICTED_USER }
      second.send({ type: VALKEY.CONNECTION.connectPending, payload: { connectionId, connectionDetails: details } })
      await second.waitFor(VALKEY.CONNECTION.clusterConnectFulfilled, 30000)
      // The second socket opens its Activity page, so it gets the pushes.
      second.send({ type: VALKEY.COLLECTOR_ACCESS.collectorAccessRequested, payload: { connectionId, clusterId, page: "activity" } })
      const access = await second.waitFor(VALKEY.COLLECTOR_ACCESS.collectorAccessFulfilled, 15000)
      assert.equal(access.payload.features.monitor.state, "allowed")

      ws.send({ type: VALKEY.MONITOR.monitorRequested, payload: { connectionId, clusterId, monitorAction: MONITOR_ACTION.START } })
      const started = await ws.waitFor(VALKEY.MONITOR.monitorFulfilled, 15000)
      assert.equal(started.payload.clusterId, "integration")
      assert.equal(started.payload.nodeId, undefined, "one reply for the collector")
      assert.equal(started.payload.parsedResponse.startedBy, "appuser")

      const pushed = await second.waitFor(VALKEY.MONITOR.monitorFulfilled, 15000)
      assert.equal(pushed.payload.connectionId, connectionId, "the push names the receiver's own connection")
      assert.equal(pushed.payload.parsedResponse.startedBy, "appuser")

      second.send({ type: VALKEY.MONITOR.monitorRequested, payload: { connectionId, clusterId, monitorAction: MONITOR_ACTION.STOP } })
      const stopped = await second.waitFor(VALKEY.MONITOR.monitorFulfilled, 15000)
      assert.equal(stopped.payload.parsedResponse.monitorRunning, false)
      assert.equal(stopped.payload.parsedResponse.stoppedBy, RESTRICTED_USER.username)
      const told = await ws.waitFor(VALKEY.MONITOR.monitorFulfilled, 15000)
      assert.equal(told.payload.parsedResponse.stoppedBy, RESTRICTED_USER.username, "the first user sees who stopped it")
    } finally {
      await second.close()
    }
  })
})
