import { after, before, describe, it } from "node:test"
import assert from "node:assert"
import { type ChildProcess, execFileSync, spawn } from "node:child_process"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import WebSocket from "ws"
import { buildConnectionId } from "valkey-common"

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, "../../../..")
const collectorEntry = path.join(repoRoot, "apps/metrics/dist/index.cjs")

/** The ports of `tools/collector-e2e/start.sh`, or `null` when the test bed does not run. */
const readTestBed = () => {
  const file = path.join(repoRoot, "tools/collector-e2e/.env")
  if (!fs.existsSync(file)) {
    if (process.env.COLLECTOR_E2E_REQUIRED === "1") throw new Error("Start the test bed first: tools/collector-e2e/start.sh")
    return null
  }
  const env = Object.fromEntries(fs.readFileSync(file, "utf8").split("\n")
    .map((line) => line.match(/^([A-Z0-9_]+)=(.*)$/)).filter((m): m is RegExpMatchArray => m !== null)
    .map(([, name, value]) => [name, value.replace(/^"(.*)"$/, "$1")]))
  return {
    clusterPorts: env.COLLECTOR_E2E_CLUSTER_PORTS.split(" ").map(Number),
    standalonePort: Number(env.COLLECTOR_E2E_STANDALONE_PORT),
    collectorPassword: env.COLLECTOR_E2E_COLLECTOR_PASSWORD,
    userPassword: env.COLLECTOR_E2E_USER_PASSWORD,
  }
}

const bed = readTestBed()

const freePort = () => new Promise<number>((resolve) => {
  const srv = net.createServer()
  srv.listen(0, "127.0.0.1", () => {
    const { port } = srv.address() as net.AddressInfo
    srv.close(() => resolve(port))
  })
})

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const waitFor = async <T>(predicate: () => T | undefined | Promise<T | undefined>, timeoutMs: number, what: string): Promise<T> => {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    const value = await predicate()
    if (value) return value
    await sleep(200)
  }
  throw new Error(`${what} not seen in ${timeoutMs} ms`)
}

/** The pids of the collector processes that a server started, with their collector names. */
const collectorProcesses = (serverPid: number): Map<number, string> => {
  const out = execFileSync("ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8" })
  const result = new Map<number, string>()
  for (const line of out.split("\n")) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number)
    if (ppid !== serverPid || !line.includes(collectorEntry)) continue
    let env = ""
    try { env = execFileSync("ps", ["eww", "-o", "command=", "-p", String(pid)], { encoding: "utf8" }) } catch { /* gone */ }
    result.set(pid, /VALKEY_ADMIN_COLLECTOR_NAME=(\S+)/.exec(env)?.[1] ?? "?")
  }
  return result
}

describe("the server starts the collectors of its collector file", { skip: !bed }, () => {
  let dir: string
  let server: ChildProcess
  let output = ""
  let port: number

  before(async () => {
    assert.ok(fs.existsSync(collectorEntry), "build the collector first: npm run build --workspace=apps/metrics")
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "server-e2e-"))
    const passwordFile = path.join(dir, "prod-password")
    fs.writeFileSync(passwordFile, `${bed!.collectorPassword}\n`, { mode: 0o600 })
    const file = path.join(dir, "collectors.yml")
    fs.writeFileSync(file, [
      "collectors:",
      "  - name: prod",
      `    seed: { host: 127.0.0.1, port: ${bed!.clusterPorts[0]} }`,
      `    auth: { type: password, username: va_collector, passwordFile: ${passwordFile} }`,
      "    settings: { epics: { memory: { poll_ms: 1000 }, cpu: { poll_ms: 1000 } } }",
      "  - name: solo",
      `    seed: { host: 127.0.0.1, port: ${bed!.standalonePort} }`,
      "    auth: { type: password, username: va_collector, passwordEnv: SOLO_COLLECTOR_PASSWORD }",
      "  - name: wrong",
      `    seed: { host: 127.0.0.1, port: ${bed!.standalonePort} }`,
      "    auth: { type: password, username: va_collector, passwordEnv: WRONG_COLLECTOR_PASSWORD }",
      "",
    ].join("\n"))
    port = await freePort()
    const env = { ...process.env }
    for (const name of Object.keys(env)) if (name.startsWith("VALKEY_") || name.startsWith("OTEL_")) delete env[name]
    server = spawn(process.execPath, ["--import", "tsx", path.join(repoRoot, "apps/server/src/index.ts")], {
      cwd: path.join(repoRoot, "apps/server"),
      env: {
        ...env,
        PORT: String(port),
        DEPLOYMENT_MODE: "Web",
        DATA_DIR: path.join(dir, "data"),
        VALKEY_ADMIN_COLLECTORS_FILE: file,
        SOLO_COLLECTOR_PASSWORD: bed!.collectorPassword,
        WRONG_COLLECTOR_PASSWORD: "not-the-password",
        METRICS_OTEL_ENABLED: "true",
        TOPOLOGY_REFRESH_INTERVAL: "3600000",
      },
      stdio: ["ignore", "pipe", "pipe"],
    })
    server.stdout?.on("data", (chunk) => { output += chunk })
    server.stderr?.on("data", (chunk) => { output += chunk })
    await waitFor(() => output.includes("Server running at"), 30_000, "server start")
  })

  after(async () => {
    server?.kill("SIGTERM")
    await new Promise((resolve) => server?.once("exit", resolve) ?? resolve(undefined))
    if (dir) fs.rmSync(dir, { recursive: true, force: true })
  })

  it("starts one collector process for each entry, and the valid ones register", async () => {
    await waitFor(() => output.includes("Collector prod registered") && output.includes("Collector solo registered"), 30_000, "registers")
    const names = [...collectorProcesses(server.pid!).values()].sort()
    // The collector with a wrong password exits with code 78 and is not running now.
    assert.ok(names.includes("prod") && names.includes("solo"), names.join(","))
    assert.ok(names.filter((n) => n === "prod").length === 1 && names.filter((n) => n === "solo").length === 1)
  })

  it("writes the data of each node under DATA_DIR/collectors/<name>/<nodeId>", async () => {
    // The seed can be a replica after other tests failed over, so look for every node directory.
    const root = path.join(dir, "data", "collectors", "prod")
    const withRows = () => (fs.existsSync(root) ? fs.readdirSync(root) : [])
      .filter((nodeId) => /^127-0-0-1-\d+$/.test(nodeId))
      .filter((nodeId) => fs.readdirSync(path.join(root, nodeId)).some((f) => f.startsWith("memory_")))
    const nodeIds = await waitFor(() => (withRows().length === 3 ? withRows() : undefined), 20_000, "memory rows for 3 primaries")
    assert.deepStrictEqual(nodeIds.map((id) => Number(id.split("-").at(-1))).every((p) => bed!.clusterPorts.includes(p)), true)
    assert.strictEqual(fs.statSync(root).mode & 0o777, 0o700)
    const solo = path.join(dir, "data", "collectors", "solo", `127-0-0-1-${bed!.standalonePort}`)
    await waitFor(() => fs.existsSync(solo) && fs.readdirSync(solo).some((f) => f.startsWith("memory_")), 20_000, "standalone rows")
  })

  it("puts the collector with a wrong password in error, with one line, and does not restart it fast", async () => {
    await waitFor(() => output.includes("Collector wrong is in error"), 20_000, "error state")
    await sleep(5000)
    const errorLines = output.split("\n").filter((line) => line.includes("Collector wrong is in error"))
    assert.strictEqual(errorLines.length, 1)
    assert.ok(errorLines[0].includes("failed AUTH"))
    assert.ok(!output.includes("not-the-password"))
    assert.ok(!output.includes(bed!.collectorPassword))
  })

  it("gives no collector process the password of another collector, and leaves OTel to the server env", () => {
    const processes = collectorProcesses(server.pid!)
    assert.ok(processes.size >= 2, `collector processes: ${processes.size}`)
    for (const [pid, name] of processes) {
      const env = execFileSync("ps", ["eww", "-o", "command=", "-p", String(pid)], { encoding: "utf8" })
      assert.ok(!env.includes("WRONG_COLLECTOR_PASSWORD="), name)
      assert.ok(!env.includes("SOLO_COLLECTOR_PASSWORD="), name)
      assert.ok(env.includes("METRICS_OTEL_ENABLED=true"), name)
    }
  })

  it("starts no collector process for user connects", async () => {
    const before = collectorProcesses(server.pid!).size
    const sockets: WebSocket[] = []
    const connect = (connectionDetails: Record<string, unknown>) => new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`, { origin: `http://127.0.0.1:${port}` })
      sockets.push(ws)
      const connectionId = buildConnectionId(String(connectionDetails.host), String(connectionDetails.port), 0)
      ws.on("open", () => ws.send(JSON.stringify({ type: "valkeyConnection/connectPending", payload: { connectionId, connectionDetails } })))
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString())
        if (msg.type?.endsWith("ConnectFulfilled")) resolve(msg.type)
        if (msg.type === "valkeyConnection/connectRejected") reject(new Error(msg.payload?.errorMessage))
      })
      ws.on("error", reject)
    })
    const user = { username: "alice", password: bed!.userPassword, tls: false, verifyTlsCertificate: false, endpointType: "node", db: 0 }
    try {
      const types = await Promise.all([
        connect({ ...user, host: "127.0.0.1", port: String(bed!.clusterPorts[0]) }),
        connect({ ...user, host: "127.0.0.1", port: String(bed!.clusterPorts[1]) }),
        connect({ ...user, host: "127.0.0.1", port: String(bed!.standalonePort) }),
      ])
      assert.strictEqual(types.length, 3)
      await sleep(3000)
      assert.strictEqual(collectorProcesses(server.pid!).size, before, "the same collector processes after 3 user connects")
      assert.ok(!output.includes("Starting metrics server"), "no per-user collector")
    } finally {
      sockets.forEach((ws) => ws.close())
    }
  })

  it("restarts a collector process that is killed", async () => {
    const before = [...collectorProcesses(server.pid!).entries()].find(([, name]) => name === "prod")![0]
    process.kill(before, "SIGKILL")
    const after = await waitFor(() => {
      const pid = [...collectorProcesses(server.pid!).entries()].find(([, name]) => name === "prod")?.[0]
      return pid && pid !== before ? pid : undefined
    }, 10_000, "a new prod process")
    assert.notStrictEqual(after, before)
    await waitFor(() => output.split("Collector prod registered").length >= 3, 20_000, "the new process registers")
  })
})
