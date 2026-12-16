import { spawn } from "node:child_process"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  ORCHESTRATOR_AUTH_HEADER,
  ORCHESTRATOR_AUTH_TIMESTAMP_HEADER,
  createRequestCredential,
  hashRequestBody
} from "valkey-common"
import { readTestBed } from "./test-bed.js"

const here = path.dirname(fileURLToPath(import.meta.url))
const collectorEntry = path.resolve(here, "../../dist/index.cjs")
const KEY = "e".repeat(64)
const COLLECTOR_NAME = "auth"

const bed = readTestBed()
let collector
let registered
let fakeServer
let dataDir
let stderr = ""

/** Answer register and ping, and resolve with the advertised URI. */
const startFakeServer = () => new Promise((resolve) => {
  let resolveUri
  registered = new Promise((r) => { resolveUri = r })
  fakeServer = http.createServer((req, res) => {
    let body = ""
    req.on("data", (chunk) => { body += chunk })
    req.on("end", () => {
      if (req.url === "/orchestrator/register") resolveUri(JSON.parse(body).metricsServerUri)
      res.end("ok")
    })
  })
  fakeServer.listen(0, "127.0.0.1", () => resolve(fakeServer.address().port))
})

const signed = (method, url, body) => {
  const timestamp = Date.now()
  return {
    [ORCHESTRATOR_AUTH_HEADER]: createRequestCredential(KEY, {
      method,
      path: url.pathname,
      query: url.search.slice(1),
      bodySha256: hashRequestBody(body),
      timestamp,
    }),
    [ORCHESTRATOR_AUTH_TIMESTAMP_HEADER]: String(timestamp),
    ...(body === undefined ? {} : { "content-type": "application/json" }),
  }
}

/** One request with a chosen `Host` header. `fetch` does not allow that. */
const sendWithHost = (url, host) => new Promise((resolve, reject) => {
  const req = http.request({
    host: url.hostname, port: url.port, path: url.pathname + url.search, headers: { host, ...signed("GET", url) },
  }, (res) => {
    res.resume()
    res.on("end", () => resolve(res.statusCode))
  })
  req.on("error", reject)
  req.end()
})

// Every data route of the collector. The node is the test bed's standalone node.
const NODE = () => `127-0-0-1-${bed.standalonePort}`
const ROUTES = [
  ["GET", () => `/nodes/${NODE()}/memory`, "since=1"],
  ["GET", () => `/nodes/${NODE()}/cpu`, "since=1"],
  ["GET", () => `/nodes/${NODE()}/info`, ""],
  ["GET", () => `/nodes/${NODE()}/big-keys`, "scanLimit=10"],
  ["GET", () => `/nodes/${NODE()}/commandlog`, "type=slow&count=5"],
  ["GET", () => `/nodes/${NODE()}/slowlog_len`, ""],
  ["GET", () => `/nodes/${NODE()}/hot-keys`, "count=5"],
  ["GET", () => "/cluster/commandlog", "type=slow&count=5"],
  ["GET", () => "/monitor", ""],
  ["GET", () => "/topology", ""],
  ["GET", () => "/settings", ""],
  ["POST", () => "/monitor/start", ""],
  ["POST", () => "/monitor/stop", ""],
  ["POST", () => "/bind", ""],
  ["POST", () => "/access", ""],
]

describe.skipIf(!bed)("collector HTTP authentication on a real collector", () => {
  let base

  beforeAll(async () => {
    expect(fs.existsSync(collectorEntry), "build the collector first: npm run build --workspace=apps/metrics").toBe(true)
    const serverPort = await startFakeServer()
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "collector-e2e-auth-"))
    const env = { ...process.env }
    delete env.METRICS_BIND_HOST
    collector = spawn(process.execPath, [collectorEntry], {
      env: {
        ...env,
        PORT: "0",
        DATA_DIR: path.join(dataDir, "node"),
        VALKEY_ADMIN_COLLECTOR_NAME: COLLECTOR_NAME,
        VALKEY_ADMIN_COLLECTOR_SEED_HOST: "127.0.0.1",
        VALKEY_ADMIN_COLLECTOR_SEED_PORT: String(bed.standalonePort),
        VALKEY_ADMIN_COLLECTOR_AUTH_TYPE: "password",
        VALKEY_ADMIN_COLLECTOR_USERNAME: "va_collector",
        VALKEY_ADMIN_COLLECTOR_PASSWORD: bed.collectorPassword,
        SERVER_HOST: "127.0.0.1",
        SERVER_PORT: String(serverPort),
        ORCHESTRATOR_KEY: KEY,
      },
      stdio: ["ignore", "ignore", "pipe"],
    })
    collector.stderr.on("data", (chunk) => { stderr += chunk })
    base = new URL(await Promise.race([
      registered,
      new Promise((_r, reject) => setTimeout(() => reject(new Error(`no register in 20 s: ${stderr}`)), 20_000)),
    ]))
  }, 30_000)

  afterAll(async () => {
    collector?.kill("SIGTERM")
    await new Promise((resolve) => fakeServer?.close(resolve))
    if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true })
  })

  it("listens on 127.0.0.1 when METRICS_BIND_HOST is not set", async () => {
    expect(base.hostname).toBe("127.0.0.1")
    const lsof = await new Promise((resolve) => {
      const proc = spawn("lsof", ["-nP", "-a", "-p", String(collector.pid), "-iTCP", "-sTCP:LISTEN"])
      let out = ""
      proc.stdout.on("data", (chunk) => { out += chunk })
      proc.on("close", () => resolve(out))
      proc.on("error", () => resolve(null))
    })
    if (lsof !== null) {
      expect(lsof).toContain(`127.0.0.1:${base.port}`)
      expect(lsof).not.toMatch(new RegExp(`\\*:${base.port}`))
    }
  })

  it("creates its data directory with mode 0700", () => {
    expect(fs.statSync(path.join(dataDir, "node")).mode & 0o777).toBe(0o700)
  })

  it("answers GET /health with no credential with 401, and a signed one with 200", async () => {
    const url = new URL("/health", base)
    expect((await fetch(url)).status).toBe(401)
    const res = await fetch(url, { headers: signed("GET", url) })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
  })

  it.each(ROUTES)("answers 401 to an unsigned %s %s", async (method, route, query) => {
    const url = new URL(`${route()}${query ? `?${query}` : ""}`, base)
    const res = await fetch(url, { method, ...(method === "POST" ? { body: "{}", headers: { "content-type": "application/json" } } : {}) })
    expect(res.status).toBe(401)
  })

  it.each(ROUTES)("answers 401 to %s %s signed with another key", async (method, route, query) => {
    const url = new URL(`${route()}${query ? `?${query}` : ""}`, base)
    const headers = signed(method, url, method === "POST" ? "{}" : undefined)
    headers[ORCHESTRATOR_AUTH_HEADER] = createRequestCredential("x".repeat(64), {
      method, path: url.pathname, query: url.search.slice(1),
      bodySha256: hashRequestBody(method === "POST" ? "{}" : undefined),
      timestamp: Number(headers[ORCHESTRATOR_AUTH_TIMESTAMP_HEADER]),
    })
    const res = await fetch(url, { method, headers, ...(method === "POST" ? { body: "{}" } : {}) })
    expect(res.status).toBe(401)
  })

  it.each(ROUTES.filter(([method]) => method === "GET"))("answers a signed %s %s", async (method, route, query) => {
    const url = new URL(`${route()}${query ? `?${query}` : ""}`, base)
    const res = await fetch(url, { method, headers: signed(method, url) })
    expect(res.status).not.toBe(401)
    expect(res.status).not.toBe(421)
  })

  it("answers 421 to a signed request with a Host header that is not loopback", async () => {
    const url = new URL(`/nodes/${NODE()}/info`, base)
    expect(await sendWithHost(url, `rebind.example:${base.port}`)).toBe(421)
    expect(await sendWithHost(url, `127.0.0.1:${base.port}`)).toBe(200)
  })
})
