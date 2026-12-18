/**
 * The collector supervisor: one collector process for each entry of the
 * collector file.
 *
 * Each child gets the collector name, the seed, the collector account, a new
 * HMAC key and its own data directory. The child env is a copy of the
 * server's env with the named secrets removed, so no child gets the password
 * of another collector, the user credentials, the shared orchestrator key or
 * the WebSocket and MCP tokens.
 *
 * States: `starting` (spawned, not registered yet), `ready` (registered),
 * `error` (failed AUTH, or no password), `stopped`. A child that fails AUTH
 * exits with `AUTH_FAILED_EXIT_CODE`. The supervisor then tries again every
 * 60 s and reads the password source again, so a rotated password works with
 * no restart. A child that exits for another reason restarts with a backoff
 * from 1 s to 60 s. The backoff goes back to 1 s only after a child that
 * answered for `LIVENESS_TIMEOUT_MS` after its register, so a child that
 * registers and then crashes or hangs does not restart once a second. The
 * collector's AUTH never goes through the user failed-AUTH limit. There is
 * one log line for each state change.
 */
import { type ChildProcess, spawn as nodeSpawn, type SpawnOptions } from "node:child_process"
import path from "node:path"
import { COLLECTOR_AUTH_FAILED_EXIT_CODE, EPIC_FIELD_BOUNDS, generateOrchestratorAuthKey } from "valkey-common"
import { readCollectorPassword, type CollectorEntry } from "./collector-file"
import { secretEnvNames, withoutSecrets } from "./child-env"

export { COLLECTOR_SECRET_ENV, collectorPasswordEnvNames, secretEnvNames, withoutSecrets } from "./child-env"

/** The exit code of a collector whose account failed AUTH on the seed (`EX_CONFIG`). */
export const AUTH_FAILED_EXIT_CODE = COLLECTOR_AUTH_FAILED_EXIT_CODE
/** The interval between attempts of a collector in `error`. */
export const AUTH_RETRY_MS = 60_000
const BACKOFF_START_MS = 1_000
const BACKOFF_MAX_MS = 60_000
/** The topology interval when the settings set no `poll_ms`: the default of `config.yml`. */
const DEFAULT_TOPOLOGY_MS = 5_000

/**
 * A ready collector that answers no `GET /topology` for this long is stopped
 * and started again. The server reads the topology at least every
 * `LIVENESS_POLL_MS`, so this is 3 missed reads.
 */
export const LIVENESS_TIMEOUT_MS = 30_000
/** The longest interval between two `GET /topology` reads, so a long `poll_ms` does not trip the liveness check. */
export const LIVENESS_POLL_MS = 10_000
/** A child that does not exit this long after SIGTERM gets SIGKILL. A stopped process ignores SIGTERM. */
export const KILL_GRACE_MS = 5_000

/** The prefix of the register subject of a configured collector. */
export const COLLECTOR_SUBJECT_PREFIX = "collector:"

export type CollectorState = "starting" | "ready" | "error" | "stopped"

/** One node of `GET /topology`. A cluster node has `valkeyNodeId`. A standalone seed has `runId`. */
export type CollectorNode = {
  nodeId: string
  collected: boolean
  host?: string
  port?: number
  valkeyNodeId?: string | null
  runId?: string | null
  /** Why the node has no hot slots (no slot stats, no LFU policy, or standalone), once the collector knows. */
  hotSlotsUnavailable?: string
  [field: string]: unknown
}

export type CollectorTopology = {
  name: string
  mode: "cluster" | "standalone"
  /** How often the collector reads its topology, from its merged settings. */
  intervalMs?: number
  nodes: CollectorNode[]
}

export type CollectorHandle = {
  name: string
  config: CollectorEntry
  state: CollectorState
  /** The loopback URI that the child registered, or "" before it registers. */
  metricsURI: string
  pid: number | undefined
  lastSeen: number
  /** The HMAC key of the current child. */
  key: string
  topology: CollectorTopology | undefined
  /** True after the first register of any child of this collector. */
  everReady: boolean
  /** When the supervisor started this collector the first time (`timers.now()`). */
  firstStartAt: number
  /** When the current child registered (`timers.now()`). Absent before its register. */
  readyAt?: number
}

/**
 * The address where a collector reaches its server. A collector always runs
 * on the server's host, so it calls a loopback address: `[::1]` when the
 * server listens on the IPv6 loopback only, else `127.0.0.1`. `0.0.0.0` and
 * `::` also accept `127.0.0.1`.
 */
const serverLoopbackHost = (bindHost: string | undefined): string =>
  bindHost?.trim() === "::1" || bindHost?.trim() === "[::1]" ? "[::1]" : "127.0.0.1"

/** The env of one collector child. */
export const childEnvFor = ({
  entry, password, key, dataDir, baseConfigPath, serverPort, baseEnv = process.env, secrets,
}: {
  entry: CollectorEntry
  password: string | undefined
  key: string
  dataDir: string
  baseConfigPath: string
  serverPort: number
  baseEnv?: NodeJS.ProcessEnv
  secrets: ReadonlySet<string>
}): NodeJS.ProcessEnv => {
  const { auth } = entry
  return {
    ...withoutSecrets(baseEnv, secrets),
    PORT: "0",
    DATA_DIR: path.join(dataDir, "collectors", entry.name),
    CONFIG_PATH: baseConfigPath,
    SERVER_HOST: serverLoopbackHost(baseEnv.SERVER_BIND_HOST),
    SERVER_PORT: String(serverPort),
    METRICS_BIND_HOST: "127.0.0.1",
    VALKEY_ADMIN_COLLECTOR_NAME: entry.name,
    VALKEY_ADMIN_COLLECTOR_SEED_HOST: entry.seed.host,
    VALKEY_ADMIN_COLLECTOR_SEED_PORT: String(entry.seed.port),
    VALKEY_ADMIN_COLLECTOR_AUTH_TYPE: auth.type,
    VALKEY_ADMIN_COLLECTOR_TLS: String(entry.tls.enabled),
    VALKEY_ADMIN_COLLECTOR_VERIFY_CERT: String(entry.tls.verify),
    ...(auth.type !== "gcp-iam" && auth.username !== undefined && { VALKEY_ADMIN_COLLECTOR_USERNAME: auth.username }),
    ...(password !== undefined && { VALKEY_ADMIN_COLLECTOR_PASSWORD: password }),
    ...(auth.type === "iam" && {
      VALKEY_ADMIN_COLLECTOR_AWS_REGION: auth.region,
      VALKEY_ADMIN_COLLECTOR_REPLICATION_GROUP_ID: auth.replicationGroupId,
    }),
    ...(entry.settings && { VALKEY_ADMIN_COLLECTOR_SETTINGS: JSON.stringify(entry.settings) }),
    // After the copy of the server env, so the child never gets a shared key.
    ORCHESTRATOR_KEY: key,
  }
}

/**
 * The interval of the `/topology` reads: the interval that the collector
 * reports, from its merged settings. Before its first reply, or with a
 * value that is not valid, the shortest `poll_ms` of the entry settings.
 * Never longer than `LIVENESS_POLL_MS`, because each read also proves that
 * the child is alive.
 */
const topologyPollMs = (handle: CollectorHandle): number => {
  const reported = handle.topology?.intervalMs
  const { min, max } = EPIC_FIELD_BOUNDS.poll_ms
  const ms = Number.isInteger(reported) && reported! >= min && reported! <= max
    ? reported!
    : topologyIntervalMs(handle.config)
  return Math.min(ms, LIVENESS_POLL_MS)
}

/**
 * The fields of the collected nodes that an access check depends on. Other
 * fields, such as `lastSeenAt`, change on every read.
 */
const collectedKey = (topology: CollectorTopology | undefined): string => JSON.stringify(
  (topology?.nodes ?? []).filter((n) => n.collected).map((n) => [n.nodeId, n.valkeyNodeId ?? null]).sort(),
)

/** The shortest `poll_ms` of an entry's settings, or the config default. */
const topologyIntervalMs = (entry: CollectorEntry): number => {
  const intervals = Object.entries(entry.settings?.epics ?? {})
    .filter(([name]) => name !== "monitor")
    .map(([, fields]) => (fields as { poll_ms?: number } | undefined)?.poll_ms)
    .filter((ms): ms is number => typeof ms === "number")
  return Math.min(DEFAULT_TOPOLOGY_MS, ...intervals)
}

type Timers = {
  now: () => number
  setTimeout: (fn: () => void, ms: number) => NodeJS.Timeout
  clearTimeout: (id: NodeJS.Timeout) => void
}

type Log = Pick<Console, "info" | "warn" | "error">

export type SupervisorOptions = {
  entries: CollectorEntry[]
  /** The collector entry script. */
  entryPath: string
  baseConfigPath: string
  /** The server's data directory. Each collector writes `<dataDir>/collectors/<name>`. */
  dataDir: string
  serverPort: number
  spawn?: (command: string, args: string[], options: SpawnOptions) => ChildProcess
  timers?: Timers
  log?: Log
}

const realTimers: Timers = {
  now: Date.now,
  setTimeout: (fn, ms) => {
    const id = setTimeout(fn, ms)
    id.unref?.()
    return id
  },
  clearTimeout: (id) => clearTimeout(id),
}

export const createCollectorSupervisor = ({
  entries, entryPath, baseConfigPath, dataDir, serverPort,
  spawn = nodeSpawn, timers = realTimers, log = console,
}: SupervisorOptions) => {
  const secrets = secretEnvNames(entries)
  const handles = new Map<string, CollectorHandle>()
  const children = new Map<string, ChildProcess>()
  const retryTimers = new Map<string, NodeJS.Timeout>()
  const topologyTimers = new Map<string, NodeJS.Timeout>()
  const livenessTimers = new Map<string, NodeJS.Timeout>()
  const backoff = new Map<string, number>()
  /** The reason of the last `error` that was logged, so a repeated failure logs nothing. */
  const loggedError = new Map<string, string>()
  let stopped = false
  let fetchTopology: ((handle: CollectorHandle) => Promise<CollectorTopology>) | undefined
  let onTopologyChange: ((handle: CollectorHandle) => void) | undefined

  const setState = (handle: CollectorHandle, state: CollectorState, reason?: string) => {
    if (state === "error") {
      if (handle.state === "error" && loggedError.get(handle.name) === reason) return
      loggedError.set(handle.name, reason ?? "")
      handle.state = state
      log.warn(`Collector ${handle.name} is in error: ${reason} It tries again every ${AUTH_RETRY_MS / 1000} s.`)
      return
    }
    // A retry from `error` stays in `error` until the child registers.
    if (state === "starting" && handle.state === "error") return
    if (handle.state === state) return
    loggedError.delete(handle.name)
    handle.state = state
    log.info(`Collector ${handle.name} is ${state}`)
  }

  const schedule = (handle: CollectorHandle, ms: number) => {
    const id = timers.setTimeout(() => {
      retryTimers.delete(handle.name)
      launch(handle)
    }, ms)
    retryTimers.set(handle.name, id)
  }

  const launch = (handle: CollectorHandle) => {
    if (stopped) return
    let password: string | undefined
    try {
      password = readCollectorPassword(handle.config.auth)
    } catch (err) {
      setState(handle, "error", `${(err as Error).message}.`)
      schedule(handle, AUTH_RETRY_MS)
      return
    }
    handle.key = generateOrchestratorAuthKey()
    handle.metricsURI = ""
    handle.topology = undefined
    const env = childEnvFor({ entry: handle.config, password, key: handle.key, dataDir, baseConfigPath, serverPort, secrets })
    // The IPC channel carries no message. It closes when the server exits, also
    // on a crash, so the child can stop and not hold its Valkey connections.
    const child = spawn(process.execPath, [entryPath], { env, stdio: ["ignore", "ignore", "pipe", "ipc"] })
    children.set(handle.name, child)
    handle.pid = child.pid
    setState(handle, "starting")

    child.stderr?.on("data", (data: Buffer) => {
      for (const line of data.toString().split("\n").filter(Boolean)) log.error(`[Collector ${handle.name}] ${line}`)
    })
    child.on("error", (err) => {
      log.error(`Collector ${handle.name} could not start: ${err.message}`)
    })
    child.on("exit", (code) => {
      if (children.get(handle.name) !== child) return
      children.delete(handle.name)
      handle.pid = undefined
      handle.metricsURI = ""
      stopTopology(handle.name)
      stopLiveness(handle.name)
      if (stopped) return
      // A child that answered for long enough after its register ran well: the next
      // restart is fast again. `lastSeen` is its last answer, so a child that hangs
      // and is killed by the liveness check does not count its 30 s of silence.
      if (handle.readyAt !== undefined && handle.lastSeen - handle.readyAt >= LIVENESS_TIMEOUT_MS) backoff.delete(handle.name)
      handle.readyAt = undefined
      if (code === AUTH_FAILED_EXIT_CODE) {
        setState(handle, "error", "the collector account failed AUTH on the seed.")
        schedule(handle, AUTH_RETRY_MS)
        return
      }
      const delay = backoff.get(handle.name) ?? BACKOFF_START_MS
      backoff.set(handle.name, Math.min(delay * 2, BACKOFF_MAX_MS))
      setState(handle, "starting")
      schedule(handle, delay)
    })
  }

  const stopLiveness = (name: string) => {
    const id = livenessTimers.get(name)
    if (id) timers.clearTimeout(id)
    livenessTimers.delete(name)
  }

  /**
   * Check that a ready child answers. Each `GET /topology` that succeeds sets
   * `lastSeen`. A child that hangs after its register (a blocked event loop,
   * a stuck process) is stopped, and its exit starts a new child. The handle
   * is not ready meanwhile, so no data request and no access check goes to it.
   */
  const watchLiveness = (handle: CollectorHandle) => {
    stopLiveness(handle.name)
    const child = children.get(handle.name)
    livenessTimers.set(handle.name, timers.setTimeout(() => {
      livenessTimers.delete(handle.name)
      if (stopped || children.get(handle.name) !== child || handle.state !== "ready") return
      if (timers.now() - handle.lastSeen < LIVENESS_TIMEOUT_MS) return watchLiveness(handle)
      log.warn(`Collector ${handle.name} did not answer for ${LIVENESS_TIMEOUT_MS / 1000} s. It is started again.`)
      handle.metricsURI = ""
      stopTopology(handle.name)
      setState(handle, "starting")
      try { child?.kill("SIGTERM") } catch { /* already gone */ }
      livenessTimers.set(handle.name, timers.setTimeout(() => {
        livenessTimers.delete(handle.name)
        if (children.get(handle.name) !== child) return
        try { child?.kill("SIGKILL") } catch { /* already gone */ }
      }, KILL_GRACE_MS))
    }, LIVENESS_TIMEOUT_MS - (timers.now() - handle.lastSeen)))
  }

  const stopTopology = (name: string) => {
    const id = topologyTimers.get(name)
    if (id) timers.clearTimeout(id)
    topologyTimers.delete(name)
  }

  const pollTopology = (handle: CollectorHandle) => {
    if (!fetchTopology || stopped || handle.state !== "ready") return
    const child = children.get(handle.name)
    fetchTopology(handle)
      .then((topology) => {
        if (children.get(handle.name) !== child) return
        handle.lastSeen = timers.now()
        const changed = collectedKey(handle.topology) !== collectedKey(topology)
        handle.topology = topology
        // After the assignment, so the callback reads the new topology.
        if (changed) onTopologyChange?.(handle)
      })
      .catch((err) => log.warn(`Collector ${handle.name}: GET /topology failed: ${(err as Error).message}`))
      .finally(() => {
        if (children.get(handle.name) !== child || handle.state !== "ready") return
        topologyTimers.set(handle.name, timers.setTimeout(() => pollTopology(handle), topologyPollMs(handle)))
      })
  }

  const handleOf = (name: string): CollectorHandle | undefined => handles.get(name)

  return {
    /** Spawn one child for each entry. */
    start() {
      for (const entry of entries) {
        const handle: CollectorHandle = {
          name: entry.name, config: entry, state: "stopped", metricsURI: "", pid: undefined,
          lastSeen: timers.now(), key: "", topology: undefined, everReady: false, firstStartAt: timers.now(),
        }
        handles.set(entry.name, handle)
        launch(handle)
      }
    },

    /** Stop every child, and start no more. */
    stop() {
      stopped = true
      for (const id of retryTimers.values()) timers.clearTimeout(id)
      retryTimers.clear()
      for (const name of [...topologyTimers.keys()]) stopTopology(name)
      for (const name of [...livenessTimers.keys()]) stopLiveness(name)
      for (const [name, child] of children) {
        try { child.kill("SIGTERM") } catch { /* already gone */ }
        const handle = handles.get(name)
        if (handle) handle.pid = undefined
      }
      children.clear()
      for (const handle of handles.values()) {
        handle.metricsURI = ""
        setState(handle, "stopped")
      }
    },

    get: handleOf,

    all: (): CollectorHandle[] => [...handles.values()],

    /** The child of `name` registered at `metricsURI`. Returns false for a collector with no child. */
    onRegister(name: string, metricsURI: string): boolean {
      const handle = handleOf(name)
      if (!handle || !children.has(name)) return false
      handle.metricsURI = metricsURI
      handle.lastSeen = timers.now()
      handle.everReady = true
      handle.readyAt = timers.now()
      setState(handle, "ready")
      stopTopology(name)
      pollTopology(handle)
      watchLiveness(handle)
      return true
    },

    /**
     * Set how the supervisor reads `GET /topology` from a ready child, and
     * the callback for a change of its collected nodes. The callback runs
     * after `handle.topology` holds the new topology.
     */
    setTopologyFetch(
      fetch: (handle: CollectorHandle) => Promise<CollectorTopology>,
      onChange?: (handle: CollectorHandle) => void,
    ) {
      fetchTopology = fetch
      onTopologyChange = onChange
    },
  }
}

export type CollectorSupervisor = ReturnType<typeof createCollectorSupervisor>
