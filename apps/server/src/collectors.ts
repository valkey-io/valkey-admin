/**
 * Start the configured collectors at server start-up.
 *
 * The server reads the collector file once, starts one collector process for
 * each entry, and connects their register and ping requests to the
 * supervisor. A collector file that is not valid stops the server with a
 * message that names the file, the entry and the field.
 *
 * No data action reads from these collectors yet. Until the switch to the
 * configured collectors, the per-user collectors keep serving the pages, and
 * the configured collectors run with OTel export off, so the two do not
 * export the same series.
 */
import path from "node:path"
import { fileURLToPath } from "node:url"
import { DEPLOYMENT_TYPE } from "valkey-common"
import { collectorFetch } from "./actions/utils"
import { setCollectorDeps } from "./cluster-id"
import { CollectorFileError, loadCollectorFile, resolveCollectorFilePath } from "./collector-file"
import {
  collectorPasswordEnvNames,
  createCollectorSupervisor,
  type CollectorSupervisor,
  type CollectorTopology,
  type SupervisorOptions
} from "./collector-supervisor"
import { setCollectorSecretEnv } from "./mcp-process"
import { setCollectorRegistry, setCollectorSecretEnvForUserCollectors } from "./metrics-orchestrator"

let supervisor: CollectorSupervisor | undefined

const isElectron = () => process.env.DEPLOYMENT_MODE === DEPLOYMENT_TYPE.ELECTRON

/** The collector entry script and its base `config.yml`, as for the per-user collectors. */
const collectorPaths = () => {
  const resources = process.env.PROCESS_RESOURCES_PATH ?? ""
  return {
    entryPath: isElectron()
      ? path.join(resources, "server-metrics.js")
      : fileURLToPath(new URL("../../metrics/dist/index.cjs", import.meta.url)),
    baseConfigPath: process.env.CONFIG_PATH
      ?? (isElectron() ? path.join(resources, "config.yml") : fileURLToPath(new URL("../../metrics/config.yml", import.meta.url))),
  }
}

const defaultDataDir = () => process.env.DATA_DIR ?? fileURLToPath(new URL("../data", import.meta.url))

/**
 * Load the collector file and start its collectors. Returns the number of
 * collectors. Throws `CollectorFileError` for a file that is not valid.
 */
export function startConfiguredCollectors(
  serverPort: number,
  { spawn }: { spawn?: SupervisorOptions["spawn"] } = {},
): number {
  const file = resolveCollectorFilePath({ userDataDir: undefined })
  const entries = loadCollectorFile(file)
  // The MCP child and the per-user collectors keep their own variables (the
  // MCP token, the user's VALKEY_* credentials) and lose only the collector
  // passwords. The collector children get the full filter in the supervisor.
  const passwordEnvNames = collectorPasswordEnvNames(entries)
  setCollectorSecretEnv(passwordEnvNames)
  setCollectorSecretEnvForUserCollectors(passwordEnvNames)
  if (entries.length === 0) return 0

  const { entryPath, baseConfigPath } = collectorPaths()
  supervisor = createCollectorSupervisor({ entries, entryPath, baseConfigPath, dataDir: defaultDataDir(), serverPort, spawn })
  supervisor.setTopologyFetch(async (handle) => {
    const res = await collectorFetch({ uri: handle.metricsURI, key: handle.key }, "GET", "/topology")
    if (!res.ok) throw new Error(`status ${res.status}`)
    return await res.json() as CollectorTopology
  })
  const active = supervisor
  setCollectorDeps({
    supervisor: active,
    bind: async (handle, nonce) => {
      // The nonce goes only in the body (design, Access check step 1).
      const res = await collectorFetch({ uri: handle.metricsURI, key: handle.key }, "POST", "/bind", {}, { nonce })
      if (!res.ok) throw new Error(`status ${res.status}`)
      const body = await res.json() as { found?: unknown; users?: unknown }
      const users = Array.isArray(body.users) ? body.users.filter((u): u is string => typeof u === "string") : []
      return { found: body.found === true, users }
    },
  })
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
  setCollectorDeps({ supervisor: undefined, bind: async () => ({ found: false, users: [] }) })
}

/** The supervisor, for the code that reads the configured collectors. */
export const configuredCollectors = () => supervisor

export { CollectorFileError }
