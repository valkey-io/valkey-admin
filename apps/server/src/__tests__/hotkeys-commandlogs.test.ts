/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, mock, beforeEach, afterEach } from "node:test"
import assert from "node:assert"
import { VALKEY, COMMANDLOG_TYPE } from "valkey-common"
import { hotKeysRequested } from "../actions/hotkeys"
import { commandLogsRequested } from "../actions/commandLogs"
import { ClusterNodeMap } from "../metrics-orchestrator"

function createMockResponse(body: any, ok = true, status = 200) {
  return {
    ok,
    status,
    json: async () => body,
  }
}

describe("hotKeysRequested reply shape", () => {
  let mockWs: any
  let messages: string[]
  let metricsServerMap: Map<string, any>
  let connectedNodesByCluster: Map<string, string[]>
  let clusterNodesRegistry: Map<string, ClusterNodeMap>
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    messages = []
    mockWs = { send: mock.fn((msg: string) => messages.push(msg)) }
    metricsServerMap = new Map()
    connectedNodesByCluster = new Map()
    clusterNodesRegistry = new Map()
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  function mockFetch(body: any, ok = true, status = 200) {
    const fetchCalls: string[] = []
    globalThis.fetch = (async (url: any) => {
      fetchCalls.push(String(url))
      return createMockResponse(body, ok, status)
    }) as any
    return fetchCalls
  }

  const deps = () => ({
    ws: mockWs, metricsServerMap, connectedNodesByCluster, clients: new Map(), connectionId: "", clusterNodesRegistry,
  } as any)

  it("standalone hotKeysFulfilled carries a db-less { nodeId } (db suffix stripped)", async () => {
    metricsServerMap.set("host-6379", { metricsURI: "http://localhost:9999" })
    mockFetch({ nodeId: "host-6379", hotKeys: [], checkAt: 0, monitorRunning: true, lastCollectedAt: null })

    const action = {
      type: VALKEY.HOTKEYS.hotKeysRequested,
      payload: { connectionId: "host-6379-db3" },
    }

    await hotKeysRequested(deps())(action as any)

    assert.strictEqual(messages.length, 1)
    const sent = JSON.parse(messages[0])
    assert.strictEqual(sent.type, VALKEY.HOTKEYS.hotKeysFulfilled)
    assert.strictEqual(sent.payload.nodeId, "host-6379")
    assert.strictEqual(sent.payload.connectionId, undefined)
    assert.strictEqual(sent.payload.clusterId, undefined)
  })

  it("standalone hotKeysError carries a db-less { nodeId } (db suffix stripped)", async () => {
    metricsServerMap.set("host-6379", { metricsURI: "http://localhost:9999" })
    mockFetch({ error: "boom" }, false, 500)

    const action = {
      type: VALKEY.HOTKEYS.hotKeysRequested,
      payload: { connectionId: "host-6379-db3" },
    }

    await hotKeysRequested(deps())(action as any)

    assert.strictEqual(messages.length, 1)
    const sent = JSON.parse(messages[0])
    assert.strictEqual(sent.type, VALKEY.HOTKEYS.hotKeysError)
    assert.strictEqual(sent.payload.nodeId, "host-6379")
    assert.strictEqual(sent.payload.connectionId, undefined)
    assert.strictEqual(sent.payload.error, "boom")
  })

  it("cluster hotKeysFulfilled carries { clusterId } and db-less nodeErrors[].nodeId", async () => {
    metricsServerMap.set("node-1", { metricsURI: "http://localhost:9001" })
    // node-2 has no metrics entry → surfaces as a nodeError with a db-less nodeId.
    clusterNodesRegistry = new Map([
      ["cluster-1", {
        "node-1": { host: "127.0.0.1", port: 7000, tls: false, verifyTlsCertificate: false },
        "node-2": { host: "127.0.0.1", port: 7001, tls: false, verifyTlsCertificate: false },
      }],
    ])
    mockFetch({ nodeId: "node-1", hotKeys: [], checkAt: 0, monitorRunning: true, lastCollectedAt: null })

    const action = {
      type: VALKEY.HOTKEYS.hotKeysRequested,
      payload: { connectionId: "node-1", clusterId: "cluster-1" },
    }

    await hotKeysRequested(deps())(action as any)

    assert.strictEqual(messages.length, 1)
    const sent = JSON.parse(messages[0])
    assert.strictEqual(sent.type, VALKEY.HOTKEYS.hotKeysFulfilled)
    assert.strictEqual(sent.payload.clusterId, "cluster-1")
    assert.strictEqual(sent.payload.nodeId, undefined)
    assert.strictEqual(sent.payload.connectionId, undefined)
    assert.ok(Array.isArray(sent.payload.nodeErrors))
    assert.strictEqual(sent.payload.nodeErrors[0].nodeId, "node-2")
    assert.ok(!/-db\d+$/.test(sent.payload.nodeErrors[0].nodeId))
  })

  it("re-reads live maxmemory_policy and cluster-slot-stats from client and passes useHotSlots", async () => {
    metricsServerMap.set("node-1", { metricsURI: "http://localhost:9001" })
    clusterNodesRegistry = new Map([
      ["cluster-1", {
        "node-1": { host: "127.0.0.1", port: 7000, tls: false, verifyTlsCertificate: false },
      }],
    ])
    const fetchCalls = mockFetch({ nodeId: "node-1", hotKeys: [], checkAt: 0, monitorRunning: true, lastCollectedAt: null })

    const mockClusterClient = {
      constructor: { name: "GlideClusterClient" },
      info: mock.fn(async () => "# Memory\r\nmaxmemory_policy:allkeys-lfu\r\n"),
      customCommand: mock.fn(async () => [["slot", 1], ["cpu-usec", 100]]),
    }

    const clientsMap = new Map([
      ["node-1", { client: mockClusterClient as any, clusterId: "cluster-1" }],
    ])

    const d = {
      ...deps(),
      clients: clientsMap,
    }

    const action = {
      type: VALKEY.HOTKEYS.hotKeysRequested,
      payload: { connectionId: "node-1", clusterId: "cluster-1", lfuEnabled: false, clusterSlotStatsEnabled: false },
    }

    await hotKeysRequested(d)(action as any)

    assert.strictEqual(messages.length, 1)
    const sent = JSON.parse(messages[0])
    assert.strictEqual(sent.type, VALKEY.HOTKEYS.hotKeysFulfilled)
    assert.strictEqual(sent.payload.clusterId, "cluster-1")
    assert.strictEqual(sent.payload.keyEvictionPolicy, "allkeys-lfu")
    assert.strictEqual(sent.payload.clusterSlotStatsEnabled, true)
    assert.ok(fetchCalls[0].includes("useHotSlots=true"))
  })
  for (const [name, info, stats, expectPolicy, expectSlots, useHotSlots] of [
    ["both reads fail", null, null, undefined, undefined, true],
    ["INFO omits the policy", "# Memory", [["cpu-usec", 1]], undefined, true, true],
    ["only stats fail", "maxmemory_policy:noeviction", null, "noeviction", undefined, false],
    ["stats are confirmed disabled", null, [["key-count", 1]], undefined, false, false],
  ] as const) {
    it(`preserves request flags only for unavailable readings: ${name}`, async () => {
      metricsServerMap.set("node-1", { metricsURI: "http://localhost:9001" })
      const fetchCalls = mockFetch({ nodeId: "node-1", hotKeys: [], checkAt: 0, monitorRunning: true, lastCollectedAt: null })
      const client = {
        async info() {
          if (info === null) throw new Error("unavailable")
          return info
        },
        async customCommand() {
          if (stats === null) throw new Error("unavailable")
          return stats
        },
      }
      await hotKeysRequested({ ...deps(), clients: new Map([["node-1", { client }]]) })({
        type: VALKEY.HOTKEYS.hotKeysRequested,
        payload: { connectionId: "node-1", clusterId: "cluster-1", lfuEnabled: true, clusterSlotStatsEnabled: true },
      } as any)

      assert.strictEqual(fetchCalls[0].includes("useHotSlots=true"), useHotSlots)
      const { payload } = JSON.parse(messages[0])
      assert.strictEqual(payload.keyEvictionPolicy, expectPolicy)
      assert.strictEqual(payload.clusterSlotStatsEnabled, expectSlots)
    })
  }

})

describe("commandLogsRequested reply shape", () => {
  let mockWs: any
  let messages: string[]
  let metricsServerMap: Map<string, any>
  let connectedNodesByCluster: Map<string, string[]>
  let clusterNodesRegistry: Map<string, ClusterNodeMap>
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    messages = []
    mockWs = { send: mock.fn((msg: string) => messages.push(msg)) }
    metricsServerMap = new Map()
    connectedNodesByCluster = new Map()
    clusterNodesRegistry = new Map()
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  function mockFetch(body: any, ok = true, status = 200) {
    const fetchCalls: string[] = []
    globalThis.fetch = (async (url: any) => {
      fetchCalls.push(String(url))
      return createMockResponse(body, ok, status)
    }) as any
    return fetchCalls
  }

  function mockFetchThrow(error: Error) {
    globalThis.fetch = (async () => { throw error }) as any
  }

  const deps = () => ({
    ws: mockWs, metricsServerMap, connectedNodesByCluster, clients: new Map(), connectionId: "", clusterNodesRegistry,
  } as any)

  it("standalone commandLogsFulfilled carries a db-less { nodeId } (db suffix stripped)", async () => {
    metricsServerMap.set("host-6379", { metricsURI: "http://localhost:9999" })
    mockFetch({ nodeId: "host-6379", rows: [], count: 0, checkAt: 0 })

    const action = {
      type: VALKEY.COMMANDLOGS.commandLogsRequested,
      payload: { connectionId: "host-6379-db1", commandLogType: COMMANDLOG_TYPE.SLOW },
    }

    await commandLogsRequested(deps())(action as any)

    assert.strictEqual(messages.length, 1)
    const sent = JSON.parse(messages[0])
    assert.strictEqual(sent.type, VALKEY.COMMANDLOGS.commandLogsFulfilled)
    assert.strictEqual(sent.payload.nodeId, "host-6379")
    assert.strictEqual(sent.payload.connectionId, undefined)
    assert.strictEqual(sent.payload.clusterId, undefined)
  })

  it("standalone commandLogsError carries a db-less { nodeId } (db suffix stripped)", async () => {
    metricsServerMap.set("host-6379", { metricsURI: "http://localhost:9999" })
    mockFetchThrow(new Error("network timeout"))

    const action = {
      type: VALKEY.COMMANDLOGS.commandLogsRequested,
      payload: { connectionId: "host-6379-db1", commandLogType: COMMANDLOG_TYPE.SLOW },
    }

    await commandLogsRequested(deps())(action as any)

    const errMsg = messages.map((m) => JSON.parse(m)).find((m) => m.type === VALKEY.COMMANDLOGS.commandLogsError)
    assert.ok(errMsg, "expected a commandLogsError message")
    assert.strictEqual(errMsg.payload.nodeId, "host-6379")
    assert.strictEqual(errMsg.payload.connectionId, undefined)
    assert.strictEqual(errMsg.payload.error, "network timeout")
  })

  it("cluster commandLogsFulfilled carries { clusterId } and db-less nodeErrors[].nodeId", async () => {
    metricsServerMap.set("node-1", { metricsURI: "http://localhost:9001" })
    // node-2 has no metrics entry → surfaces as a nodeError with a db-less nodeId.
    clusterNodesRegistry = new Map([
      ["cluster-1", {
        "node-1": { host: "127.0.0.1", port: 7000, tls: false, verifyTlsCertificate: false },
        "node-2": { host: "127.0.0.1", port: 7001, tls: false, verifyTlsCertificate: false },
      }],
    ])
    mockFetch({ nodeId: "node-1", rows: [], count: 0, checkAt: 0 })

    const action = {
      type: VALKEY.COMMANDLOGS.commandLogsRequested,
      payload: { connectionId: "node-1", clusterId: "cluster-1", commandLogType: COMMANDLOG_TYPE.SLOW },
    }

    await commandLogsRequested(deps())(action as any)

    assert.strictEqual(messages.length, 1)
    const sent = JSON.parse(messages[0])
    assert.strictEqual(sent.type, VALKEY.COMMANDLOGS.commandLogsFulfilled)
    assert.strictEqual(sent.payload.clusterId, "cluster-1")
    assert.strictEqual(sent.payload.nodeId, undefined)
    assert.strictEqual(sent.payload.connectionId, undefined)
    assert.ok(Array.isArray(sent.payload.nodeErrors))
    assert.strictEqual(sent.payload.nodeErrors[0].nodeId, "node-2")
    assert.ok(!/-db\d+$/.test(sent.payload.nodeErrors[0].nodeId))
  })
})
