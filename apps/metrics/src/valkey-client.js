import { GlideClient, GlideClusterClient, InfoOptions, ServiceType, NodeDiscoveryMode } from "@valkey/valkey-glide"
import { readFileSync } from "node:fs"
import { APP_VERSION, assertIamTransport, deploymentSuffix, isCollectorName, mintGcpAccessToken } from "valkey-common"

const clientInfoTag = `valkey-admin-metrics-${deploymentSuffix()}:${APP_VERSION}`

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
  if (!isCollectorName(name)) throw envError(COLLECTOR_ENV.NAME, "is not a valid collector name")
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
/**
 * The Glide options of a collector client. `clientName` is the collector
 * name, with `_db<N>` for the client of database N.
 */
const clientOptions = async (collector, databaseId) => {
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
  return {
    addresses: [{ host: seed.host, port: seed.port }],
    credentials: await collectorCredentials(collector, caCertPath),
    useTLS: tls.enabled,
    clientInfoTag,
    clientName: databaseId === undefined ? `valkey_admin_collector_${name}` : `valkey_admin_collector_${name}_db${databaseId}`,
    requestTimeout: 2000,
    ...(databaseId !== undefined && { databaseId }),
    advancedConfiguration: {
      ...(tlsAdvancedConfiguration && { tlsAdvancedConfiguration }),
      connectionTimeout: 30000,
    },
  }
}

const CLUSTER_CHECKS = { periodicChecks: { duration_in_sec: 10 } }

export const createCollectorClient = async (collector) => {
  const options = await clientOptions(collector)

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
  return { client: await GlideClusterClient.createClient({ ...options, ...CLUSTER_CHECKS }), mode: "cluster" }
}

/**
 * Open a collector client for one database other than 0, in the mode of the
 * main client. Glide selects the database on each connection with
 * `databaseId`, so the main client never gets `SELECT`: a `SELECT` stays on
 * that connection, and every other epic would read the wrong database.
 *
 * GCP IAM tokens expire, so the caller registers the new client for the
 * token refresh, as for the main client.
 */
export const createDatabaseClient = async (collector, mode, databaseId) => {
  const options = await clientOptions(collector, databaseId)
  return mode === "cluster"
    ? GlideClusterClient.createClient({ ...options, ...CLUSTER_CHECKS })
    : GlideClient.createClient({ ...options, nodeDiscoveryMode: NodeDiscoveryMode.Static })
}
