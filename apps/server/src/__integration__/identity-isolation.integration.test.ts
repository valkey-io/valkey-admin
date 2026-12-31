import { after, describe, it } from "node:test"
import assert from "node:assert/strict"
import { buildConnectionId, COMMANDLOG_TYPE, MONITOR_ACTION, toNodeId, VALKEY } from "valkey-common"
import { WsClient, type InboundMessage } from "./harness/wsClient"
import {
  defaultConnectionDetails,
  defaultStandaloneConnectionDetails,
  RESTRICTED_USER,
  restrictedClusterConnectionDetails,
  standaloneConnectionDetailsAs,
  WS_URL
} from "./harness/fixture"

/**
 * Per-identity isolation (Phase 1 of discussion #580).
 *
 * Each WsClient is one browser socket. `admin` connects as `appuser` (all
 * commands). `limited` connects as `restricted` (no ACL, no COMMANDLOG). The
 * two users must never share a Valkey client or a metrics collector, and a
 * socket may act only on connections it opened itself.
 *
 * A rejected action produces no reply at all: the guard returns without
 * sending. So the absence of a reply within a window is the assertion.
 */
describe("integration / identity isolation", async () => {
  const admin = await WsClient.connect(WS_URL)
  const limited = await WsClient.connect(WS_URL)
  const stranger = await WsClient.connect(WS_URL)

  const clusterAdmin = defaultConnectionDetails()
  const clusterId0 = buildConnectionId(clusterAdmin.host, clusterAdmin.port, 0)
  const standaloneAdmin = standaloneConnectionDetailsAs({ username: "appuser", password: "admin" })
  const standaloneLimited = standaloneConnectionDetailsAs(RESTRICTED_USER)
  const standaloneId = buildConnectionId(standaloneAdmin.host, standaloneAdmin.port, 0)

  let clusterId: string | undefined

  const run = async (ws: WsClient, connectionId: string, command: string): Promise<InboundMessage> => {
    ws.send({ type: VALKEY.COMMAND.sendRequested, payload: { connectionId, command } })
    const reply = await Promise.race([
      ws.waitFor(VALKEY.COMMAND.sendFulfilled, 10000),
      ws.waitFor(VALKEY.COMMAND.sendFailed, 10000),
    ])
    return reply
  }

  const silentFor = async (ws: WsClient, types: string[], windowMs = 3000) => {
    const results = await Promise.all(types.map((type, i) => ws.collectFor(type, i === 0 ? windowMs : 100)))
    return results.reduce((n, r) => n + r.length, 0)
  }

  after(async () => {
    await admin.close()
    await limited.close()
    await stranger.close()
  })

  it("connects two Valkey users to the same cluster node and the same standalone node", async () => {
    admin.send({ type: VALKEY.CONNECTION.connectPending, payload: { connectionId: clusterId0, connectionDetails: clusterAdmin } })
    const adminCluster = await admin.waitFor(VALKEY.CONNECTION.clusterConnectFulfilled, 30000)
    clusterId = adminCluster.payload?.connectionDetails?.clusterId
    assert.ok(clusterId)

    limited.send({
      type: VALKEY.CONNECTION.connectPending,
      payload: { connectionId: clusterId0, connectionDetails: restrictedClusterConnectionDetails() },
    })
    await limited.waitFor(VALKEY.CONNECTION.clusterConnectFulfilled, 30000)

    admin.send({ type: VALKEY.CONNECTION.connectPending, payload: { connectionId: standaloneId, connectionDetails: standaloneAdmin } })
    await admin.waitFor(VALKEY.CONNECTION.standaloneConnectFulfilled, 30000)
    limited.send({ type: VALKEY.CONNECTION.connectPending, payload: { connectionId: standaloneId, connectionDetails: standaloneLimited } })
    await limited.waitFor(VALKEY.CONNECTION.standaloneConnectFulfilled, 30000)
  })

  it("runs each user's commands as that user (the reported ACL LIST bug)", async () => {
    for (const connectionId of [clusterId0, standaloneId]) {
      const adminWho = await run(admin, connectionId, "ACL WHOAMI")
      assert.equal(adminWho.payload, "appuser", `admin on ${connectionId}`)
      const limitedWho = await run(limited, connectionId, "ACL WHOAMI")
      assert.equal(limitedWho.type, VALKEY.COMMAND.sendFailed, "restricted has no ACL permission")
      assert.match(JSON.stringify(limitedWho.payload), /NOPERM|no permissions/i)
      assert.doesNotMatch(JSON.stringify(limitedWho.payload), /appuser/)

      const adminList = await run(admin, connectionId, "ACL LIST")
      assert.equal(adminList.type, VALKEY.COMMAND.sendFulfilled, `admin ACL LIST on ${connectionId}`)
    }
  })

  it("users share the operator collector and each passes its own check", async () => {
    // Both users' standalone connections bind to the configured `standalone`
    // collector. No collector runs as a user.
    const states: Record<string, string> = {}
    for (const [ws, user] of [[admin, "appuser"], [limited, RESTRICTED_USER.username]] as const) {
      let reply: InboundMessage | undefined
      for (let attempt = 0; attempt < 30; attempt++) {
        ws.send({ type: VALKEY.COLLECTOR_ACCESS.collectorAccessRequested, payload: { connectionId: standaloneId, page: "activity" } })
        reply = await ws.waitFor(VALKEY.COLLECTOR_ACCESS.collectorAccessFulfilled, 15000)
        if (reply.payload.features.commandLogs.state !== "not-ready") break
        await new Promise((r) => setTimeout(r, 1000))
      }
      assert.equal(reply?.payload.user, user)
      states[user] = reply?.payload.features.commandLogs.state
    }
    assert.deepEqual(states, { appuser: "allowed", [RESTRICTED_USER.username]: "denied" })

    const list = await run(admin, standaloneId, "CLIENT LIST")
    const text = typeof list.payload === "string"
      ? list.payload
      : Object.entries(list.payload ?? {}).map(([k, v]) => `${k}:${String(v)}`).join("\n")
    const collectorUsers = new Set(text.split("\n").filter((line) => line.includes("name=valkey_admin_metrics"))
      .map((line) => / user=(\S+)/.exec(line)?.[1] ?? ""))
    assert.deepEqual([...collectorUsers], [], `no per-user collector: ${[...collectorUsers].join(",")}`)
  })

  it("rejects a wrong password for an existing owner and keeps that owner's socket working", async () => {
    stranger.send({
      type: VALKEY.CONNECTION.connectPending,
      payload: { connectionId: standaloneId, connectionDetails: { ...standaloneAdmin, password: "wrong" } },
    })
    const rejected = await stranger.waitFor(VALKEY.CONNECTION.connectRejected, 15000)
    assert.equal(rejected.payload?.connectionId, standaloneId)

    const stillWorks = await run(admin, standaloneId, "PING")
    assert.equal(stillWorks.payload, "PONG")
  })

  it("rejects actions on a connection the socket did not open", async () => {
    stranger.send({ type: VALKEY.COMMAND.sendRequested, payload: { connectionId: standaloneId, command: "PING" } })
    assert.equal(await silentFor(stranger, [VALKEY.COMMAND.sendFulfilled, VALKEY.COMMAND.sendFailed]), 0)
  })

  it("rejects a clusterId with no connectionId", async () => {
    assert.ok(clusterId)
    stranger.send({
      type: VALKEY.COMMANDLOGS.commandLogsRequested,
      payload: { clusterId, commandLogType: COMMANDLOG_TYPE.SLOW },
    })
    assert.equal(await silentFor(stranger, [VALKEY.COMMANDLOGS.commandLogsFulfilled, VALKEY.COMMANDLOGS.commandLogsError]), 0)
  })

  it("rejects a foreign clusterId paired with an owned connectionId", async () => {
    assert.ok(clusterId)
    const standaloneOnly = await WsClient.connect(WS_URL)
    try {
      const details = defaultStandaloneConnectionDetails(0)
      standaloneOnly.send({ type: VALKEY.CONNECTION.connectPending, payload: { connectionId: standaloneId, connectionDetails: details } })
      await standaloneOnly.waitFor(VALKEY.CONNECTION.standaloneConnectFulfilled, 30000)
      standaloneOnly.send({
        type: VALKEY.COMMANDLOGS.commandLogsRequested,
        payload: { connectionId: standaloneId, clusterId, commandLogType: COMMANDLOG_TYPE.SLOW },
      })
      assert.equal(
        await silentFor(standaloneOnly, [VALKEY.COMMANDLOGS.commandLogsFulfilled, VALKEY.COMMANDLOGS.commandLogsError]),
        0,
      )
    } finally {
      await standaloneOnly.close()
    }
  })

  it("answers the monitor banner path with the cluster connectionId, and rejects a db-less node id", async () => {
    assert.ok(clusterId)
    admin.send({
      type: VALKEY.MONITOR.monitorRequested,
      payload: { connectionId: clusterId0, clusterId, monitorAction: MONITOR_ACTION.STATUS },
    })
    // Only the monitoring test starts and stops MONITOR, so a STATUS here is the only source of a reply.
    const reply = await admin.waitFor(VALKEY.MONITOR.monitorFulfilled, 10000)
    assert.equal(reply.payload?.connectionId, clusterId0, "the monitor reply names the connectionId")
    assert.equal(reply.payload?.clusterId, clusterId)
    assert.equal(reply.payload?.nodeId, undefined, "one reply for the collector, not one for each node")

    admin.send({
      type: VALKEY.MONITOR.monitorRequested,
      payload: { connectionId: toNodeId(clusterId0), clusterId, monitorAction: MONITOR_ACTION.STATUS },
    })
    const rejected = await admin.waitFor(VALKEY.ERROR.actionRejected, 5000)
    assert.equal(rejected.payload?.actionType, VALKEY.MONITOR.monitorRequested)
  })

  it("accepts an empty-string clusterId on a standalone connection", async () => {
    admin.send({
      type: VALKEY.COMMANDLOGS.commandLogsRequested,
      payload: { connectionId: standaloneId, clusterId: "", commandLogType: COMMANDLOG_TYPE.SLOW },
    })
    const fulfilled = await admin.collectFor(VALKEY.COMMANDLOGS.commandLogsFulfilled, 15000)
    const errored = await admin.collectFor(VALKEY.COMMANDLOGS.commandLogsError, 100)
    assert.ok(fulfilled.length + errored.length >= 1)
  })

  // `INFO server` arrives as one object on a standalone client and as a
  // per-node `[{ key, value }]` array on a cluster client.
  const tcpPorts = (payload: unknown): string[] =>
    Array.isArray(payload)
      ? payload.map((n: { value?: { tcp_port?: string } }) => String(n.value?.tcp_port))
      : [String((payload as { tcp_port?: string } | undefined)?.tcp_port)]

  // Cross-identity hijack. The victim (`admin`) is connected to the standalone node as
  // appuser. A second socket authenticates as appuser against another node
  // (the cluster seed) and names the victim's connectionId. Before the fix the
  // server handed over, or with isRetry replaced, the victim's client.
  it("does not hand a client to a socket that pairs the victim's connectionId with another host", async () => {
    const attacker = await WsClient.connect(WS_URL)
    try {
      for (const isRetry of [false, true]) {
        attacker.send({
          type: VALKEY.CONNECTION.connectPending,
          payload: {
            connectionId: standaloneId,
            connectionDetails: { ...clusterAdmin, endpointType: "node" },
            ...(isRetry && { isRetry }),
          },
        })
        const rejected = await attacker.waitFor(VALKEY.CONNECTION.connectRejected, 15000)
        assert.equal(rejected.payload?.connectionId, standaloneId, `isRetry=${isRetry}`)
        assert.match(rejected.payload?.errorMessage ?? "", /does not match/)

        // The attacker gets nothing on that id, and the victim's client still answers from its own node.
        attacker.send({ type: VALKEY.COMMAND.sendRequested, payload: { connectionId: standaloneId, command: "PING" } })
        assert.equal(await silentFor(attacker, [VALKEY.COMMAND.sendFulfilled, VALKEY.COMMAND.sendFailed]), 0)
        const info = await run(admin, standaloneId, "INFO server")
        assert.equal(tcpPorts(info.payload).join(","), "6379", `victim still on 6379 after isRetry=${isRetry}`)
      }

      // A well-formed connect to the other node works and runs on that node.
      attacker.send({
        type: VALKEY.CONNECTION.connectPending,
        payload: { connectionId: clusterId0, connectionDetails: clusterAdmin },
      })
      await attacker.waitFor(VALKEY.CONNECTION.clusterConnectFulfilled, 30000)
      const info = await run(attacker, clusterId0, "INFO server")
      assert.ok(tcpPorts(info.payload).includes("7001"), `cluster client answers from the cluster, got ${tcpPorts(info.payload)}`)
    } finally {
      await attacker.close()
    }
  })

  // A second seed of one cluster is a separate cluster connection: it gets the
  // same cluster id from the collector, and its own client with its own nonce.
  it("gives a second real seed the same cluster id and its own client", async () => {
    const ws = await WsClient.connect(WS_URL)
    const first = defaultConnectionDetails()
    const second = { ...first, host: "valkey-7002", port: "7002" }
    const firstId = buildConnectionId(first.host, first.port, 0)
    const secondId = buildConnectionId(second.host, second.port, 0)
    try {
      ws.send({ type: VALKEY.CONNECTION.connectPending, payload: { connectionId: firstId, connectionDetails: first } })
      const a = await ws.waitFor(VALKEY.CONNECTION.clusterConnectFulfilled, 30000)
      ws.send({ type: VALKEY.CONNECTION.connectPending, payload: { connectionId: secondId, connectionDetails: second } })
      const b = await ws.waitFor(VALKEY.CONNECTION.clusterConnectFulfilled, 30000)
      assert.equal(a.payload?.connectionDetails?.clusterId, "integration")
      assert.equal(b.payload?.connectionDetails?.clusterId, "integration")

      const name = async (connectionId: string) => {
        const reply = await run(ws, connectionId, "CLIENT GETNAME")
        return String(reply.payload)
      }
      const [nameA, nameB] = [await name(firstId), await name(secondId)]
      assert.match(nameA, /^valkey_admin_[0-9a-f]{24}$/)
      assert.match(nameB, /^valkey_admin_[0-9a-f]{24}$/)
      assert.notEqual(nameA, nameB)
    } finally {
      for (const id of [firstId, secondId]) ws.send({ type: VALKEY.CONNECTION.closeConnection, payload: { connectionId: id } })
      await ws.close()
    }
  })

  it("asks for the password when a password connection resumes without one", async () => {
    stranger.send({
      type: VALKEY.CONNECTION.connectPending,
      payload: {
        connectionId: standaloneId,
        connectionDetails: { ...standaloneAdmin, password: undefined },
        isResume: true,
      },
    })
    const rejected = await stranger.waitFor(VALKEY.CONNECTION.connectRejected, 10000)
    assert.equal(rejected.payload?.requiresAuth, true)
  })
})
