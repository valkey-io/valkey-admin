import { spawn } from "node:child_process"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import YAML from "yaml"
import {
  ORCHESTRATOR_AUTH_HEADER,
  ORCHESTRATOR_AUTH_TIMESTAMP_HEADER,
  createRequestCredential,
  hashRequestBody
} from "valkey-common"

const here = path.dirname(fileURLToPath(import.meta.url))
export const collectorEntry = path.resolve(here, "../../dist/index.cjs")
const KEY = "c".repeat(64)

/** The signature headers that the server sends with each request to a collector. */
export const signedHeaders = (method, url, body, key = KEY) => {
  const timestamp = Date.now()
  return {
    [ORCHESTRATOR_AUTH_HEADER]: createRequestCredential(key, {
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

/** A server stand-in that answers register, and keeps the register bodies. */
const startFakeServer = () => new Promise((resolve) => {
  const registers = []
  let onRegister
  const registered = new Promise((r) => { onRegister = r })
  const server = http.createServer((req, res) => {
    let body = ""
    req.on("data", (chunk) => { body += chunk })
    req.on("end", () => {
      if (req.url === "/orchestrator/register") {
        const parsed = JSON.parse(body)
        registers.push(parsed)
        onRegister(parsed)
      }
      res.end("ok")
    })
  })
  server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port, registered, registers }))
})

/** The collector config: the defaults in apps/metrics/config.yml, with the given epics. */
export const fastConfig = (pollMs = 1000) => ({
  server: { port: 0, data_dir: "/unused" },
  collector: { batch_ms: 200, batch_max: 500 },
  epics: [
    { name: "memory", poll_ms: pollMs, data_retention_mb: 15, data_retention_days: 5 },
    { name: "cpu", poll_ms: pollMs, data_retention_mb: 5, data_retention_days: 5 },
    { name: "commandlog_slow", poll_ms: pollMs, data_retention_mb: 5, data_retention_days: 5 },
    { name: "commandlog_large_reply", poll_ms: pollMs, data_retention_mb: 5, data_retention_days: 5 },
    { name: "commandlog_large_request", poll_ms: pollMs, data_retention_mb: 5, data_retention_days: 5 },
    { name: "bigkeys", poll_ms: pollMs, topN: 500, data_retention_mb: 5, data_retention_days: 5 },
    { name: "hotslots", poll_ms: pollMs, topN: 50, data_retention_mb: 5, data_retention_days: 5 },
    {
      name: "monitor", monitoringDuration: 10000, monitoringInterval: 10000, maxCommandsPerRun: 1000000,
      cutoffFrequency: 1, data_retention_mb: 12, data_retention_days: 5,
    },
  ],
})

/**
 * Start the built collector in the multi-node mode, as the supervisor will.
 *
 * @param {object} options
 * @param {string} options.name - the collector name
 * @param {number} options.seedPort - the seed node port on 127.0.0.1
 * @param {string} options.password - the collector account password
 * @param {object} [options.config] - a config object; the default is apps/metrics/config.yml
 * @param {object} [options.env] - more environment variables
 */
export const startMultiNodeCollector = async ({ name, seedPort, password, config, env: extraEnv = {}, ipc = false }) => {
  if (!fs.existsSync(collectorEntry)) throw new Error("Build the collector first: npm run build --workspace=apps/metrics")
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `collector-e2e-${name}-`))
  const dataDir = path.join(dir, "collectors", name)
  const fake = await startFakeServer()
  const env = { ...process.env }
  for (const variable of Object.keys(env)) {
    if (variable.startsWith("VALKEY_") || variable.startsWith("OTEL_") || variable === "METRICS_BIND_HOST") delete env[variable]
  }
  let configEnv = {}
  if (config) {
    const configPath = path.join(dir, "config.yml")
    fs.writeFileSync(configPath, YAML.stringify(config))
    configEnv = { CONFIG_PATH: configPath }
  }
  const child = spawn(process.execPath, [collectorEntry], {
    env: {
      ...env,
      ...configEnv,
      PORT: "0",
      DATA_DIR: dataDir,
      BATCH_MS: "200",
      SERVER_HOST: "127.0.0.1",
      SERVER_PORT: String(fake.port),
      ORCHESTRATOR_KEY: KEY,
      VALKEY_ADMIN_COLLECTOR_NAME: name,
      VALKEY_ADMIN_COLLECTOR_SEED_HOST: "127.0.0.1",
      VALKEY_ADMIN_COLLECTOR_SEED_PORT: String(seedPort),
      VALKEY_ADMIN_COLLECTOR_AUTH_TYPE: "password",
      VALKEY_ADMIN_COLLECTOR_USERNAME: "va_collector",
      VALKEY_ADMIN_COLLECTOR_PASSWORD: password,
      ...extraEnv,
    },
    // `ipc` gives the child the channel that the server gives it.
    stdio: ipc ? ["ignore", "pipe", "pipe", "ipc"] : ["ignore", "pipe", "pipe"],
  })
  let output = ""
  child.stdout.on("data", (chunk) => { output += chunk })
  child.stderr.on("data", (chunk) => { output += chunk })
  const exited = new Promise((resolve) => child.on("exit", resolve))

  const register = await Promise.race([
    fake.registered,
    exited.then((code) => { throw new Error(`collector exited with ${code}: ${output}`) }),
    new Promise((_r, reject) => setTimeout(() => reject(new Error(`no register in 30 s: ${output}`)), 30_000)),
  ])
  const base = new URL(register.metricsServerUri)

  const request = async (method, route, body) => {
    const url = new URL(route, base)
    const text = body === undefined ? undefined : JSON.stringify(body)
    const res = await fetch(url, { method, headers: signedHeaders(method, url, text), ...(text === undefined ? {} : { body: text }) })
    const type = res.headers.get("content-type") ?? ""
    return { status: res.status, body: type.includes("json") ? await res.json() : await res.text() }
  }

  return {
    base,
    dataDir,
    register,
    registers: fake.registers,
    output: () => output,
    get: (route) => request("GET", route),
    post: (route, body) => request("POST", route, body),
    pid: child.pid,
    child,
    exited,
    stop: async () => {
      if (child.exitCode === null) {
        child.kill("SIGTERM")
        await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5000))])
        if (child.exitCode === null) child.kill("SIGKILL")
      }
      await new Promise((resolve) => fake.server.close(resolve))
      fs.rmSync(dir, { recursive: true, force: true })
    },
  }
}

/** The rows of one epic that the collector wrote for one node. */
export const readRows = (dataDir, nodeId, epic) => {
  const dir = path.join(dataDir, nodeId)
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir)
    .filter((file) => file.startsWith(`${epic}_`) && file.endsWith(".ndjson"))
    .flatMap((file) => fs.readFileSync(path.join(dir, file), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)))
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Poll until `predicate` returns a truthy value, or throw after `timeoutMs`. */
export const waitFor = async (predicate, timeoutMs, message) => {
  const until = Date.now() + timeoutMs
  let last
  while (Date.now() < until) {
    last = await predicate()
    if (last) return last
    await sleep(250)
  }
  throw new Error(`${message ?? "condition"} not met in ${timeoutMs} ms`)
}
