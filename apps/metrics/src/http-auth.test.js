import http from "node:http"
import express from "express"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  ORCHESTRATOR_AUTH_DEFAULT_WINDOW_MS,
  ORCHESTRATOR_AUTH_HEADER,
  ORCHESTRATOR_AUTH_TIMESTAMP_HEADER,
  createRequestCredential,
  hashRequestBody
} from "valkey-common"
import { installRequestAuth } from "./http-auth.js"

const KEY = "k".repeat(64)
const OTHER_KEY = "o".repeat(64)

let server
let port
const rejections = []

const signedHeaders = ({ method, path, query = "", body = "", key = KEY, timestamp = Date.now() }) => ({
  [ORCHESTRATOR_AUTH_HEADER]: createRequestCredential(key, {
    method, path, query, bodySha256: hashRequestBody(body), timestamp,
  }),
  [ORCHESTRATOR_AUTH_TIMESTAMP_HEADER]: String(timestamp),
})

/** Send one request with full control of the headers, including `Host`. */
const send = ({ method = "GET", path, query = "", body, headers = {}, host }) =>
  new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1",
      port,
      method,
      path: query ? `${path}?${query}` : path,
      headers: {
        host: host ?? `127.0.0.1:${port}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...headers,
      },
    }, (res) => {
      let text = ""
      res.on("data", (chunk) => { text += chunk })
      res.on("end", () => resolve({ status: res.statusCode, text }))
    })
    req.on("error", reject)
    if (body !== undefined) req.write(body)
    req.end()
  })

const ROUTES = [
  { method: "GET", path: "/memory", query: "since=1&maxPoints=60" },
  { method: "GET", path: "/cpu", query: "since=1" },
  { method: "GET", path: "/info" },
  { method: "GET", path: "/big-keys", query: "scanLimit=10&topN=5" },
  { method: "GET", path: "/commandlog", query: "type=slow&count=10" },
  { method: "GET", path: "/slowlog_len" },
  { method: "GET", path: "/monitor", query: "action=status" },
  { method: "GET", path: "/hot-keys", query: "count=50" },
  { method: "POST", path: "/update-config", body: JSON.stringify({ epics: [] }) },
  { method: "POST", path: "/connection/close", body: JSON.stringify({ connectionId: "n" }) },
]

beforeAll(async () => {
  const app = express()
  installRequestAuth(app, {
    key: KEY,
    getPort: () => port,
    onReject: (reason) => rejections.push(reason),
  })
  app.get("/health", (_req, res) => res.json({ ok: true }))
  for (const { method, path } of ROUTES) {
    app[method.toLowerCase()](path, (req, res) => res.json({ ok: true, body: req.body, query: req.query }))
  }
  await new Promise((resolve) => {
    server = app.listen(0, "127.0.0.1", () => {
      port = server.address().port
      resolve()
    })
  })
})

afterAll(() => new Promise((resolve) => server.close(resolve)))

describe("collector request authentication", () => {
  it("signs GET /health like every other route", async () => {
    expect((await send({ path: "/health" })).status).toBe(401)
    expect((await send({ path: "/health", headers: signedHeaders({ method: "GET", path: "/health" }) })).status).toBe(200)
    expect((await send({ path: "/health", host: "10.0.0.5:3000", headers: signedHeaders({ method: "GET", path: "/health" }) })).status)
      .toBe(421)
  })

  it.each(ROUTES)("accepts a signed $method $path", async (route) => {
    const res = await send({ ...route, headers: signedHeaders(route) })
    expect(res.status).toBe(200)
    if (route.body) expect(JSON.parse(res.text).body).toEqual(JSON.parse(route.body))
  })

  it.each(ROUTES)("rejects $method $path with no credential", async (route) => {
    expect((await send(route)).status).toBe(401)
  })

  it.each(ROUTES)("rejects $method $path with a bad credential", async (route) => {
    const headers = { ...signedHeaders(route), [ORCHESTRATOR_AUTH_HEADER]: "v1;AAAA" }
    expect((await send({ ...route, headers })).status).toBe(401)
  })

  it.each(ROUTES)("rejects $method $path signed with another key", async (route) => {
    expect((await send({ ...route, headers: signedHeaders({ ...route, key: OTHER_KEY }) })).status).toBe(401)
  })

  it.each(ROUTES)("rejects $method $path with a credential for another method", async (route) => {
    const other = route.method === "GET" ? "POST" : "GET"
    expect((await send({ ...route, headers: signedHeaders({ ...route, method: other }) })).status).toBe(401)
  })

  it.each(ROUTES)("rejects $method $path with a credential for another path", async (route) => {
    expect((await send({ ...route, headers: signedHeaders({ ...route, path: "/health" }) })).status).toBe(401)
  })

  it.each(ROUTES)("rejects $method $path with a credential for another query", async (route) => {
    const headers = signedHeaders({ ...route, query: `${route.query ?? ""}&x=1` })
    expect((await send({ ...route, headers })).status).toBe(401)
  })

  it.each(ROUTES)("rejects $method $path with a credential for another body", async (route) => {
    const headers = signedHeaders({ ...route, body: "{\"other\":true}" })
    expect((await send({ ...route, headers })).status).toBe(401)
  })

  it.each(ROUTES)("rejects $method $path with a stale timestamp", async (route) => {
    const timestamp = Date.now() - ORCHESTRATOR_AUTH_DEFAULT_WINDOW_MS - 1000
    expect((await send({ ...route, headers: signedHeaders({ ...route, timestamp }) })).status).toBe(401)
  })

  it("rejects a credential with a timestamp header that differs from the signed one", async () => {
    const route = ROUTES[0]
    const headers = { ...signedHeaders(route), [ORCHESTRATOR_AUTH_TIMESTAMP_HEADER]: String(Date.now() + 5) }
    expect((await send({ ...route, headers })).status).toBe(401)
  })

  it("rejects a credential with no timestamp header", async () => {
    const route = ROUTES[0]
    const headers = { [ORCHESTRATOR_AUTH_HEADER]: signedHeaders(route)[ORCHESTRATOR_AUTH_HEADER] }
    expect((await send({ ...route, headers })).status).toBe(401)
  })

  it.each([
    "evil.example:PORT",
    "127.0.0.1",
    "127.0.0.1:1",
    "10.0.0.5:PORT",
    "localhost.evil.example:PORT",
  ])("answers 421 for Host %s, even with a valid credential", async (host) => {
    const route = ROUTES[0]
    const res = await send({ ...route, host: host.replace("PORT", String(port)), headers: signedHeaders(route) })
    expect(res.status).toBe(421)
  })

  it.each(["127.0.0.1", "localhost", "[::1]"])("accepts the loopback Host %s", async (name) => {
    const route = ROUTES[0]
    const res = await send({ ...route, host: `${name}:${port}`, headers: signedHeaders(route) })
    expect(res.status).toBe(200)
  })

  it("answers 401, not 400, to an unsigned request with a malformed body", async () => {
    expect((await send({ method: "POST", path: "/update-config", body: "{not json" })).status).toBe(401)
  })

  it("answers 400 to a signed request with a malformed body", async () => {
    const route = { method: "POST", path: "/update-config", body: "{not json" }
    expect((await send({ ...route, headers: signedHeaders(route) })).status).toBe(400)
  })

  it("logs only the reason, never a request value", async () => {
    rejections.length = 0
    await send({ path: "/memory", query: "secret=hunter2", headers: { [ORCHESTRATOR_AUTH_HEADER]: "v1;hunter2" } })
    expect(rejections.length).toBeGreaterThan(0)
    expect(rejections.join(" ")).not.toContain("hunter2")
  })
})
