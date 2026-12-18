import { after, before, describe, it } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { COMMANDLOG_TYPE, VALKEY, buildConnectionId } from "valkey-common"
import { WsClient, type InboundMessage } from "./harness/wsClient"
import {
  KEYSCOPED_USER,
  RESTRICTED_USER,
  WS_URL,
  defaultConnectionDetails,
  standaloneConnectionDetailsAs
} from "./harness/fixture"

/**
 * The configured collectors on the compose stack (`docker/collectors.test.yml`):
 * `integration` for the cluster, and `standalone` for the standalone node.
 * Every user shares the operator's collector, and each one passes its own
 * access check.
 */
const ACCESS = VALKEY.COLLECTOR_ACCESS

const clusterAs = (user: { username: string; password: string }) => ({ ...defaultConnectionDetails(), ...user })

type Connected = { ws: WsClient; connectionId: string; clusterId?: string }

const connectCluster = async (user: { username: string; password: string }, db = 0): Promise<Connected> => {
  const ws = await WsClient.connect(WS_URL)
  const details = { ...clusterAs(user), db }
  const connectionId = buildConnectionId(details.host, details.port, db)
  ws.send({ type: VALKEY.CONNECTION.connectPending, payload: { connectionId, connectionDetails: details } })
  const reply = await ws.waitFor(VALKEY.CONNECTION.clusterConnectFulfilled, 30000)
  return { ws, connectionId, clusterId: reply.payload.connectionDetails.clusterId as string }
}

const connectStandalone = async (details: Record<string, unknown>): Promise<Connected> => {
  const ws = await WsClient.connect(WS_URL)
  const connectionId = buildConnectionId(String(details.host), String(details.port), Number(details.db ?? 0))
  ws.send({ type: VALKEY.CONNECTION.connectPending, payload: { connectionId, connectionDetails: details } })
  await ws.waitFor(VALKEY.CONNECTION.standaloneConnectFulfilled, 30000)
  return { ws, connectionId }
}

/** The collectorAccessFulfilled reply of one page, after `not-ready` while the collector starts. */
const access = async ({ ws, connectionId, clusterId }: Connected, page: string, nodeId?: string): Promise<InboundMessage> => {
  const deadline = Date.now() + 60_000
  let last: InboundMessage | undefined
  while (Date.now() < deadline) {
    ws.send({ type: ACCESS.collectorAccessRequested, payload: { connectionId, clusterId, page, ...(nodeId && { nodeId }) } })
    // The reply of this page and node. A reply of another page (a recheck) is not this one.
    do last = await ws.waitFor(ACCESS.collectorAccessFulfilled, 15000)
    while (last.payload.page !== page || (last.payload.nodeId ?? undefined) !== nodeId)
    const states = Object.values(last.payload.features as Record<string, { state: string }>).map((f) => f.state)
    if (!states.includes("not-ready")) return last
    await new Promise((r) => setTimeout(r, 1000))
  }
  assert.fail(`the access check of ${page} stayed not-ready: ${JSON.stringify(last?.payload)}`)
}

const stateOf = (reply: InboundMessage, feature: string) => reply.payload.features[feature]?.state

/** Every frame the sockets received, and the server log, must not contain a nonce. */
const NONCE_PATTERN = /valkey_admin_[0-9a-f]{24}/

const COMPOSE_FILE = "../../docker/docker-compose.test.yml"

/**
 * The log of the app container, from `docker compose` (CI) or `podman compose`
 * (local). Throws when neither works, so a missing log does not pass the
 * check. Set `INTEGRATION_SKIP_SERVER_LOG=1` to skip the log check.
 */
const serverLog = (): string | undefined => {
  if (process.env.INTEGRATION_SKIP_SERVER_LOG === "1") return undefined
  const errors: string[] = []
  for (const tool of ["docker", "podman"]) {
    try {
      return execFileSync(tool, ["compose", "-f", COMPOSE_FILE, "logs", "--no-color", "valkey-admin"], {
        encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"],
      })
    } catch (err) {
      errors.push(`${tool}: ${(err as Error).message.split("\n")[0]}`)
    }
  }
  throw new Error(`Could not read the server log (${errors.join("; ")}). Set INTEGRATION_SKIP_SERVER_LOG=1 to skip this check.`)
}

/** The text of a Send Command reply. The server turns `key:value` text into an object, so rebuild the lines. */
const replyText = (payload: unknown) => (typeof payload === "string"
  ? payload
  : Object.entries(payload ?? {}).map(([k, v]) => `${k}:${String(v)}`).join("\n"))

describe("integration / collector access", async () => {
  const opened: Connected[] = []
  const frames: string[] = []
  const track = (c: Connected) => {
    opened.push(c)
    c.ws.onAnyMessage((raw) => frames.push(raw))
    return c
  }
  let admin: Connected

  before(async () => {
    admin = track(await connectCluster(defaultConnectionDetails()))
  })

  after(async () => {
    await Promise.all(opened.map((c) => c.ws.close()))
  })

  it("names the cluster after its collector", () => {
    assert.equal(admin.clusterId, "integration")
  })

  it("gives appuser every feature on every page", async () => {
    const activity = await access(admin, "activity")
    for (const feature of ["commandLogs", "bigKeys", "hotKeysSlots", "hotKeysMonitor", "monitor"]) {
      assert.equal(stateOf(activity, feature), "allowed", feature)
    }
    assert.equal(activity.payload.user, "appuser")
    assert.equal(typeof activity.payload.recheckMs, "number")
    const dashboard = await access(admin, "nodeDashboard", "valkey-7001-7001")
    assert.equal(stateOf(dashboard, "nodeDashboard"), "allowed")
    assert.equal(stateOf(dashboard, "dashboard"), "allowed")

    admin.ws.send({
      type: VALKEY.COMMANDLOGS.commandLogsRequested,
      payload: { connectionId: admin.connectionId, clusterId: admin.clusterId, commandLogType: COMMANDLOG_TYPE.SLOW },
    })
    const logs = await admin.ws.waitFor(VALKEY.COMMANDLOGS.commandLogsFulfilled, 20000)
    assert.equal(logs.payload.clusterId, "integration")
    assert.deepEqual(logs.payload.nodeErrors ?? [], [])

    admin.ws.send({ type: VALKEY.STATS.setData, payload: { connectionId: admin.connectionId, clusterId: admin.clusterId,
      nodeId: "valkey-7002-7002" } })
    const data = await admin.ws.waitFor(VALKEY.STATS.setData, 20000)
    assert.equal(data.payload.nodeId, "valkey-7002-7002")
    assert.equal(data.payload.info?.tcp_port, "7002")
  })

  it("denies command logs to restricted, with the command and the node, and allows its dashboard", async () => {
    const restricted = track(await connectCluster(RESTRICTED_USER))
    assert.equal(restricted.clusterId, "integration")
    const activity = await access(restricted, "activity")
    assert.equal(stateOf(activity, "commandLogs"), "denied")
    assert.match(activity.payload.features.commandLogs.reason, /commandlog\|get/)
    assert.match(activity.payload.features.commandLogs.node, /^valkey-700[1-6]:700[1-6]$/)
    assert.equal(stateOf(await access(restricted, "nodeDashboard", "valkey-7001-7001"), "dashboard"), "allowed")

    restricted.ws.send({
      type: VALKEY.COMMANDLOGS.commandLogsRequested,
      payload: { connectionId: restricted.connectionId, clusterId: restricted.clusterId, commandLogType: COMMANDLOG_TYPE.SLOW },
    })
    const reply = await restricted.ws.waitFor(VALKEY.COMMANDLOGS.commandLogsError, 20000)
    assert.equal(reply.payload.errorKind, "collector-access")
    assert.equal(reply.payload.accessState, "denied")
    assert.equal(reply.payload.parsedResponse, undefined, "no collector data")
  })

  it("denies big keys to a user with a key pattern, with the key gate reason", async () => {
    const scoped = track(await connectCluster(KEYSCOPED_USER))
    const activity = await access(scoped, "activity")
    assert.equal(stateOf(activity, "bigKeys"), "denied")
    assert.match(activity.payload.features.bigKeys.reason, /all keys|no permissions to access/)
    assert.equal(stateOf(activity, "commandLogs"), "allowed")
  })

  it("binds a standalone connection by run_id, through the configured name and through the container IP", async () => {
    const byName = track(await connectStandalone(standaloneConnectionDetailsAs({ username: "appuser", password: "admin" })))
    assert.equal(stateOf(await access(byName, "nodeDashboard"), "nodeDashboard"), "allowed")

    // The container IP of the standalone node: the local address of the server's own connection.
    byName.ws.send({ type: VALKEY.COMMAND.sendRequested, payload: { connectionId: byName.connectionId, command: "CLIENT INFO" } })
    const info = await byName.ws.waitFor(VALKEY.COMMAND.sendFulfilled, 10000)
    const laddr = / laddr=(\d+\.\d+\.\d+\.\d+):6379/.exec(replyText(info.payload))?.[1]
    assert.ok(laddr, `the IP of valkey-standalone from CLIENT INFO: ${replyText(info.payload).slice(0, 120)}`)

    const byIp = track(await connectStandalone({ ...standaloneConnectionDetailsAs({ username: "appuser", password: "admin" }), host: laddr }))
    const reply = await access(byIp, "nodeDashboard")
    assert.equal(stateOf(reply, "nodeDashboard"), "allowed", "the IP spelling finds the same collector")
    byIp.ws.send({ type: VALKEY.STATS.setData, payload: { connectionId: byIp.connectionId } })
    const data = await byIp.ws.waitFor(VALKEY.STATS.setData, 20000)
    assert.equal(data.payload.connectionId, byIp.connectionId)
    assert.equal(data.payload.info?.tcp_port, "6379")
  })

  it("sends no nonce to a browser and writes none to the server log", () => {
    // The user's own CLIENT INFO reply comes from Valkey and names the user's own connection, which is allowed.
    const leaked = frames.filter((f) => NONCE_PATTERN.test(f) && !(f.includes(VALKEY.COMMAND.sendFulfilled) && f.includes("CLIENT INFO")))
    assert.deepEqual(leaked, [], "no frame carries a nonce")
    const log = serverLog()
    if (log !== undefined) assert.ok(!NONCE_PATTERN.test(log), "the server log has no nonce")
  })
})
