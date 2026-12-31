import { afterEach, beforeEach, describe, it, mock } from "node:test"
import assert from "node:assert"
import { EventEmitter } from "node:events"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  AUTH_FAILED_EXIT_CODE,
  AUTH_RETRY_MS,
  COLLECTOR_SECRET_ENV,
  KILL_GRACE_MS,
  LIVENESS_TIMEOUT_MS,
  childEnvFor,
  createCollectorSupervisor,
  secretEnvNames,
  withoutSecrets
} from "../collector-supervisor"
import type { CollectorEntry } from "../collector-file"

const PROD_PASSWORD = "prod-password-secret"
const CACHE_PASSWORD = "cache-password-secret"

class FakeChild extends EventEmitter {
  pid: number
  killed = false
  signals: string[] = []
  stderr = new EventEmitter()
  constructor(pid: number) {
    super()
    this.pid = pid
  }
  kill(signal = "SIGTERM") {
    this.killed = true
    this.signals.push(signal)
    return true
  }
  exit(code: number | null, signal: NodeJS.Signals | null = null) {
    this.emit("exit", code, signal)
  }
}

let dir: string
let passwordFile: string

const entries = (): CollectorEntry[] => [
  {
    name: "prod",
    seed: { host: "valkey-prod.internal", port: 6379 },
    tls: { enabled: false, verify: true },
    auth: { type: "password", username: "va_collector", passwordFile },
    settings: { epics: { memory: { poll_ms: 2000 } } },
  },
  {
    name: "cache",
    seed: { host: "cache.internal", port: 6380 },
    tls: { enabled: false, verify: true },
    auth: { type: "password", username: "va_collector", passwordEnv: "CACHE_COLLECTOR_PASSWORD" },
  },
] as CollectorEntry[]

/** A fake clock: `setTimeout` runs the callbacks when `advance` passes their time. */
const fakeTimers = () => {
  let now = 0
  let nextId = 1
  const pending = new Map<number, { at: number; fn: () => void }>()
  return {
    now: () => now,
    setTimeout: (fn: () => void, ms: number) => {
      const id = nextId++
      pending.set(id, { at: now + ms, fn })
      return id as unknown as NodeJS.Timeout
    },
    clearTimeout: (id: NodeJS.Timeout) => { pending.delete(id as unknown as number) },
    advance: (ms: number) => {
      const until = now + ms
      for (;;) {
        const due = [...pending.entries()].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at)[0]
        if (!due) break
        pending.delete(due[0])
        now = due[1].at
        due[1].fn()
      }
      now = until
    },
    pendingDelays: () => [...pending.values()].map((t) => t.at - now).sort((a, b) => a - b),
  }
}

const setup = (list = entries()) => {
  const timers = fakeTimers()
  const spawned: { name: string; env: NodeJS.ProcessEnv; args: string[]; child: FakeChild; stdio: unknown }[] = []
  const lines: string[] = []
  const log = {
    info: (...args: unknown[]) => { lines.push(args.map(String).join(" ")) },
    warn: (...args: unknown[]) => { lines.push(args.map(String).join(" ")) },
    error: (...args: unknown[]) => { lines.push(args.map(String).join(" ")) },
  }
  let pid = 1000
  const supervisor = createCollectorSupervisor({
    entries: list,
    entryPath: "/app/metrics/dist/index.cjs",
    baseConfigPath: "/app/metrics/config.yml",
    dataDir: "/data",
    serverPort: 8080,
    spawn: (_command, args, options) => {
      const child = new FakeChild(++pid)
      const env = options.env as NodeJS.ProcessEnv
      spawned.push({ name: String(env.VALKEY_ADMIN_COLLECTOR_NAME), env, args, child, stdio: options.stdio })
      return child as unknown as import("node:child_process").ChildProcess
    },
    timers,
    log,
  })
  const last = (name: string) => [...spawned].reverse().find((s) => s.name === name)!
  return { supervisor, timers, spawned, lines, last }
}

describe("collector supervisor", () => {
  const saved = { ...process.env }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "supervisor-"))
    passwordFile = path.join(dir, "prod-password")
    fs.writeFileSync(passwordFile, `${PROD_PASSWORD}\n`)
    process.env.CACHE_COLLECTOR_PASSWORD = CACHE_PASSWORD
    process.env.VALKEY_PASSWORD = "user-env-password"
    process.env.VALKEY_USERNAME = "user-env-name"
    process.env.ORCHESTRATOR_KEY = "shared-orchestrator-key"
    process.env.ELECTRON_WS_TOKEN = "electron-token"
    process.env.VALKEY_ADMIN_WS_TOKEN = "ws-token"
    process.env.VALKEY_ADMIN_MCP_TOKEN = "mcp-token"
    process.env.VALKEY_ADMIN_MCP_PASSWORD = "mcp-password"
    for (const [name, value] of Object.entries({
      AWS_ACCESS_KEY_ID: "AKIA", AWS_WEB_IDENTITY_TOKEN_FILE: "/var/run/token", AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://169.254.170.23/v1",
      GOOGLE_APPLICATION_CREDENTIALS: "/etc/gcp.json", HOME: "/home/app", ELECTRON_RUN_AS_NODE: "1",
      NODE_EXTRA_CA_CERTS: "/etc/ca.pem", HTTPS_PROXY: "http://proxy:3128", NO_PROXY: "localhost", POD_NAME: "app-0",
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://otel:4318",
    })) process.env[name] = value
  })

  afterEach(() => {
    mock.restoreAll()
    process.env = { ...saved }
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it("spawns one child for each entry, with its own key, name, data dir and settings", () => {
    const { supervisor, spawned } = setup()
    supervisor.start()
    assert.deepStrictEqual(spawned.map((s) => s.name), ["prod", "cache"])
    const [prod, cache] = spawned
    assert.strictEqual(prod.env.VALKEY_ADMIN_COLLECTOR_SEED_HOST, "valkey-prod.internal")
    assert.strictEqual(prod.env.VALKEY_ADMIN_COLLECTOR_SEED_PORT, "6379")
    assert.strictEqual(prod.env.VALKEY_ADMIN_COLLECTOR_USERNAME, "va_collector")
    assert.strictEqual(prod.env.VALKEY_ADMIN_COLLECTOR_PASSWORD, PROD_PASSWORD)
    assert.strictEqual(cache.env.VALKEY_ADMIN_COLLECTOR_PASSWORD, CACHE_PASSWORD)
    assert.strictEqual(prod.env.DATA_DIR, path.join("/data", "collectors", "prod"))
    assert.strictEqual(prod.env.CONFIG_PATH, "/app/metrics/config.yml")
    assert.strictEqual(prod.env.PORT, "0")
    assert.strictEqual(prod.env.METRICS_BIND_HOST, "127.0.0.1")
    assert.strictEqual(prod.env.SERVER_PORT, "8080")
    assert.deepStrictEqual(JSON.parse(String(prod.env.VALKEY_ADMIN_COLLECTOR_SETTINGS)), { epics: { memory: { poll_ms: 2000 } } })
    assert.strictEqual(cache.env.VALKEY_ADMIN_COLLECTOR_SETTINGS, undefined)
    assert.match(String(prod.env.ORCHESTRATOR_KEY), /^[0-9a-f]{64}$/)
    assert.notStrictEqual(prod.env.ORCHESTRATOR_KEY, cache.env.ORCHESTRATOR_KEY)
    assert.notStrictEqual(prod.env.ORCHESTRATOR_KEY, "shared-orchestrator-key")
    assert.strictEqual(supervisor.get("prod")?.key, prod.env.ORCHESTRATOR_KEY)
    assert.deepStrictEqual(prod.args, ["/app/metrics/dist/index.cjs"])
  })

  it("starts each collector in the starting state, and marks it ready when it registers", () => {
    const { supervisor, last } = setup()
    supervisor.start()
    assert.strictEqual(supervisor.get("prod")?.state, "starting")
    supervisor.onRegister("prod", "http://127.0.0.1:41000")
    const handle = supervisor.get("prod")!
    assert.strictEqual(handle.state, "ready")
    assert.strictEqual(handle.metricsURI, "http://127.0.0.1:41000")
    assert.strictEqual(handle.pid, last("prod").child.pid)
    assert.strictEqual(supervisor.get("__proto__"), undefined)
    assert.strictEqual(supervisor.get("constructor"), undefined)
  })

  it("gives no child a password of another collector, the user credentials, the orchestrator key or the tokens", () => {
    const { supervisor, spawned } = setup()
    supervisor.start()
    for (const { name, env } of spawned) {
      const values = Object.values(env).map(String)
      const own = name === "prod" ? PROD_PASSWORD : CACHE_PASSWORD
      const other = name === "prod" ? CACHE_PASSWORD : PROD_PASSWORD
      assert.ok(!values.includes(other), `${name} has the other collector's password`)
      assert.strictEqual(values.filter((v) => v === own).length, 1, `${name} has its own password once`)
      for (const secret of ["VALKEY_PASSWORD", "VALKEY_USERNAME", "ELECTRON_WS_TOKEN", "VALKEY_ADMIN_WS_TOKEN",
        "VALKEY_ADMIN_MCP_TOKEN", "VALKEY_ADMIN_MCP_PASSWORD", "CACHE_COLLECTOR_PASSWORD"]) {
        assert.strictEqual(env[secret], undefined, `${name} has ${secret}`)
      }
      assert.ok(!values.includes("shared-orchestrator-key"))
    }
  })

  it("keeps the variables that AWS, GCP, Electron, proxies and OTel need", () => {
    const { supervisor, spawned } = setup()
    supervisor.start()
    for (const name of ["AWS_ACCESS_KEY_ID", "AWS_WEB_IDENTITY_TOKEN_FILE", "AWS_CONTAINER_CREDENTIALS_FULL_URI",
      "GOOGLE_APPLICATION_CREDENTIALS", "HOME", "ELECTRON_RUN_AS_NODE", "NODE_EXTRA_CA_CERTS", "HTTPS_PROXY", "NO_PROXY",
      "POD_NAME", "OTEL_EXPORTER_OTLP_ENDPOINT"]) {
      assert.strictEqual(spawned[0].env[name], process.env[name], name)
    }
  })

  it("gives each child an IPC channel, so a child can see that the server is gone", () => {
    const { supervisor, spawned } = setup()
    supervisor.start()
    for (const { stdio } of spawned) {
      assert.ok(Array.isArray(stdio) && stdio.includes("ipc"), `stdio ${JSON.stringify(stdio)}`)
    }
  })

  it("puts no secret in the child arguments, and never logs the env", () => {
    const { supervisor, spawned, lines } = setup()
    supervisor.start()
    supervisor.onRegister("prod", "http://127.0.0.1:41000")
    spawned[0].child.exit(1)
    const text = [...lines, ...spawned.flatMap((s) => s.args)].join("\n")
    for (const secret of [PROD_PASSWORD, CACHE_PASSWORD, spawned[0].env.ORCHESTRATOR_KEY!, "user-env-password", "mcp-token"]) {
      assert.ok(!text.includes(secret), `the log or the arguments hold ${secret}`)
    }
  })

  it("restarts a child that exits, with a backoff from 1 s to 60 s, and a new key each time", () => {
    const { supervisor, timers, spawned, last } = setup()
    supervisor.start()
    const keys = new Set<string>()
    const delays: number[] = []
    for (let i = 0; i < 9; i++) {
      keys.add(String(last("prod").env.ORCHESTRATOR_KEY))
      last("prod").child.exit(1)
      assert.strictEqual(supervisor.get("prod")?.state, "starting")
      delays.push(timers.pendingDelays()[0])
      timers.advance(delays.at(-1)!)
    }
    assert.deepStrictEqual(delays, [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000])
    assert.strictEqual(spawned.filter((s) => s.name === "prod").length, 10)
    assert.strictEqual(keys.size, 9)
    assert.notStrictEqual(supervisor.get("prod")?.key, [...keys][0])
  })

  it("resets the backoff after a child answered for LIVENESS_TIMEOUT_MS after its register", async () => {
    const { supervisor, timers, last } = setup()
    supervisor.setTopologyFetch(async () => ({ name: "prod", mode: "cluster", nodes: [] }))
    supervisor.start()
    last("prod").child.exit(1)
    timers.advance(1000)
    last("prod").child.exit(1)
    assert.strictEqual(timers.pendingDelays()[0], 2000)
    timers.advance(2000)
    supervisor.onRegister("prod", "http://127.0.0.1:41000")
    // The topology reads answer, so lastSeen moves with the clock.
    for (let t = 0; t < LIVENESS_TIMEOUT_MS; t += 5000) {
      timers.advance(5000)
      await new Promise((resolve) => setImmediate(resolve))
    }
    last("prod").child.exit(1)
    assert.strictEqual(timers.pendingDelays()[0], 1000)
  })

  it("keeps the backoff growing for a child that registers and then crashes", () => {
    const { supervisor, timers, last } = setup()
    supervisor.start()
    const delays: number[] = []
    for (let i = 0; i < 8; i++) {
      supervisor.onRegister("prod", "http://127.0.0.1:41000")
      timers.advance(500)
      last("prod").child.exit(1)
      delays.push(timers.pendingDelays()[0])
      timers.advance(delays.at(-1)!)
    }
    assert.deepStrictEqual(delays, [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000])
  })

  it("keeps the backoff for a child that registers, hangs and is killed by the liveness check", () => {
    const { supervisor, timers, last } = setup()
    supervisor.start()
    last("prod").child.exit(1)
    timers.advance(1000)
    supervisor.onRegister("prod", "http://127.0.0.1:41000")
    // No topology read answers: the liveness check sends SIGTERM after 30 s.
    timers.advance(LIVENESS_TIMEOUT_MS)
    assert.deepStrictEqual(last("prod").child.signals, ["SIGTERM"])
    last("prod").child.exit(null, "SIGTERM")
    assert.strictEqual(timers.pendingDelays()[0], 2000)
  })

  it("never goes through the user failed-AUTH limit: it imports no limiter and no Valkey client", () => {
    const source = fs.readFileSync(path.join(import.meta.dirname, "..", "collector-supervisor.ts"), "utf8")
    const imports = source.split("\n").filter((line) => /^import /.test(line)).join("\n")
    assert.doesNotMatch(imports, /auth-limiter|withAuthLimit|valkey-glide|iovalkey|valkey-client|auth-probe/)
  })

  it("moves to error on a failed AUTH, and tries again every 60 s with the password read again", () => {
    const { supervisor, timers, spawned, last } = setup()
    supervisor.start()
    last("prod").child.exit(AUTH_FAILED_EXIT_CODE)
    assert.strictEqual(supervisor.get("prod")?.state, "error")
    assert.deepStrictEqual(timers.pendingDelays(), [AUTH_RETRY_MS])
    assert.strictEqual(AUTH_RETRY_MS, 60_000)

    fs.writeFileSync(passwordFile, "rotated-password\n")
    timers.advance(59_999)
    assert.strictEqual(spawned.filter((s) => s.name === "prod").length, 1)
    timers.advance(1)
    assert.strictEqual(spawned.filter((s) => s.name === "prod").length, 2)
    assert.strictEqual(last("prod").env.VALKEY_ADMIN_COLLECTOR_PASSWORD, "rotated-password")
    assert.strictEqual(supervisor.get("prod")?.state, "error")

    last("prod").child.exit(AUTH_FAILED_EXIT_CODE)
    assert.deepStrictEqual(timers.pendingDelays(), [AUTH_RETRY_MS])
    timers.advance(AUTH_RETRY_MS)
    supervisor.onRegister("prod", "http://127.0.0.1:41000")
    assert.strictEqual(supervisor.get("prod")?.state, "ready")
  })

  it("moves to error when the password source cannot be read, and tries again in 60 s", () => {
    delete process.env.CACHE_COLLECTOR_PASSWORD
    const { supervisor, timers, spawned, lines } = setup()
    supervisor.start()
    assert.deepStrictEqual(spawned.map((s) => s.name), ["prod"])
    assert.strictEqual(supervisor.get("cache")?.state, "error")
    assert.ok(lines.some((l) => l.includes("cache") && l.includes("CACHE_COLLECTOR_PASSWORD")))
    process.env.CACHE_COLLECTOR_PASSWORD = CACHE_PASSWORD
    timers.advance(AUTH_RETRY_MS)
    assert.deepStrictEqual(spawned.map((s) => s.name), ["prod", "cache"])
  })

  it("logs one line for each state change, not one for each attempt", () => {
    const { supervisor, timers, lines, last } = setup([entries()[0]])
    supervisor.start()
    supervisor.onRegister("prod", "http://127.0.0.1:41000")
    last("prod").child.exit(AUTH_FAILED_EXIT_CODE)
    for (let i = 0; i < 3; i++) {
      timers.advance(AUTH_RETRY_MS)
      last("prod").child.exit(AUTH_FAILED_EXIT_CODE)
    }
    const changes = lines.filter((l) => l.includes("Collector prod"))
    assert.deepStrictEqual(changes.map((l) => l.replace(/^.*Collector prod /, "")), [
      "is starting",
      "is ready",
      "is in error: the collector account failed AUTH on the seed. It tries again every 60 s.",
    ])
  })

  it("ignores a register for an unknown collector", () => {
    const { supervisor } = setup()
    supervisor.start()
    assert.strictEqual(supervisor.onRegister("nope", "http://127.0.0.1:1"), false)
    assert.strictEqual(supervisor.onRegister("__proto__", "http://127.0.0.1:1"), false)
  })

  /** A topology fetch that answers while `alive` is true, and fails after. */
  const liveFetch = (supervisor: ReturnType<typeof setup>["supervisor"]) => {
    const state = { alive: true, calls: 0 }
    supervisor.setTopologyFetch(async (handle) => {
      state.calls += 1
      if (!state.alive) throw new Error("fetch failed")
      return { name: handle.name, mode: "cluster", nodes: [{ nodeId: "10-0-0-1-7001", collected: true }] }
    })
    return state
  }

  /** Let the promise callbacks of the fake fetch run. */
  const flush = () => new Promise((resolve) => setImmediate(resolve))

  /** Advance the fake clock in steps, so each topology read can settle. */
  const run = async (timers: ReturnType<typeof setup>["timers"], ms: number, step = 1000) => {
    for (let done = 0; done < ms; done += step) {
      timers.advance(Math.min(step, ms - done))
      await flush()
    }
  }

  it("counts each topology reply as a sign of life", async () => {
    const { supervisor, timers } = setup([entries()[0]])
    liveFetch(supervisor)
    supervisor.start()
    supervisor.onRegister("prod", "http://127.0.0.1:41000")
    await flush()
    await run(timers, 4000)
    assert.ok(supervisor.get("prod")!.lastSeen >= 2000, String(supervisor.get("prod")!.lastSeen))
  })

  it("restarts a ready child whose topology reads fail for 30 s, with one log line", async () => {
    const { supervisor, timers, spawned, lines, last } = setup([entries()[0]])
    const fetch = liveFetch(supervisor)
    supervisor.start()
    supervisor.onRegister("prod", "http://127.0.0.1:41000")
    const first = last("prod").child
    await flush()
    // Replies in time keep the child.
    await run(timers, 40_000)
    assert.strictEqual(first.killed, false)
    assert.strictEqual(supervisor.get("prod")?.state, "ready")
    // No reply for 30 s: the child is stopped and its handle is not ready.
    fetch.alive = false
    await run(timers, LIVENESS_TIMEOUT_MS + 2000)
    assert.strictEqual(first.killed, true)
    assert.strictEqual(supervisor.get("prod")?.state, "starting")
    assert.strictEqual(supervisor.get("prod")?.metricsURI, "")
    assert.strictEqual(lines.filter((l) => l.includes("Collector prod did not answer for 30 s")).length, 1, lines.join("\n"))
    // The exit of the stopped child starts a new one.
    first.exit(null, "SIGTERM")
    timers.advance(1000)
    assert.strictEqual(spawned.length, 2)
    assert.notStrictEqual(last("prod").child, first)
    assert.deepStrictEqual(first.signals, ["SIGTERM"], "a child that exits after SIGTERM gets no SIGKILL")
  })

  it("keeps a child whose reads fail for less than 30 s", async () => {
    const { supervisor, timers, last } = setup([entries()[0]])
    const fetch = liveFetch(supervisor)
    supervisor.start()
    supervisor.onRegister("prod", "http://127.0.0.1:41000")
    await flush()
    fetch.alive = false
    await run(timers, 25_000)
    fetch.alive = true
    await run(timers, 20_000)
    assert.strictEqual(last("prod").child.killed, false)
  })

  it("reads the topology at least every 10 s, also with a long poll_ms, so liveness holds", async () => {
    const slow = { ...entries()[0], settings: { epics: { memory: { poll_ms: 3_600_000 }, cpu: { poll_ms: 3_600_000 } } } } as CollectorEntry
    const { supervisor, timers, last } = setup([slow])
    const fetch = liveFetch(supervisor)
    supervisor.setTopologyFetch(async (handle) => {
      fetch.calls += 1
      return { name: handle.name, mode: "cluster", intervalMs: 3_600_000, nodes: [] }
    })
    supervisor.start()
    supervisor.onRegister("prod", "http://127.0.0.1:41000")
    await flush()
    await run(timers, 60_000)
    assert.ok(fetch.calls >= 6, `topology reads in 60 s: ${fetch.calls}`)
    assert.strictEqual(last("prod").child.killed, false)
  })

  it("kills a hung child that does not exit after SIGTERM, and starts a new one", async () => {
    const { supervisor, timers, spawned, last } = setup([entries()[0]])
    const fetch = liveFetch(supervisor)
    fetch.alive = false
    supervisor.start()
    supervisor.onRegister("prod", "http://127.0.0.1:41000")
    const hung = last("prod").child
    await run(timers, LIVENESS_TIMEOUT_MS + 1000)
    assert.deepStrictEqual(hung.signals, ["SIGTERM"])
    // A stopped process does not act on SIGTERM.
    timers.advance(KILL_GRACE_MS + 1)
    assert.deepStrictEqual(hung.signals, ["SIGTERM", "SIGKILL"])
    hung.exit(null, "SIGKILL")
    timers.advance(1000)
    assert.strictEqual(spawned.length, 2)
  })

  it("does not check the liveness of a child that is not ready", () => {
    const { supervisor, timers } = setup([entries()[0]])
    supervisor.start()
    timers.advance(LIVENESS_TIMEOUT_MS * 3)
    assert.strictEqual(supervisor.get("prod")?.state, "starting")
  })

  it("stops every child and starts no more after stop", () => {
    const { supervisor, timers, spawned, last } = setup()
    supervisor.start()
    last("prod").child.exit(1)
    supervisor.stop()
    for (const { child } of spawned) if (child.listenerCount("exit") > 0) assert.ok(child.killed || child === spawned[0].child)
    assert.ok(last("cache").child.killed)
    timers.advance(120_000)
    assert.strictEqual(spawned.length, 2)
    assert.strictEqual(supervisor.get("prod")?.state, "stopped")
  })

  it("logs one line for each collector that stop() stops", () => {
    const { supervisor, lines } = setup()
    supervisor.start()
    supervisor.onRegister("prod", "http://127.0.0.1:41000")
    lines.length = 0
    supervisor.stop()
    assert.deepStrictEqual(lines.filter((l) => /^Collector \w+ is stopped$/.test(l)).sort(), ["Collector cache is stopped", "Collector prod is stopped"])
  })

  it("calls the change callback once for each change of the collected nodes, after the new topology is set", async () => {
    const { supervisor, timers } = setup([entries()[0]])
    const node = (nodeId: string, valkeyNodeId: string, lastSeenAt: number, collected = true) =>
      ({ nodeId, valkeyNodeId, lastSeenAt, collected })
    let tick = 0
    let nodes = () => [node("10-0-0-1-7001", "a".repeat(40), tick)]
    const seen: string[][] = []
    supervisor.setTopologyFetch(async (handle) => {
      tick += 1
      return { name: handle.name, mode: "cluster", nodes: nodes() }
    }, (handle) => { seen.push(handle.topology!.nodes.filter((n) => n.collected).map((n) => n.nodeId)) })
    supervisor.start()
    supervisor.onRegister("prod", "http://127.0.0.1:41000")
    await new Promise((r) => setImmediate(r))
    // The first topology is a change from none.
    assert.deepStrictEqual(seen, [["10-0-0-1-7001"]])
    // The same nodes with a new lastSeenAt: no call.
    for (let i = 0; i < 3; i++) {
      timers.advance(2000)
      await new Promise((r) => setImmediate(r))
    }
    assert.strictEqual(seen.length, 1)
    // A new collected node: one call, and it sees the new node.
    nodes = () => [node("10-0-0-1-7001", "a".repeat(40), tick), node("10-0-0-2-7002", "b".repeat(40), tick)]
    timers.advance(2000)
    await new Promise((r) => setImmediate(r))
    assert.deepStrictEqual(seen.at(-1), ["10-0-0-1-7001", "10-0-0-2-7002"])
    // A replica that is not collected changes nothing.
    nodes = () => [node("10-0-0-1-7001", "a".repeat(40), tick), node("10-0-0-2-7002", "b".repeat(40), tick),
      node("10-0-0-3-7003", "c".repeat(40), tick, false)]
    timers.advance(2000)
    await new Promise((r) => setImmediate(r))
    assert.strictEqual(seen.length, 2)
    // A node that is no longer collected is a change.
    nodes = () => [node("10-0-0-1-7001", "a".repeat(40), tick), node("10-0-0-2-7002", "b".repeat(40), tick, false)]
    timers.advance(2000)
    await new Promise((r) => setImmediate(r))
    assert.deepStrictEqual(seen.at(-1), ["10-0-0-1-7001"])
    supervisor.stop()
  })

  it("reads the topology again on the interval that the collector reports", async () => {
    const { supervisor, timers } = setup([entries()[0]])
    const fetched: string[] = []
    // The entry settings give 2000 ms, and the collector reports 7000 ms.
    supervisor.setTopologyFetch(async (handle) => {
      fetched.push(handle.name)
      return { name: handle.name, mode: "cluster", intervalMs: 7000, nodes: [{ nodeId: "10-0-0-1-7001", collected: true }] }
    })
    supervisor.start()
    supervisor.onRegister("prod", "http://127.0.0.1:41000")
    await new Promise((r) => setImmediate(r))
    timers.advance(6999)
    assert.strictEqual(fetched.length, 1)
    timers.advance(1)
    assert.strictEqual(fetched.length, 2)
    supervisor.stop()
  })

  it("reads the topology of a ready collector on the shortest poll interval", async () => {
    const { supervisor, timers } = setup([entries()[0]])
    const fetched: string[] = []
    supervisor.setTopologyFetch(async (handle) => {
      fetched.push(handle.name)
      return { name: handle.name, mode: "cluster", nodes: [{ nodeId: "10-0-0-1-7001", collected: true }] }
    })
    supervisor.start()
    supervisor.onRegister("prod", "http://127.0.0.1:41000")
    await new Promise((r) => setImmediate(r))
    assert.deepStrictEqual(supervisor.get("prod")?.topology?.nodes.map((n: { nodeId: string }) => n.nodeId), ["10-0-0-1-7001"])
    timers.advance(1999)
    assert.strictEqual(fetched.length, 1)
    timers.advance(1)
    assert.strictEqual(fetched.length, 2)
    supervisor.stop()
  })
})

describe("secret env names", () => {
  afterEach(() => mock.restoreAll())

  it("names the user credentials, the tokens, the orchestrator key and every passwordEnv", () => {
    const names = secretEnvNames(entries())
    for (const name of [...COLLECTOR_SECRET_ENV, "CACHE_COLLECTOR_PASSWORD"]) assert.ok(names.has(name), name)
    for (const name of ["VALKEY_USERNAME", "VALKEY_PASSWORD", "ORCHESTRATOR_KEY", "ELECTRON_WS_TOKEN",
      "VALKEY_ADMIN_WS_TOKEN", "VALKEY_ADMIN_MCP_TOKEN", "VALKEY_ADMIN_MCP_PASSWORD"]) assert.ok(names.has(name), name)
  })

  it("removes them from a copy of the env and keeps the rest", () => {
    const env = { VALKEY_PASSWORD: "a", CACHE_COLLECTOR_PASSWORD: "b", HOME: "/h", AWS_ACCESS_KEY_ID: "k" }
    assert.deepStrictEqual(withoutSecrets(env, secretEnvNames(entries())), { HOME: "/h", AWS_ACCESS_KEY_ID: "k" })
    assert.strictEqual(env.VALKEY_PASSWORD, "a")
  })

  it("passes the OTel settings of the server env to the child", () => {
    const env = childEnvFor({
      entry: entries()[0], password: "pw", key: "k".repeat(64), dataDir: "/data", baseConfigPath: "/c.yml",
      serverPort: 8080, baseEnv: { METRICS_OTEL_ENABLED: "true", OTEL_EXPORTER_OTLP_ENDPOINT: "http://otel:4318" }, secrets: new Set(),
    })
    assert.strictEqual(env.METRICS_OTEL_ENABLED, "true")
    assert.strictEqual(env.OTEL_EXPORTER_OTLP_ENDPOINT, "http://otel:4318")
  })

  it("gives the child the loopback address of the server, not the operator's SERVER_HOST", () => {
    const envFor = (baseEnv: NodeJS.ProcessEnv) => childEnvFor({
      entry: entries()[1], password: "pw", key: "k".repeat(64), dataDir: "/data", baseConfigPath: "/c.yml",
      serverPort: 8080, baseEnv, secrets: secretEnvNames(entries()),
    })
    assert.strictEqual(envFor({}).SERVER_HOST, "127.0.0.1")
    assert.strictEqual(envFor({ SERVER_HOST: "valkey-admin-app.valkey.svc" }).SERVER_HOST, "127.0.0.1")
    assert.strictEqual(envFor({ SERVER_BIND_HOST: "0.0.0.0" }).SERVER_HOST, "127.0.0.1")
    // A server that listens on the IPv6 loopback only is reached at [::1].
    assert.strictEqual(envFor({ SERVER_BIND_HOST: "::1" }).SERVER_HOST, "[::1]")
  })

  it("builds a child env from the filtered env plus the collector variables", () => {
    const env = childEnvFor({
      entry: entries()[1], password: "pw", key: "k".repeat(64), dataDir: "/data", baseConfigPath: "/c.yml",
      serverPort: 8080, baseEnv: { VALKEY_PASSWORD: "x", CACHE_COLLECTOR_PASSWORD: "y", PATH: "/bin" }, secrets: secretEnvNames(entries()),
    })
    assert.strictEqual(env.PATH, "/bin")
    assert.strictEqual(env.VALKEY_PASSWORD, undefined)
    assert.strictEqual(env.CACHE_COLLECTOR_PASSWORD, undefined)
    assert.strictEqual(env.VALKEY_ADMIN_COLLECTOR_PASSWORD, "pw")
    assert.strictEqual(env.VALKEY_ADMIN_COLLECTOR_AUTH_TYPE, "password")
  })
})
