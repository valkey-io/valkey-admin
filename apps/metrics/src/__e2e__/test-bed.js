import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..")

const parseEnvFile = (file) => Object.fromEntries(
  fs.readFileSync(file, "utf8")
    .split("\n")
    .map((line) => line.match(/^([A-Z0-9_]+)=(.*)$/))
    .filter(Boolean)
    .map(([, name, value]) => [name, value.replace(/^"(.*)"$/, "$1")]),
)

/**
 * The local test bed from `tools/collector-e2e/start.sh`, or `null` when it
 * does not run. A test file skips its tests when this is `null`.
 *
 * Set `COLLECTOR_E2E_REQUIRED=1` to fail in place of a skip.
 */
export const readTestBed = () => {
  const file = path.join(repoRoot, "tools/collector-e2e/.env")
  if (!fs.existsSync(file)) {
    if (process.env.COLLECTOR_E2E_REQUIRED === "1") {
      throw new Error("Start the test bed first: tools/collector-e2e/start.sh")
    }
    return null
  }
  const env = parseEnvFile(file)
  return {
    clusterPorts: env.COLLECTOR_E2E_CLUSTER_PORTS.split(" ").map(Number),
    standalonePort: Number(env.COLLECTOR_E2E_STANDALONE_PORT),
    collectorPassword: env.COLLECTOR_E2E_COLLECTOR_PASSWORD,
    userPassword: env.COLLECTOR_E2E_USER_PASSWORD,
  }
}

/** The latency test bed from `start.sh --latency`, or `null`. */
export const readLatencyTestBed = () => {
  const file = path.join(repoRoot, "tools/collector-e2e/.env.latency")
  if (!fs.existsSync(file)) {
    if (process.env.COLLECTOR_E2E_REQUIRED === "1") {
      throw new Error("Start the latency test bed first: tools/collector-e2e/start.sh --latency 100")
    }
    return null
  }
  const env = parseEnvFile(file)
  return {
    nodePorts: env.COLLECTOR_E2E_LATENCY_NODE_PORTS.split(" ").map(Number),
    proxyPorts: env.COLLECTOR_E2E_LATENCY_PROXY_PORTS.split(" ").map(Number),
    delayMs: Number(env.COLLECTOR_E2E_LATENCY_MS),
    stateDir: env.COLLECTOR_E2E_STATE_DIR,
    collectorPassword: env.COLLECTOR_E2E_COLLECTOR_PASSWORD,
    userPassword: env.COLLECTOR_E2E_USER_PASSWORD,
  }
}
