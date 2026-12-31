/**
 * The variables that the server no longer reads for collectors, and the old
 * `DEPLOYMENT_MODE=K8`.
 *
 * Collectors come only from the collector file now. The MCP server still
 * reads `VALKEY_HOST`, `VALKEY_PORT`, `VALKEY_USERNAME`, `VALKEY_PASSWORD`
 * and `VALKEY_TLS` (`apps/mcp/src/config.ts`), so the warning says that only
 * the collector use of these variables is removed.
 */
import { COLLECTORS_FILE_ENV } from "./collector-file"

export const REMOVED_VALKEY_ENV = [
  "VALKEY_HOST",
  "VALKEY_PORT",
  "VALKEY_USERNAME",
  "VALKEY_PASSWORD",
  "VALKEY_DB",
  "VALKEY_TLS",
  "VALKEY_VERIFY_CERT",
  "VALKEY_ENDPOINT_TYPE",
  "VALKEY_AUTH_TYPE",
  "VALKEY_AWS_REGION",
  "VALKEY_REPLICATION_GROUP_ID",
] as const

/** One warning line when a removed variable is set, else undefined. The line names no value. */
export const legacyEnvWarning = (env: NodeJS.ProcessEnv): string | undefined => {
  const set = REMOVED_VALKEY_ENV.filter((name) => (env[name] ?? "") !== "")
  if (set.length === 0) return undefined
  return `${set.join(", ")} ${set.length === 1 ? "is" : "are"} set, but the server no longer starts collectors from them. `
    + `Configure collectors in the collector file (${COLLECTORS_FILE_ENV}). `
    + "Only the collector use is removed: the MCP server still reads VALKEY_HOST, VALKEY_PORT, VALKEY_USERNAME, "
    + "VALKEY_PASSWORD and VALKEY_TLS."
}

/** `DEPLOYMENT_MODE`, with the old name `K8` read as `Web`. */
export const normalizeDeploymentMode = (mode: string | undefined): { mode: string | undefined; warning?: string } => {
  if (mode !== "K8") return { mode }
  return {
    mode: "Web",
    warning: "DEPLOYMENT_MODE=K8 is an old name for Web. The server runs as Web. Set DEPLOYMENT_MODE=Web, "
      + "and set SERVER_BIND_HOST=0.0.0.0 if the server must listen on all interfaces.",
  }
}

/**
 * Read `DEPLOYMENT_MODE=K8` as `Web` in `process.env`, before any module reads
 * the mode, and log the warnings once.
 */
export const applyLegacyEnv = (env: NodeJS.ProcessEnv = process.env, log: Pick<Console, "warn"> = console): void => {
  const { mode, warning } = normalizeDeploymentMode(env.DEPLOYMENT_MODE)
  if (warning) {
    env.DEPLOYMENT_MODE = mode
    log.warn(warning)
  }
  const legacy = legacyEnvWarning(env)
  if (legacy) log.warn(legacy)
}
