/**
 * The environment of each child process that the server starts.
 *
 * Each child gets a copy of the server env with named secrets removed, so
 * the variables that AWS, GCP, Electron, proxies and OTel need pass through.
 *
 * - A collector child loses the user credentials of the old env connection,
 *   the shared orchestrator key, the WebSocket and MCP tokens, and every
 *   collector password variable (`passwordEnv`).
 * - The MCP child keeps its own token and target password. It loses the old
 *   user credentials and every collector password variable.
 *
 * `setCollectorEntries` records the collector password variables of the
 * loaded file. Call it before the server starts any child.
 */
import type { CollectorEntry } from "./collector-file"

/** Variables that no collector child gets. */
export const COLLECTOR_SECRET_ENV = [
  "VALKEY_USERNAME",
  "VALKEY_PASSWORD",
  "ORCHESTRATOR_KEY",
  "ELECTRON_WS_TOKEN",
  "VALKEY_ADMIN_WS_TOKEN",
  "VALKEY_ADMIN_MCP_TOKEN",
  "VALKEY_ADMIN_MCP_PASSWORD",
] as const

/** Variables that the MCP child does not get, in addition to the collector passwords. */
const MCP_SECRET_ENV = ["VALKEY_USERNAME", "VALKEY_PASSWORD"] as const

/** The variables that hold a collector password: each `passwordEnv` of the collector file. */
export const collectorPasswordEnvNames = (entries: CollectorEntry[]): Set<string> => new Set<string>(
  entries.flatMap(({ auth }) => (auth.type === "password" && auth.passwordEnv ? [auth.passwordEnv] : [])),
)

/** The variable names to remove from a collector child env. */
export const secretEnvNames = (entries: CollectorEntry[]): Set<string> => new Set<string>([
  ...COLLECTOR_SECRET_ENV,
  ...collectorPasswordEnvNames(entries),
])

/** A copy of `env` with no variable in `secrets`. */
export const withoutSecrets = (env: NodeJS.ProcessEnv, secrets: ReadonlySet<string>): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(env).filter(([name]) => !secrets.has(name)))

let collectorPasswords: ReadonlySet<string> = new Set()

/** Record the collector password variables of the loaded collector file. */
export const setCollectorEntries = (entries: CollectorEntry[]) => {
  collectorPasswords = collectorPasswordEnvNames(entries)
}

/** The MCP child env: the server env with no old user credential and no collector password. */
export const mcpChildEnv = (env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv =>
  withoutSecrets(env, new Set([...MCP_SECRET_ENV, ...collectorPasswords]))
