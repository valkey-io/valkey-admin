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
import { collectorSettingsRequested } from "../actions/config"
import { setData } from "../actions/stats"
import { collectorFetch } from "../actions/utils"
import { createOwnerState } from "../owner"
import { setUserCollectorSupervisor } from "../user-collectors"

const NODE_ID = "127-0-0-1-7000"
const CONNECTION_ID = `${NODE_ID}-db0`
const URI = "http://127.0.0.1:45123"
const KEY = "a".repeat(64)
const NONCE = `valkey_admin_${"1".repeat(24)}`

type Call = { url: URL; method: string; headers: Record<string, string>; body: string | undefined }

const allowedVerdict = (body: any) => ({
  binding: { bound: true, users: ["default"] },
  features: Object.fromEntries((body.page === "activity"
    ? ["commandLogs", "bigKeys", "hotKeysSlots", "hotKeysMonitor", "monitor"]
    : body.page === "settings" ? ["settings"] : ["nodeDashboard", "dashboard"]).map((f) => [f, { state: "allowed" }])),
})

describe("every server call to a collector is signed", () => {
  const originalFetch = globalThis.fetch
  let calls: Call[]
  let handle: any

  beforeEach(() => {
    calls = []
    handle = {
      name: "solo", state: "ready", metricsURI: URI, key: KEY, pid: 1, lastSeen: 0, config: {},
      topology: { name: "solo", mode: "standalone", nodes: [{ nodeId: NODE_ID, host: "127.0.0.1", port: 7000, collected: true }] },
    }
    setUserCollectorSupervisor({ get: (name) => (name === "solo" ? handle : undefined), all: () => [handle] })
    globalThis.fetch = (async (url: any, init: RequestInit = {}) => {
      const call = {
        url: new URL(String(url)),
        method: init.method ?? "GET",
        headers: (init.headers ?? {}) as Record<string, string>,
        body: init.body as string | undefined,
      }
      calls.push(call)
      const body = call.url.pathname === "/access"
        ? allowedVerdict(JSON.parse(call.body ?? "{}"))
        : { rows: [], keys: [], hotKeys: [], running: false, nodes: [], epics: {}, info: {}, memory: {} }
      return { ok: true, status: 200, json: async () => body } as unknown as Response
    }) as any
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    setUserCollectorSupervisor(undefined)
  })

  const ownerWithCollector = () => {
    const state = createOwnerState("password~default@127.0.0.1:7000")
    state.clients.set(CONNECTION_ID, { client: {} as any, clientName: NONCE, collectorName: "solo", valkeyUser: "default" })
    return state
  }

  const deps = (state = ownerWithCollector()) => ({
    ws: { OPEN: 1, readyState: 1, send: () => {} },
    clients: state.clients,
    connectionId: CONNECTION_ID,
    ownerKey: state.ownerKey,
    ownerState: state,
    binding: {},
  } as any)

  const action = (type: string, payload: Record<string, unknown> = {}) =>
    ({ type, payload: { connectionId: CONNECTION_ID, ...payload } }) as any

  const assertSigned = (call: Call, key = KEY) => {
    const credential = call.headers[ORCHESTRATOR_AUTH_HEADER]
    const timestamp = call.headers[ORCHESTRATOR_AUTH_TIMESTAMP_HEADER]
    assert.ok(credential, `${call.method} ${call.url.pathname} has no credential`)
    assert.ok(timestamp, `${call.method} ${call.url.pathname} has no timestamp`)
    assert.deepStrictEqual(verifyRequestCredential({
      key,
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

  const node = `/nodes/${NODE_ID}`
  const cases: [string, string, (d: any) => Promise<unknown>][] = [
    ["big keys", `${node}/big-keys`, (d) => bigKeysRequested(d)(action(VALKEY.BIGKEYS.bigKeysRequested))],
    ["hot keys", `${node}/hot-keys`, (d) => hotKeysRequested(d)(action(VALKEY.HOTKEYS.hotKeysRequested))],
    ["command logs", `${node}/commandlog`, (d) => commandLogsRequested(d)(action(VALKEY.COMMANDLOGS.commandLogsRequested, { commandLogType: "slow" }))],
    ["cpu", `${node}/cpu`, (d) => cpuUsageRequested(d)(action(VALKEY.CPU.cpuUsageRequested))],
    ["memory", `${node}/memory`, (d) => memoryUsageRequested(d)(action(VALKEY.MEMORY.memoryUsageRequested))],
    ["monitor status", "/monitor", (d) => monitorRequested(d)(action(VALKEY.MONITOR.monitorRequested, { monitorAction: "status" }))],
    ["monitor start", "/monitor/start", (d) => monitorRequested(d)(action(VALKEY.MONITOR.monitorRequested, { monitorAction: "start" }))],
    ["dashboard info (setDashboardData)", `${node}/info`, (d) => setData(d)(action(VALKEY.STATS.setData))],
    ["settings", "/settings", (d) => collectorSettingsRequested(d)(action(VALKEY.CONFIG.collectorSettingsRequested))],
  ]

  for (const [name, path, run] of cases) {
    it(`signs the ${name} request and its access check`, async () => {
      await run(deps())
      const matching = calls.filter((call) => call.url.pathname === path)
      assert.ok(matching.length > 0, `no request to ${path}: ${calls.map((c) => c.url.pathname).join(", ")}`)
      const access = calls.filter((call) => call.url.pathname === "/access")
      assert.ok(access.length > 0, "the access check ran first")
      for (const call of calls) assertSigned(call)
    })

    it(`sends no ${name} request when the collector has no key`, async () => {
      handle.key = ""
      await run(deps()).catch(() => {})
      assert.deepStrictEqual(calls.map((call) => call.url.pathname), [])
    })
  }

  it("signs with the key of the connection's own collector only", async () => {
    const other = { ...handle, name: "other", key: "b".repeat(64), metricsURI: "http://127.0.0.1:45124" }
    setUserCollectorSupervisor({ get: (name) => ({ solo: handle, other }[name]), all: () => [handle, other] })
    const state = ownerWithCollector()
    state.clients.get(CONNECTION_ID)!.collectorName = "other"
    await cpuUsageRequested(deps(state))(action(VALKEY.CPU.cpuUsageRequested))
    assert.ok(calls.length > 0)
    for (const call of calls) {
      assert.strictEqual(call.url.port, "45124")
      assertSigned(call, other.key)
    }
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
