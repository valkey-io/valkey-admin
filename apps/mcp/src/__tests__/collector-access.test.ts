import { after, before, beforeEach, describe, it } from "node:test"
import assert from "node:assert"
import { VALKEY } from "valkey-common"
import { type WebSocket, WebSocketServer } from "ws"
import { accessErrorText, createAdminClient, type AdminClient } from "../admin-client"
import { registerBigKeys } from "../tools/big-keys"
import { registerCommandLogs } from "../tools/command-logs"
import { registerHotKeys } from "../tools/hot-keys"
import { registerServerInfo } from "../tools/server-info"
import type { McpServer } from "@modelcontextprotocol/server"

/**
 * The collector tools against a fake Valkey Admin server: each tool asks for
 * the access check of its page first, and sends the data request only when
 * its feature is `allowed`.
 */
const valkey = { host: "valkey-7001", port: 7001, username: "mcp_readonly", password: "secret", useTLS: false }
const CONNECTION_ID = "valkey-7001-7001-db0"
const CLUSTER_ID = "prod"
const ACCESS = VALKEY.COLLECTOR_ACCESS

type Frame = { type: string; payload?: Record<string, unknown> }
type Access = { state: string; reason?: string; node?: string }
type Handler = (input: Record<string, unknown>) => Promise<{ structuredContent: Record<string, unknown> }>

/** A fake McpServer that keeps the handler of each tool. */
const toolsOf = (admin: AdminClient) => {
  const handlers: Record<string, Handler> = {}
  const server = { registerTool: (name: string, _config: unknown, handler: Handler) => { handlers[name] = handler } }
  for (const register of [registerServerInfo, registerBigKeys, registerHotKeys, registerCommandLogs]) {
    register(server as unknown as McpServer, admin)
  }
  return handlers
}

const DATA_REPLIES: Record<string, (payload: Record<string, unknown>) => Frame> = {
  [VALKEY.STATS.setData]: (p) => ({ type: VALKEY.STATS.setData, payload: { ...p, info: { role: "master" }, memory: {} } }),
  [VALKEY.BIGKEYS.bigKeysRequested]: (p) => ({
    type: VALKEY.BIGKEYS.bigKeysFulfilled,
    payload: { ...p, parsedResponse: { nodeId: CLUSTER_ID, keys: [], scanned: 0, totalKeys: 0, scannedAt: 1 } },
  }),
  [VALKEY.HOTKEYS.hotKeysRequested]: (p) => ({
    type: VALKEY.HOTKEYS.hotKeysFulfilled,
    payload: { ...p, parsedResponse: { hotKeys: [], lastCollectedAt: 1, source: "hotSlots" } },
  }),
  [VALKEY.COMMANDLOGS.commandLogsRequested]: (p) => ({
    type: VALKEY.COMMANDLOGS.commandLogsFulfilled,
    payload: { ...p, parsedResponse: { rows: [] } },
  }),
}

const TOOLS = [
  { tool: "get_server_info", input: {}, page: "nodeDashboard", feature: "nodeDashboard", data: VALKEY.STATS.setData },
  { tool: "get_big_keys", input: { topN: 20 }, page: "activity", feature: "bigKeys", data: VALKEY.BIGKEYS.bigKeysRequested },
  { tool: "get_hot_keys", input: { count: 20 }, page: "activity", feature: "hotKeysSlots", data: VALKEY.HOTKEYS.hotKeysRequested },
  {
    tool: "get_command_logs", input: { type: "slow", count: 20 }, page: "activity", feature: "commandLogs",
    data: VALKEY.COMMANDLOGS.commandLogsRequested,
  },
]

describe("collector tools and the access check", () => {
  let wss: WebSocketServer
  let admin: AdminClient
  let tools: Record<string, Handler>
  let received: Frame[]
  // The state of each feature for each access request, in order. The last one repeats.
  let states: Access[]

  before(async () => {
    wss = new WebSocketServer({ port: 0, host: "127.0.0.1" })
    await new Promise((resolve) => wss.once("listening", resolve))
    const url = `ws://127.0.0.1:${(wss.address() as { port: number }).port}`
    wss.on("connection", (ws: WebSocket) => {
      const reply = (frame: Frame) => ws.send(JSON.stringify(frame))
      ws.on("message", (raw) => {
        const action = JSON.parse(raw.toString()) as Frame
        received.push(action)
        if (action.type === VALKEY.CONNECTION.connectPending) {
          // The seed is a replica here, so the server's rule names the first primary.
          reply({
            type: VALKEY.CLUSTER.addCluster,
            payload: { clusterId: CLUSTER_ID, clusterNodes: { "10-0-0-2-7002": { replicas: [] }, "10-0-0-3-7003": { replicas: [] } } },
          })
          reply({
            type: VALKEY.CONNECTION.clusterConnectFulfilled,
            payload: {
              connectionId: CONNECTION_ID,
              connectionDetails: { clusterId: CLUSTER_ID, keyEvictionPolicy: "allkeys-lfu" },
            },
          })
          return
        }
        if (action.type === ACCESS.collectorAccessRequested) {
          const access = states.length > 1 ? states.shift()! : states[0]
          const page = action.payload?.page as string
          const features = Object.fromEntries(TOOLS.filter((t) => t.page === page).map((t) => [t.feature, access]))
          reply({
            type: ACCESS.collectorAccessFulfilled,
            payload: { connectionId: CONNECTION_ID, clusterId: CLUSTER_ID, page, user: "mcp_readonly", recheckMs: 30000, features },
          })
          return
        }
        const data = DATA_REPLIES[action.type]
        if (data) reply(data({ connectionId: CONNECTION_ID, clusterId: CLUSTER_ID }))
      })
    })
    admin = createAdminClient(valkey, { url, origin: "valkey-admin-mcp://localhost" })
    tools = toolsOf(admin)
  })

  beforeEach(() => {
    received = []
    states = [{ state: "allowed" }]
  })

  after(() => {
    wss.clients.forEach((client) => client.terminate())
    wss.close()
  })

  it("puts collectorAccessRequested on the read-only allowlist", async () => {
    const reply = await admin.request(ACCESS.collectorAccessRequested, () => ({ connectionId: CONNECTION_ID, page: "activity" }), [
      ACCESS.collectorAccessFulfilled,
    ])
    assert.strictEqual(reply.type, ACCESS.collectorAccessFulfilled)
  })

  for (const { tool, input, page, feature, data } of TOOLS) {
    it(`${tool} asks for the access of ${feature} before the data request`, async () => {
      await tools[tool](input)
      const types = received.map((f) => f.type)
      assert.deepStrictEqual(types, [VALKEY.CONNECTION.connectPending, ACCESS.collectorAccessRequested, data])
      assert.strictEqual(received[1].payload?.page, page)
      assert.strictEqual(received[1].payload?.connectionId, CONNECTION_ID)
      assert.strictEqual(received[1].payload?.clusterId, CLUSTER_ID)
    })

    it(`${tool} does not send the data request when ${feature} is denied`, async () => {
      states = [{ state: "denied", reason: "no permissions to run the 'x' command", node: "10.0.0.2:7002" }]
      await assert.rejects(
        tools[tool](input),
        (err: Error) => {
          assert.match(err.message, /Valkey user mcp_readonly does not have the privileges/)
          assert.match(err.message, /no permissions to run the 'x' command/)
          assert.match(err.message, /10\.0\.0\.2:7002/)
          return true
        },
      )
      assert.ok(!received.some((f) => f.type === data), `${data} was sent`)
    })
  }

  it("get_server_info names the seed node, or the first primary, in the access check and the data request", async () => {
    await tools.get_server_info({})
    assert.strictEqual(received[1].payload?.nodeId, "10-0-0-2-7002")
    assert.strictEqual(received[2].payload?.nodeId, "10-0-0-2-7002")
  })

  it("get_big_keys sends no scan limit, and get_hot_keys sends no connect flags", async () => {
    await tools.get_big_keys({ topN: 20 })
    const big = received.find((f) => f.type === VALKEY.BIGKEYS.bigKeysRequested)!
    assert.deepStrictEqual(Object.keys(big.payload ?? {}).sort(), ["clusterId", "connectionId", "topN"])
    await tools.get_hot_keys({ count: 20 })
    const hot = received.find((f) => f.type === VALKEY.HOTKEYS.hotKeysRequested)!
    assert.deepStrictEqual(Object.keys(hot.payload ?? {}).sort(), ["clusterId", "connectionId", "count"])
  })

  it("get_hot_keys names the hot slot settings when the server picks MONITOR", async () => {
    const saved = DATA_REPLIES[VALKEY.HOTKEYS.hotKeysRequested]
    DATA_REPLIES[VALKEY.HOTKEYS.hotKeysRequested] = (p) => ({
      type: VALKEY.HOTKEYS.hotKeysFulfilled,
      payload: { ...p, parsedResponse: { hotKeys: [], lastCollectedAt: null, source: "monitor" } },
    })
    try {
      await assert.rejects(tools.get_hot_keys({ count: 20 }), /cluster-slot-stats-enabled yes and an LFU maxmemory-policy/)
    } finally {
      DATA_REPLIES[VALKEY.HOTKEYS.hotKeysRequested] = saved
    }
  })

  it("get_hot_keys gives the normal message for MONITOR keys with no size and no TTL", async () => {
    // A database that the collector does not scan: the keys come with no size and no TTL.
    const saved = DATA_REPLIES[VALKEY.HOTKEYS.hotKeysRequested]
    DATA_REPLIES[VALKEY.HOTKEYS.hotKeysRequested] = (p) => ({
      type: VALKEY.HOTKEYS.hotKeysFulfilled,
      payload: {
        ...p,
        parsedResponse: {
          hotKeys: [["a", 7, null, null, "valkey-7001-7001"]], lastCollectedAt: 1, source: "monitor",
          sizeUnavailable: "The collector does not scan database 3.",
        },
      },
    })
    try {
      await assert.rejects(tools.get_hot_keys({ count: 20 }), (err: Error) => {
        assert.match(err.message, /cluster-slot-stats-enabled yes and an LFU maxmemory-policy/)
        assert.doesNotMatch(err.message, /expected number|received null|invalid_type/i)
        return true
      })
    } finally {
      DATA_REPLIES[VALKEY.HOTKEYS.hotKeysRequested] = saved
    }
  })

  it("get_hot_keys returns a key with no size and no TTL as null", async () => {
    const saved = DATA_REPLIES[VALKEY.HOTKEYS.hotKeysRequested]
    DATA_REPLIES[VALKEY.HOTKEYS.hotKeysRequested] = (p) => ({
      type: VALKEY.HOTKEYS.hotKeysFulfilled,
      payload: { ...p, parsedResponse: { hotKeys: [["a", 7, null, null, "valkey-7001-7001", 42]], lastCollectedAt: 1, source: "hotSlots" } },
    })
    try {
      const { structuredContent } = await tools.get_hot_keys({ count: 20 })
      assert.deepStrictEqual(structuredContent.hotKeys, [
        { key: "a", accessFrequency: 7, sizeBytes: null, ttl: null, nodeId: "valkey-7001-7001", slotId: 42 },
      ])
    } finally {
      DATA_REPLIES[VALKEY.HOTKEYS.hotKeysRequested] = saved
    }
  })

  it("the activity tools name no node", async () => {
    await tools.get_command_logs({ type: "slow", count: 20 })
    assert.strictEqual(received[1].payload?.nodeId, undefined)
  })

  for (const [state, text] of [
    ["not-configured", /not configured/],
    ["not-collected", /does not scan the database of this connection\. An operator can add the database to settings\.databases/],
    ["not-bound", /No metrics collector of Valkey Admin covers this target/],
    ["check-unavailable", /cannot check the privileges/],
    ["not-verified", /could not check the privileges of the Valkey user mcp_readonly on 10\.0\.0\.2:7002/],
  ] as const) {
    it(`turns ${state} into the tool error text`, async () => {
      states = [{ state, node: "10.0.0.2:7002" }]
      await assert.rejects(tools.get_command_logs({ type: "slow", count: 20 }), text)
      assert.ok(!received.some((f) => f.type === VALKEY.COMMANDLOGS.commandLogsRequested))
    })
  }

  it("treats a reply with no state for the feature as not-verified", async () => {
    states = [{ state: "allowed" }]
    await assert.rejects(
      // A feature that the reply does not name. The type rejects it, so cast it for the runtime check.
      admin.requestWithAccess({ page: "activity", feature: "monitorX" as never }, VALKEY.COMMANDLOGS.commandLogsRequested, () => ({}), []),
      /could not check the privileges/,
    )
  })

  it("retries while the collector is not-ready, then reads the data", async () => {
    states = [{ state: "not-ready" }, { state: "allowed" }]
    await tools.get_command_logs({ type: "slow", count: 20 })
    const types = received.map((f) => f.type)
    assert.strictEqual(types.filter((t) => t === ACCESS.collectorAccessRequested).length, 2)
    assert.strictEqual(types.at(-1), VALKEY.COMMANDLOGS.commandLogsRequested)
  })
})

describe("accessErrorText", () => {
  it("ends a denial with one period when the reason has its own", () => {
    const reason = "The user needs read access to all keys (~* or %R~*) for this data."
    assert.strictEqual(
      accessErrorText({ state: "denied", reason, node: "10.0.0.2:7002" }, "bob"),
      "The Valkey user bob does not have the privileges for this data. "
        + "The user needs read access to all keys (~* or %R~*) for this data (node 10.0.0.2:7002).",
    )
  })
})
