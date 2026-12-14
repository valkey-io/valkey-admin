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
import { CollectorFileError, loadCollectorFile, resolveCollectorFilePath } from "./collector-file"
import { createCollectorSupervisor, secretEnvNames, type CollectorSupervisor, type CollectorTopology } from "./collector-supervisor"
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
export function startConfiguredCollectors(serverPort: number): number {
  const file = resolveCollectorFilePath({ userDataDir: undefined })
  const entries = loadCollectorFile(file)
  // The secret names apply also with no entry, so a later file never leaks one.
  const secrets = secretEnvNames(entries)
  setCollectorSecretEnv(secrets)
  setCollectorSecretEnvForUserCollectors(secrets)
  if (entries.length === 0) return 0

  const { entryPath, baseConfigPath } = collectorPaths()
  supervisor = createCollectorSupervisor({ entries, entryPath, baseConfigPath, dataDir: defaultDataDir(), serverPort })
  supervisor.setTopologyFetch(async (handle) => {
    const res = await collectorFetch({ uri: handle.metricsURI, key: handle.key }, "GET", "/topology")
    if (!res.ok) throw new Error(`status ${res.status}`)
    return await res.json() as CollectorTopology
  })
  const active = supervisor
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
  setCollectorRegistry(undefined)
}

/** The supervisor, for the code that reads the configured collectors. */
export const configuredCollectors = () => supervisor

export { CollectorFileError }
