import { GlideClient, GlideClusterClient, InfoOptions, ServiceType, NodeDiscoveryMode } from "@valkey/valkey-glide"
import { readFileSync } from "node:fs"
import { APP_VERSION, assertIamTransport, deploymentSuffix, mintGcpAccessToken } from "valkey-common"

const clientInfoTag = `valkey-admin-metrics-${deploymentSuffix()}:${APP_VERSION}`

// A collector samples exactly one node, so its client is always node-local. A
// cluster-wide client would route keyless commands (SCAN, CLUSTER SLOT-STATS) to
// an arbitrary node, which breaks per-node sampling.
const warnIfModeConfigured = (cfg = {}) => {
  const configuredMode = process.env.VALKEY_MODE ?? cfg?.valkey?.mode
  if (configuredMode && String(configuredMode).trim().toLowerCase() !== "standalone") {
    console.warn(
      `Ignoring VALKEY_MODE="${configuredMode}": the metrics collector always uses a node-local client.`,
    )
  }
}

export const createValkeyClient = async (cfg = {}) => {
  const addresses = [
    {
      host: process.env.VALKEY_HOST,
      port: Number(process.env.VALKEY_PORT),
    },
  ]
  const useTLS = process.env.VALKEY_TLS === "true"
  const verifyTlsCertificate = process.env.VALKEY_VERIFY_CERT !== "false"
  // Glide's TLS runs in its Rust core, so a custom CA must be passed explicitly
  // via `rootCertificates` (Node's trust store / NODE_EXTRA_CA_CERTS do not apply).
  const caCertPath = process.env.VALKEY_CA_CERT_PATH
  // IAM credentials go only over a verified channel; same rule as the server.
  assertIamTransport({ authType: process.env.VALKEY_AUTH_TYPE, tls: useTLS, verifyTlsCertificate }, caCertPath)
  const credentials =
    process.env.VALKEY_AUTH_TYPE === "iam"
      ? {
        username: process.env.VALKEY_USERNAME,
        iamConfig: {
          clusterName: process.env.VALKEY_REPLICATION_GROUP_ID,
          service: ServiceType.Elasticache,
          region: process.env.VALKEY_AWS_REGION,
        },
      }
      : process.env.VALKEY_AUTH_TYPE === "gcp-iam"
        ? {
          // "default" is the only supported username for GCP IAM authentication
          // https://docs.cloud.google.com/memorystore/docs/valkey/manage-iam-auth#error-messages
          // mintGcpAccessToken rejects non-TLS / unverified transports for this bearer token.
          username: "default",
          password: await mintGcpAccessToken(useTLS, verifyTlsCertificate, caCertPath),
        }
        : process.env.VALKEY_PASSWORD ? {
          username: process.env.VALKEY_USERNAME,
          password: process.env.VALKEY_PASSWORD,
        } : undefined

  const tlsAdvancedConfiguration = !useTLS
    ? undefined
    : process.env.VALKEY_VERIFY_CERT === "false"
      ? { insecure: true }
      : caCertPath
        ? { rootCertificates: readFileSync(caCertPath) }
        : undefined
  const sharedOptions = {
    addresses,
    credentials,
    useTLS,
    clientInfoTag,
    advancedConfiguration: {
      ...(tlsAdvancedConfiguration && { tlsAdvancedConfiguration }),
      connectionTimeout: 30000,
    },
    requestTimeout: 5000,
  }

  warnIfModeConfigured(cfg)
  return GlideClient.createClient({
    ...sharedOptions,
    clientName: "valkey_admin_metrics_standalone_client",
    nodeDiscoveryMode: NodeDiscoveryMode.Static,
  })
}

/** The env of a collector for a cluster or a standalone node. The server sets it. */
export const COLLECTOR_ENV = {
  NAME: "VALKEY_ADMIN_COLLECTOR_NAME",
  SEED_HOST: "VALKEY_ADMIN_COLLECTOR_SEED_HOST",
  SEED_PORT: "VALKEY_ADMIN_COLLECTOR_SEED_PORT",
  AUTH_TYPE: "VALKEY_ADMIN_COLLECTOR_AUTH_TYPE",
  USERNAME: "VALKEY_ADMIN_COLLECTOR_USERNAME",
  PASSWORD: "VALKEY_ADMIN_COLLECTOR_PASSWORD",
  AWS_REGION: "VALKEY_ADMIN_COLLECTOR_AWS_REGION",
  REPLICATION_GROUP_ID: "VALKEY_ADMIN_COLLECTOR_REPLICATION_GROUP_ID",
  TLS: "VALKEY_ADMIN_COLLECTOR_TLS",
  VERIFY_CERT: "VALKEY_ADMIN_COLLECTOR_VERIFY_CERT",
}

// The same rules as the collector file on the server (`collector-file.ts`).
const COLLECTOR_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,62}$/
const HEX40 = /^[0-9a-f]{40}$/
const PORT_PATTERN = /^[1-9][0-9]{0,4}$/
const AUTH_TYPES = new Set(["password", "iam", "gcp-iam"])

const envError = (name, problem) => new Error(`Collector environment: ${name} ${problem}`)

/**
 * Read the collector env, or return `null` when `VALKEY_ADMIN_COLLECTOR_NAME`
 * is not set (the collector then runs for one node, as before). A value that
 * is not valid throws. The message names the variable, never a value.
 */
export const readCollectorEnv = (env) => {
  const name = env[COLLECTOR_ENV.NAME]
  if (name === undefined) return null
  if (!COLLECTOR_NAME_PATTERN.test(name) || HEX40.test(name)) throw envError(COLLECTOR_ENV.NAME, "is not a valid collector name")
  const host = (env[COLLECTOR_ENV.SEED_HOST] ?? "").trim()
  if (host === "") throw envError(COLLECTOR_ENV.SEED_HOST, "is not set")
  const portText = env[COLLECTOR_ENV.SEED_PORT] ?? ""
  if (!PORT_PATTERN.test(portText) || Number(portText) > 65535) throw envError(COLLECTOR_ENV.SEED_PORT, "is not a port from 1 to 65535")
  const type = env[COLLECTOR_ENV.AUTH_TYPE] ?? "password"
  if (!AUTH_TYPES.has(type)) throw envError(COLLECTOR_ENV.AUTH_TYPE, "must be password, iam or gcp-iam")
  const auth = type === "password"
    ? { type, username: env[COLLECTOR_ENV.USERNAME], password: env[COLLECTOR_ENV.PASSWORD] }
    : type === "iam"
      ? {
        type,
        username: env[COLLECTOR_ENV.USERNAME],
        region: env[COLLECTOR_ENV.AWS_REGION],
        replicationGroupId: env[COLLECTOR_ENV.REPLICATION_GROUP_ID],
      }
      : { type }
  return {
    name,
    seed: { host, port: Number(portText) },
    auth,
    tls: { enabled: env[COLLECTOR_ENV.TLS] === "true", verify: env[COLLECTOR_ENV.VERIFY_CERT] !== "false" },
  }
}

const collectorCredentials = async ({ auth, tls }, caCertPath) => {
  if (auth.type === "iam") {
    return {
      username: auth.username,
      iamConfig: { clusterName: auth.replicationGroupId, service: ServiceType.Elasticache, region: auth.region },
    }
  }
  if (auth.type === "gcp-iam") {
    // "default" is the only user name that GCP IAM authentication supports.
    return { username: "default", password: await mintGcpAccessToken(tls.enabled, tls.verify, caCertPath) }
  }
  return auth.password ? { username: auth.username, password: auth.password } : undefined
}

/**
 * Open the client of a collector for a cluster or a standalone node.
 *
 * A static `GlideClient` reads `INFO cluster` from the seed. For a cluster
 * node, that client closes and a `GlideClusterClient` opens. For a standalone
 * node, the static client stays, so it stays on the seed.
 *
 * @returns {Promise<{ client: GlideClient | GlideClusterClient, mode: "cluster" | "standalone" }>}
 */
export const createCollectorClient = async (collector) => {
  const { name, seed, tls } = collector
  const caCertPath = process.env.VALKEY_CA_CERT_PATH
  // IAM credentials go only over a verified channel; same rule as the server.
  assertIamTransport({ authType: collector.auth.type, tls: tls.enabled, verifyTlsCertificate: tls.verify }, caCertPath)
  const tlsAdvancedConfiguration = !tls.enabled
    ? undefined
    : !tls.verify
      ? { insecure: true }
      : caCertPath
        ? { rootCertificates: readFileSync(caCertPath) }
        : undefined
  const options = {
    addresses: [{ host: seed.host, port: seed.port }],
    credentials: await collectorCredentials(collector, caCertPath),
    useTLS: tls.enabled,
    clientInfoTag,
    clientName: `valkey_admin_collector_${name}`,
    requestTimeout: 2000,
    advancedConfiguration: {
      ...(tlsAdvancedConfiguration && { tlsAdvancedConfiguration }),
      connectionTimeout: 30000,
    },
  }

  const seedClient = await GlideClient.createClient({ ...options, nodeDiscoveryMode: NodeDiscoveryMode.Static })
  let clusterEnabled
  try {
    clusterEnabled = /^cluster_enabled:1\s*$/m.test(String(await seedClient.info([InfoOptions.Cluster])))
  } catch (err) {
    seedClient.close()
    throw err
  }
  if (!clusterEnabled) return { client: seedClient, mode: "standalone" }
  seedClient.close()
  return {
    client: await GlideClusterClient.createClient({ ...options, periodicChecks: { duration_in_sec: 10 } }),
    mode: "cluster",
  }
}
