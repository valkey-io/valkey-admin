/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, beforeEach, afterEach } from "node:test"
import assert from "node:assert"
import {
  VALKEY,
  ORCHESTRATOR_AUTH_HEADER,
  ORCHESTRATOR_AUTH_TIMESTAMP_HEADER,
  hashRequestBody,
  verifyRequestCredential
} from "valkey-common"
import { bigKeysRequested } from "../actions/bigkeys"
import { hotKeysRequested } from "../actions/hotkeys"
import { commandLogsRequested } from "../actions/commandLogs"
import { cpuUsageRequested } from "../actions/cpuUsage"
import { memoryUsageRequested } from "../actions/memoryUsage"
import { monitorRequested } from "../actions/monitorAction"
import { runConfigPushSession } from "../actions/config"
import { setData } from "../actions/stats"
import { collectorFetch } from "../actions/utils"
import { closeMetricsServer } from "../connection"
import { createOwnerState } from "../owner"

const NODE_ID = "127-0-0-1-7000"
const CONNECTION_ID = `${NODE_ID}-db0`
const URI = "http://127.0.0.1:45123"
const KEY = "a".repeat(64)

type Call = { url: URL; method: string; headers: Record<string, string>; body: string | undefined }

describe("every server call to a collector is signed", () => {
  const originalFetch = globalThis.fetch
  let calls: Call[]

  beforeEach(() => {
    calls = []
    globalThis.fetch = (async (url: any, init: RequestInit = {}) => {
      calls.push({
        url: new URL(String(url)),
        method: init.method ?? "GET",
        headers: (init.headers ?? {}) as Record<string, string>,
        body: init.body as string | undefined,
      })
      return {
        ok: true,
        status: 200,
        json: async () => ({ rows: [], keys: [], hotKeys: [], monitorRunning: false, checkAt: null, success: true }),
      } as unknown as Response
    }) as any
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  const ownerWithCollector = () => {
    const state = createOwnerState("password~default@127.0.0.1:7000")
    state.metricsServerMap.set(NODE_ID, { metricsURI: URI, pid: 1, lastSeen: Date.now() })
    state.collectorKeys.set(NODE_ID, KEY)
    return state
  }

  const deps = (state = ownerWithCollector()) => ({
    ws: { OPEN: 1, readyState: 1, send: () => {} },
    clients: state.clients,
    connectionId: CONNECTION_ID,
    metricsServerMap: state.metricsServerMap,
    connectedNodesByCluster: new Map(),
    clusterNodesRegistry: state.clusterNodesRegistry,
    ownerKey: state.ownerKey,
    ownerState: state,
    binding: {},
  } as any)

  const action = (type: string, payload: Record<string, unknown> = {}) =>
    ({ type, payload: { connectionId: CONNECTION_ID, ...payload } }) as any

  const assertSigned = (call: Call) => {
    const credential = call.headers[ORCHESTRATOR_AUTH_HEADER]
    const timestamp = call.headers[ORCHESTRATOR_AUTH_TIMESTAMP_HEADER]
    assert.ok(credential, `${call.method} ${call.url.pathname} has no credential`)
    assert.ok(timestamp, `${call.method} ${call.url.pathname} has no timestamp`)
    assert.deepStrictEqual(verifyRequestCredential({
      key: KEY,
      credential,
      fields: {
        method: call.method,
        path: call.url.pathname,
        query: call.url.search.slice(1),
        bodySha256: hashRequestBody(call.body),
        timestamp: Number(timestamp),
      },
    }), { ok: true }, `${call.method} ${call.url.pathname} has a credential that does not verify`)
  }

  const cases: [string, string, (d: any) => Promise<unknown>][] = [
    ["big keys", "/big-keys", (d) => bigKeysRequested(d)(action(VALKEY.BIGKEYS.bigKeysRequested))],
    ["hot keys", "/hot-keys", (d) => hotKeysRequested(d)(action(VALKEY.HOTKEYS.hotKeysRequested))],
    ["command logs", "/commandlog", (d) => commandLogsRequested(d)(action(VALKEY.COMMANDLOGS.commandLogsRequested, { commandLogType: "slow" }))],
    ["cpu", "/cpu", (d) => cpuUsageRequested(d)(action(VALKEY.CPU.cpuUsageRequested))],
    ["memory", "/memory", (d) => memoryUsageRequested(d)(action(VALKEY.MEMORY.memoryUsageRequested))],
    ["monitor", "/monitor", (d) => monitorRequested(d)(action(VALKEY.MONITOR.monitorRequested, { monitorAction: "status" }))],
    ["dashboard info (setDashboardData)", "/info", (d) => setData(d)(action(VALKEY.STATS.setData))],
    ["config push", "/update-config", (d) => runConfigPushSession(d)(action(VALKEY.CONFIG.updateConfig, { config: { epics: [] } }))],
    ["close (closeMetricsServer)", "/connection/close", (d) => closeMetricsServer(CONNECTION_ID, d.ownerState)],
  ]

  for (const [name, path, run] of cases) {
    it(`signs the ${name} request`, async () => {
      await run(deps())
      const matching = calls.filter((call) => call.url.pathname === path)
      assert.ok(matching.length > 0, `no request to ${path}`)
      matching.forEach(assertSigned)
    })

    it(`sends no ${name} request when the owner has no key for the collector`, async () => {
      const state = ownerWithCollector()
      state.collectorKeys.clear()
      await run(deps(state)).catch(() => {})
      assert.deepStrictEqual(calls.map((call) => call.url.pathname), [])
    })
  }

  it("never sends another owner's key", async () => {
    const alice = ownerWithCollector()
    const bob = createOwnerState("password~bob@127.0.0.1:7000")
    bob.metricsServerMap.set(NODE_ID, { metricsURI: URI, pid: 2, lastSeen: Date.now() })
    bob.collectorKeys.set(NODE_ID, "b".repeat(64))
    await cpuUsageRequested(deps(bob))(action(VALKEY.CPU.cpuUsageRequested))
    assert.strictEqual(calls.length, 1)
    assert.notDeepStrictEqual(verifyRequestCredential({
      key: alice.collectorKeys.get(NODE_ID),
      credential: calls[0].headers[ORCHESTRATOR_AUTH_HEADER],
      fields: {
        method: "GET",
        path: "/cpu",
        query: calls[0].url.search.slice(1),
        bodySha256: hashRequestBody(undefined),
        timestamp: Number(calls[0].headers[ORCHESTRATOR_AUTH_TIMESTAMP_HEADER]),
      },
    }), { ok: true })
  })

  it("collectorFetch throws, and sends nothing, with no key", async () => {
    await assert.rejects(collectorFetch({ uri: URI, key: undefined }, "GET", "/info"), /Collector key not found/)
    assert.strictEqual(calls.length, 0)
  })

  it("collectorFetch signs the query and the body that it sends", async () => {
    await collectorFetch({ uri: URI, key: KEY }, "POST", "/access", { since: 5, name: "a b&c" }, { page: "dashboard" })
    assert.strictEqual(calls.length, 1)
    assert.strictEqual(calls[0].body, JSON.stringify({ page: "dashboard" }))
    assert.strictEqual(calls[0].url.searchParams.get("name"), "a b&c")
    assertSigned(calls[0])
  })
})
