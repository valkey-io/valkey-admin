/**
 * Start the configured collectors at server start-up.
 *
 * The server reads the collector file once, starts one collector process for
 * each entry, and connects their register and ping requests to the
 * supervisor. A collector file that is not valid stops the server with a
 * message that names the file, the entry and the field.
 *
 * User connections never start a collector. They read the collector that
 * bound them at connect, after their own access check (`user-collectors.ts`).
 */
import path from "node:path"
import { fileURLToPath } from "node:url"
import { DEPLOYMENT_TYPE } from "valkey-common"
import { collectorFetch } from "./actions/utils"
import { setCollectorDeps } from "./cluster-id"
import { setCollectorEntries } from "./child-env"
import { CollectorFileError, loadCollectorFile, resolveCollectorFilePath, type CollectorEntry } from "./collector-file"
import {
  createCollectorSupervisor,
  type CollectorSupervisor,
  type CollectorTopology,
  type SupervisorOptions
} from "./collector-supervisor"
import { setCollectorRegistry } from "./metrics-orchestrator"
import { accessSessions, setUserCollectorSupervisor } from "./user-collectors"

let supervisor: CollectorSupervisor | undefined

const isElectron = () => process.env.DEPLOYMENT_MODE === DEPLOYMENT_TYPE.ELECTRON

/** The collector entry script and its base `config.yml`. Electron ships them in its resources. */
export const collectorPaths = () => {
  const resources = process.env.PROCESS_RESOURCES_PATH ?? ""
  return {
    entryPath: isElectron()
      ? path.join(resources, "server-metrics.js")
      : fileURLToPath(new URL("../../metrics/dist/index.cjs", import.meta.url)),
    baseConfigPath: process.env.CONFIG_PATH
      ?? (isElectron() ? path.join(resources, "config.yml") : fileURLToPath(new URL("../../metrics/config.yml", import.meta.url))),
  }
}

/** The server's data directory. Each collector writes `<dataDir>/collectors/<name>`. */
export const defaultDataDir = () => process.env.DATA_DIR ?? fileURLToPath(new URL("../data", import.meta.url))

/**
 * Load and check the collector file. Throws `CollectorFileError` for a file
 * that is not valid. Call it before the server listens, so a bad file stops
 * the server before any window or child opens.
 */
export function loadConfiguredCollectors(): LoadedCollectors {
  const file = resolveCollectorFilePath({ userDataDir: undefined })
  const entries = loadCollectorFile(file)
  // The MCP child loses the collector password variables of this file.
  setCollectorEntries(entries)
  return { file, entries }
}

/**
 * Start the collectors of the loaded file. Returns the number of collectors.
 */
type LoadedCollectors = { file: string | undefined; entries: CollectorEntry[] }

export function startConfiguredCollectors(
  serverPort: number,
  { spawn, loaded = loadConfiguredCollectors() }: { spawn?: SupervisorOptions["spawn"]; loaded?: LoadedCollectors } = {},
): number {
  const { file, entries } = loaded
  if (entries.length === 0) return 0

  const { entryPath, baseConfigPath } = collectorPaths()
  supervisor = createCollectorSupervisor({ entries, entryPath, baseConfigPath, dataDir: defaultDataDir(), serverPort, spawn })
  const active = supervisor
  supervisor.setTopologyFetch(async (handle) => {
    const res = await collectorFetch({ uri: handle.metricsURI, key: handle.key }, "GET", "/topology")
    if (!res.ok) throw new Error(`status ${res.status}`)
    const topology = await res.json() as CollectorTopology
    // A changed topology can add a collected node that no verdict covers.
    if (JSON.stringify(handle.topology?.nodes) !== JSON.stringify(topology.nodes)) {
      queueMicrotask(() => {
        accessSessions().onCollectorTopology(handle.name)
          .catch((err) => console.warn(`Collector ${handle.name}: access check after a topology change failed: ${(err as Error).message}`))
      })
    }
    return topology
  })
  setCollectorDeps({
    supervisor: active,
    bind: async (handle, nonce) => {
      // The nonce goes only in the body.
      const res = await collectorFetch({ uri: handle.metricsURI, key: handle.key }, "POST", "/bind", {}, { nonce })
      if (!res.ok) throw new Error(`status ${res.status}`)
      const body = await res.json() as { found?: unknown; users?: unknown }
      const users = Array.isArray(body.users) ? body.users.filter((u): u is string => typeof u === "string") : []
      return { found: body.found === true, users }
    },
  })
  setUserCollectorSupervisor(active)
  setCollectorRegistry({
    keyOf: (name) => active.get(name)?.key || undefined,
    onRegister: (name, uri) => active.onRegister(name, uri),
    onPing: (name) => active.onPing(name),
  })
  supervisor.start()
  console.log(`Started ${entries.length} configured collector${entries.length === 1 ? "" : "s"} from ${file}`)
  return entries.length
}

/** Stop the configured collectors. */
export function stopConfiguredCollectors() {
  supervisor?.stop()
  supervisor = undefined
  setCollectorRegistry(undefined)
  setUserCollectorSupervisor(undefined)
  setCollectorDeps({ supervisor: undefined, bind: async () => ({ found: false, users: [] }) })
}

/** The supervisor, for the code that reads the configured collectors. */
export const configuredCollectors = () => supervisor

export { CollectorFileError }
