/**
 * Metrics orchestration boundary.
 *
 * Two id-spaces flow through this module:
 *   - Connection_Identifier `<host>-<port>-db<N>` — keys of the `clients` map.
 *   - Metrics-node-id       `<host>-<port>`       — keys of `metricsServerMap`
 *                                                   and `clusterNodesRegistry[clusterId]`.
 *
 * The relationship is N:1 (many Connection_Identifiers per metrics-node-id):
 * a metrics process is one OS process per Valkey node, and the data it
 * collects (INFO, MEMORY STATS, MONITOR, COMMANDLOG) is server-global, not
 * db-scoped. Use `toNodeId` at every boundary; never use the metrics
 * map directly with a Connection_Identifier.
 */
import { GlideClient, GlideClusterClient, ConnectionError, ServiceType } from "@valkey/valkey-glide"
import { ChildProcess, spawn, type SpawnOptions } from "child_process"
import fs from "node:fs"
import { fileURLToPath } from "url"
import { Router, type Request, type Response } from "express"
import path from "path"
import {
  DEPLOYMENT_TYPE,
  ORCHESTRATOR_AUTH_DOMAIN,
  ORCHESTRATOR_AUTH_HEADER,
  ORCHESTRATOR_AUTH_KEY_ENV,
  ORCHESTRATOR_AUTH_WINDOW_ENV,
  generateOrchestratorAuthKey,
  isNodeId,
  resolveOrchestratorAuthWindowMs,
  sanitizeUrl,
  toNodeId,
  verifyOrchestratorAuthCredential,
  assertIamTransport,
  mintGcpAccessToken,
  normalizeEndpoint,
  registerGcpTokenRefresh
} from "valkey-common"
import { discoverCluster, belongsToCluster } from "./connection"
import { COLLECTOR_NAME_PATTERN } from "./collector-file"
import { COLLECTOR_SUBJECT_PREFIX } from "./collector-supervisor"
import { ConnectionDetails } from "./actions/connection"
import { createOrchestratorValkeyClient } from "./valkey-client"
import {
  allOwnerStates,
  encodeOwnerDir,
  getEnvOwnerState,
  registerEnvOwner,
  type OwnerState
} from "./owner"

// Assumes nodeId is unique among all clusters
export type MetricsServerMap = Map<string,
  {
    metricsURI: string;
    pid: number | undefined;
    lastSeen: number;
  }
>

export type NodeInfo = {
  /** The Valkey node id (40 hex), when it came from `CLUSTER SLOTS`. */
  id?: string;
  host: string;
  port: number | string;
  username?: string;
  password?: string;
  tls: boolean;
  verifyTlsCertificate: boolean;
  caCertPath?: string;
  replicas?: { id: string; host: string; port: number }[];
  authType?: "password" | "iam" | "gcp-iam";
  awsRegion?: string;
  awsReplicationGroupId?: string;
}

export type ClusterNodeMap = Record<string, NodeInfo>;

// The module-level maps are the env owner's state: the identity configured
// through VALKEY_* environment variables. The preconfigured and Kubernetes
// paths use them. User connections use their own owner's state.
const envState = getEnvOwnerState()

export const clients = envState.clients

export const clusterNodesRegistry = envState.clusterNodesRegistry

export const clusterCredentials = envState.clusterCredentials

let preconfiguredClusterId: string | undefined
export function setPreconfiguredClusterId(clusterId: string | undefined) {
  preconfiguredClusterId = clusterId
}

export const metricsServerMap: MetricsServerMap = envState.metricsServerMap

/**
 * HMAC key material for the env owner's spawned collectors, keyed by metrics-node-id.
 * Each owner state keeps its own `collectorKeys`.
 */
const collectorKeys: Map<string, string> = envState.collectorKeys

/**
 * Resolve the only key material acceptable for `nodeId`.
 *
 * A spawned collector's key is authoritative for its node: nothing else may
 * be accepted in its place, or a credential valid for one node could be
 * replayed against another.
 */
export function resolveCollectorKey(nodeId: string, state: OwnerState = envState): string | undefined {
  const spawnedKey = state.collectorKeys.get(nodeId)
  if (spawnedKey) return spawnedKey
  // K8s collectors are external sidecars the orchestrator never spawns, so there
  // is no per-node minted key. They authenticate with a shared key provisioned to
  // both the orchestrator and every sidecar via a Kubernetes Secret. Scoped to K8s
  // so the per-node property is preserved for spawned (Web/Electron) collectors.
  if (isKubernetes && state === envState) return process.env[ORCHESTRATOR_AUTH_KEY_ENV]
  return undefined
}

/**
 * Drop a collector's key. Called wherever a `metricsServerMap` entry is
 * removed so the two stay in lockstep and no secret outlives the process it
 * belonged to.
 */
export function forgetCollectorKey(nodeId: string, state: OwnerState = envState): void {
  state.collectorKeys.delete(nodeId)
}

export const isWebMode = process.env.DEPLOYMENT_MODE === DEPLOYMENT_TYPE.WEB
export const isKubernetes = process.env.DEPLOYMENT_MODE === DEPLOYMENT_TYPE.K8
export const isElectron = process.env.DEPLOYMENT_MODE === DEPLOYMENT_TYPE.ELECTRON

export const preConfiguredConnection = process.env.VALKEY_HOST && process.env.VALKEY_PORT

// Validate env variable so it matches EndpointType
const endpointType = process.env.VALKEY_ENDPOINT_TYPE === "node" ? "node" : "cluster-endpoint"

export const initialConnectionDetails: ConnectionDetails = {
  host: process.env.VALKEY_HOST ?? "",
  port: process.env.VALKEY_PORT ?? "",
  username: process.env.VALKEY_USERNAME,
  password: process.env.VALKEY_PASSWORD,
  tls: process.env.VALKEY_TLS === "true",
  // Default certificate verification ON. Only an explicit VALKEY_VERIFY_CERT=false disables it,
  // so an unset variable never silently downgrades a TLS connection to insecure (see #445).
  verifyTlsCertificate: process.env.VALKEY_VERIFY_CERT !== "false",
  caCertPath: process.env.VALKEY_CA_CERT_PATH,
  endpointType,
  authType: process.env.VALKEY_AUTH_TYPE === "iam"
    ? "iam"
    : process.env.VALKEY_AUTH_TYPE === "gcp-iam"
      ? "gcp-iam"
      : "password",
  awsRegion: process.env.VALKEY_AWS_REGION,
  awsReplicationGroupId: process.env.VALKEY_REPLICATION_GROUP_ID,
  db: Number(process.env.VALKEY_DB ?? 0),
}

// A user who authenticates as the preconfigured identity against the
// preconfigured endpoint, spelled as in VALKEY_HOST and VALKEY_PORT, reuses the
// env owner's clients and collectors. Another spelling is another owner.
if (preConfiguredConnection) {
  try {
    registerEnvOwner(initialConnectionDetails, normalizeEndpoint(initialConnectionDetails.host, initialConnectionDetails.port))
  } catch (err) {
    console.error(`VALKEY_HOST or VALKEY_PORT is invalid: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  }
}

const ttl = Number(process.env.TTL) || 60000

// Reconciliation works on flat node ids, but cluster discovery stores replicas under their primary.
function flattenClusterNodeMap(clusterNodeMap: ClusterNodeMap): ClusterNodeMap {
  return Object.entries(clusterNodeMap).reduce((acc, [primaryNodeId, primaryNode]) => {
    acc[primaryNodeId] = primaryNode

    primaryNode.replicas?.forEach((replica) => {
      const replicaNodeId = sanitizeUrl(`${replica.host}-${replica.port}`)
      acc[replicaNodeId] = {
        host: replica.host,
        port: replica.port,
        tls: primaryNode.tls,
        verifyTlsCertificate: primaryNode.verifyTlsCertificate,
      }
    })

    return acc
  }, {} as ClusterNodeMap)
}

/**
 * Read the credential header, rejecting a repeated header outright: express
 * surfaces duplicates as an array, and picking one would let a client stage
 * two candidate credentials per request.
 */
function readOrchestratorAuthHeader(req: Request): string | undefined {
  const raw = req.headers[ORCHESTRATOR_AUTH_HEADER]
  return typeof raw === "string" ? raw : undefined
}

/**
 * Longest `nodeId` accepted. Ids are `<host>-<port>` passed through
 * `sanitizeUrl`, so the theoretical maximum is a 253-character DNS name plus a
 * separator and a five-digit port — 259. The bound exists only to stop an
 * unauthenticated caller pushing an unbounded string into the log.
 */
const MAX_NODE_ID_LENGTH = 320

/**
 * Gate `nodeId` at the route boundary, before it is verified or logged.
 *
 * `isNodeId` restricts the value to `[a-zA-Z0-9_-]`, which every legitimate id
 * satisfies by construction: both the orchestrator and the collector derive
 * ids through `sanitizeUrl`, which maps everything else to `-`. Enforcing that
 * here means any id reaching the rest of the handler is safe by type — no
 * newlines to forge log records with, no control characters or terminal escape
 * sequences, and a bounded length. An id that fails this check cannot match
 * any collector, so rejecting it early costs nothing.
 */
function isAcceptableNodeId(value: unknown): value is string {
  return typeof value === "string"
    && value.length <= MAX_NODE_ID_LENGTH
    && (isNodeId(value) || collectorNameOf(value) !== undefined)
}

/**
 * The collector name in a `collector:<name>` subject, when the name matches
 * the collector file pattern. A collector name is never 40 hex characters,
 * and the prefix keeps it from matching a node id.
 */
function collectorNameOf(subject: string): string | undefined {
  if (!subject.startsWith(COLLECTOR_SUBJECT_PREFIX)) return undefined
  const name = subject.slice(COLLECTOR_SUBJECT_PREFIX.length)
  return COLLECTOR_NAME_PATTERN.test(name) && !/^[0-9a-f]{40}$/.test(name) ? name : undefined
}

/** The supervisor's view for register and ping: the key of each collector, and the callbacks. */
export type CollectorRegistry = {
  keyOf: (name: string) => string | undefined
  onRegister: (name: string, metricsURI: string) => boolean
  onPing: (name: string) => boolean
}

let collectorRegistry: CollectorRegistry | undefined

/** Connect register and ping to the collector supervisor. */
export function setCollectorRegistry(registry: CollectorRegistry | undefined) {
  collectorRegistry = registry
}

/** Verify a request of a configured collector with the key of its current child. */
function verifyConfiguredCollector(
  name: string,
  credential: string | undefined,
  domain: (typeof ORCHESTRATOR_AUTH_DOMAIN)[keyof typeof ORCHESTRATOR_AUTH_DOMAIN],
  fields: { subject: string; metricsServerUri?: string; timestamp: number },
): { ok: true } | { ok: false; reason: string; skewMs?: number } {
  const windowMs = resolveOrchestratorAuthWindowMs(process.env[ORCHESTRATOR_AUTH_WINDOW_ENV])
  const key = collectorRegistry?.keyOf(name)
  const verification = verifyOrchestratorAuthCredential({ key: key || undefined, credential, domain, fields, windowMs })
  if (!key) return verification.ok ? { ok: false, reason: "missing_key" } : verification
  return verification
}

/**
 * A metrics URI is only usable as a `fetch` base if it parses, speaks
 * http(s), and carries no path, query, or fragment of its own.
 */
function isUsableMetricsUri(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0) return false
  try {
    const { protocol, pathname, search, hash } = new URL(value)
    if (protocol !== "http:" && protocol !== "https:") return false
    // `new URL` normalizes an absent path to "/", so "/" is the only
    // acceptable pathname; anything longer is a prefix that would be dropped.
    if (pathname !== "/") return false
    if (search !== "" || hash !== "") return false
    return true
  } catch {
    return false
  }
}

/**
 * Loopback hosts a spawned collector may legitimately advertise.
 */
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"])

/**
 * Confirm an advertised URI points back at the orchestrator's own host.
 *
 * Defence-in-depth against a *compromised* collector. Authentication proves
 * only that the legitimate collector for a `nodeId` is registering; it does
 * not constrain the URI that collector advertises, and the orchestrator then
 * issues server-side `fetch`es against it. Without this pin a collector whose
 * key has leaked could advertise any `scheme://host:port` and turn the
 * orchestrator into an SSRF relay from its network position.
 *
 * The pin applies only to spawned collectors (every non-Kubernetes mode:
 * Electron, Web, Docker). Those bind loopback and advertise `127.0.0.1`
 * (see `METRICS_ADVERTISE_HOST`, which defaults to `127.0.0.1`), so loopback
 * is the only legitimate host and anything else is rejected. Kubernetes
 * sidecars legitimately advertise a routable pod address, so host validation
 * there must be source-address based and is deferred to the sidecar
 * registration path.
 */
function isPinnedMetricsHost(uri: string): boolean {
  // In Kubernetes a collector legitimately advertises a non-loopback address,
  // so the loopback pin does not apply.
  if (isKubernetes) return true
  try {
    return LOOPBACK_HOSTS.has(new URL(uri).hostname)
  } catch {
    return false
  }
}

/**
 * True when `nodeId` is part of a discovered cluster topology. In K8s the
 * orchestrator only tracks topology (it never spawns collectors), so this is
 * how a sidecar's registration is authorized as belonging to the cluster.
 */
function isKnownClusterNode(nodeId: string): boolean {
  for (const clusterNodes of clusterNodesRegistry.values()) {
    if (flattenClusterNodeMap(clusterNodes)[nodeId]) return true
  }
  return false
}

/**
 * Find the owner whose collector signed a request for `nodeId`.
 *
 * Several owners can run a collector on the same node, and each collector
 * signs with its own key. The request names only the node, so the credential
 * is checked against each key issued for it. Only the issuing collector's key
 * verifies, so the match identifies the collector.
 */
function verifyCollector(
  nodeId: string,
  credential: string | undefined,
  domain: (typeof ORCHESTRATOR_AUTH_DOMAIN)[keyof typeof ORCHESTRATOR_AUTH_DOMAIN],
  fields: { subject: string; metricsServerUri?: string; timestamp: number },
): { ok: true; state: OwnerState } | { ok: false; reason: string; skewMs?: number } {
  const windowMs = resolveOrchestratorAuthWindowMs(process.env[ORCHESTRATOR_AUTH_WINDOW_ENV])
  const candidates = allOwnerStates().filter((state) => resolveCollectorKey(nodeId, state) !== undefined)
  let failure: { ok: false; reason: string; skewMs?: number } | undefined
  for (const state of candidates) {
    const verification = verifyOrchestratorAuthCredential({
      key: resolveCollectorKey(nodeId, state), credential, domain, fields, windowMs,
    })
    if (verification.ok) return { ok: true, state }
    failure ??= verification
  }
  if (failure) return failure
  const verification = verifyOrchestratorAuthCredential({ key: undefined, credential, domain, fields, windowMs })
  return verification.ok ? { ok: false, reason: "missing_key" } : verification
}

/**
 * `POST /orchestrator/register` — a collector advertising where it can be
 * reached.
 *
 * Verifies before mutation, and answers 401 for everything unverifiable.
 */
function handleRegister(req: Request, res: Response): void {
  const { metricsServerUri, nodeId, timestamp } = req.body ?? {}

  if (!isAcceptableNodeId(nodeId)) {
    // Logged without the value as it is untrusted here and cannot
    // match any collector, so there is nothing about it worth recording.
    console.warn("Rejected metrics registration: malformed nodeId")
    res.status(401).send("Unauthorized")
    return
  }

  const collectorName = collectorNameOf(nodeId)
  if (collectorName !== undefined) {
    handleCollectorRegister(req, res, collectorName, nodeId, metricsServerUri, timestamp)
    return
  }

  const verification = verifyCollector(
    nodeId,
    readOrchestratorAuthHeader(req),
    ORCHESTRATOR_AUTH_DOMAIN.REGISTER,
    { subject: nodeId, metricsServerUri, timestamp },
  )

  if (!verification.ok) {
    const skew = verification.skewMs === undefined ? "" : ` (clock skew ${verification.skewMs}ms)`
    console.warn(`Rejected metrics registration for ${nodeId}: ${verification.reason}${skew}`)
    res.status(401).send("Unauthorized")
    return
  }

  if (!isUsableMetricsUri(metricsServerUri)) {
    console.warn(`Rejected metrics registration for ${nodeId}: unusable metricsServerUri`)
    res.status(400).send("Invalid metricsServerUri")
    return
  }

  if (!isPinnedMetricsHost(metricsServerUri)) {
    console.warn(`Rejected metrics registration for ${nodeId}: advertised host not permitted`)
    res.status(400).send("Invalid metricsServerUri")
    return
  }

  // Allowed if we already have an entry (orchestrator-spawned) or, in K8s,
  // the node is part of the discovered cluster (sidecars are external, so
  // they create their entry on first register).
  const ownerMap = verification.state.metricsServerMap
  const isSidecar = isKubernetes && verification.state === envState && isKnownClusterNode(nodeId)
  const allowed = ownerMap.has(nodeId) || isSidecar
  if (!allowed) {
    console.warn(`Rejected metrics registration for ${nodeId}: no metrics server entry`)
    res.status(401).send("Unauthorized")
    return
  }

  let entry = ownerMap.get(nodeId)
  if (!entry) {
    entry = { metricsURI: "", pid: undefined, lastSeen: Date.now() }
    ownerMap.set(nodeId, entry)
  }

  entry.metricsURI = metricsServerUri
  entry.lastSeen = Date.now()
  console.log(`Metrics server registered for ${nodeId} at ${metricsServerUri}`)
  res.send("Registered node")
}

/**
 * `POST /orchestrator/ping` — a collector keeping its entry off the staleness
 * sweep. Authenticated on the same terms as registration, under a distinct
 * domain so a registration credential cannot be presented here.
 */
function handlePing(req: Request, res: Response): void {
  const { nodeId, timestamp } = req.body ?? {}

  if (!isAcceptableNodeId(nodeId)) {
    console.warn("Rejected metrics ping: malformed nodeId")
    res.status(401).send("Unauthorized")
    return
  }

  const collectorName = collectorNameOf(nodeId)
  if (collectorName !== undefined) {
    const verification = verifyConfiguredCollector(
      collectorName, readOrchestratorAuthHeader(req), ORCHESTRATOR_AUTH_DOMAIN.PING, { subject: nodeId, timestamp },
    )
    if (!verification.ok || !collectorRegistry?.onPing(collectorName)) {
      console.warn(`Rejected metrics ping for ${nodeId}: ${verification.ok ? "no running collector" : verification.reason}`)
      res.status(401).send("Unauthorized")
      return
    }
    res.sendStatus(200)
    return
  }

  const verification = verifyCollector(
    nodeId,
    readOrchestratorAuthHeader(req),
    ORCHESTRATOR_AUTH_DOMAIN.PING,
    { subject: nodeId, timestamp },
  )

  if (!verification.ok) {
    const skew = verification.skewMs === undefined ? "" : ` (clock skew ${verification.skewMs}ms)`
    console.warn(`Rejected metrics ping for ${nodeId}: ${verification.reason}${skew}`)
    res.status(401).send("Unauthorized")
    return
  }

  const entry = verification.state.metricsServerMap.get(nodeId)
  if (!entry) {
    console.warn(`Rejected metrics ping for ${nodeId}: no metrics server entry`)
    res.status(401).send("Unauthorized")
    return
  }

  entry.lastSeen = Date.now()
  res.sendStatus(200)
}

/** Register a configured collector. Same checks as a per-user collector, with the supervisor's key. */
function handleCollectorRegister(
  req: Request, res: Response, name: string, subject: string, metricsServerUri: unknown, timestamp: unknown,
): void {
  const verification = verifyConfiguredCollector(
    name, readOrchestratorAuthHeader(req), ORCHESTRATOR_AUTH_DOMAIN.REGISTER,
    { subject, metricsServerUri: metricsServerUri as string, timestamp: timestamp as number },
  )
  if (!verification.ok) {
    const skew = verification.skewMs === undefined ? "" : ` (clock skew ${verification.skewMs}ms)`
    console.warn(`Rejected metrics registration for ${subject}: ${verification.reason}${skew}`)
    res.status(401).send("Unauthorized")
    return
  }
  // A configured collector always runs on this host, also in Kubernetes.
  if (!isUsableMetricsUri(metricsServerUri) || !LOOPBACK_HOSTS.has(new URL(metricsServerUri).hostname)) {
    console.warn(`Rejected metrics registration for ${subject}: advertised host not permitted`)
    res.status(400).send("Invalid metricsServerUri")
    return
  }
  if (!collectorRegistry?.onRegister(name, metricsServerUri)) {
    console.warn(`Rejected metrics registration for ${subject}: no running collector`)
    res.status(401).send("Unauthorized")
    return
  }
  console.log(`Collector ${name} registered at ${metricsServerUri}`)
  res.send("Registered node")
}

export function createMetricsOrchestratorRouter() {
  const router = Router()

  router.post("/register", handleRegister)
  router.post("/ping", handlePing)

  return router
}

let initialClient: GlideClient | null = null

export async function getInitialClient() {
  if (!initialClient) {
    initialClient = await createClient(initialConnectionDetails)
    if (initialConnectionDetails.authType === "gcp-iam") {
      registerGcpTokenRefresh(
        initialClient,
        "orchestrator",
        initialConnectionDetails.tls,
        initialConnectionDetails.verifyTlsCertificate,
        process.env.VALKEY_CA_CERT_PATH,
      )
    }
  }
  return initialClient
}

async function createClient(connectionDetails: ConnectionDetails) {
  const {
    host, port, username, password, tls, verifyTlsCertificate, caCertPath,
    authType, awsRegion, awsReplicationGroupId, db,
  } = connectionDetails
  // Only `initialConnectionDetails` reaches this function, so `caCertPath` is
  // the operator's VALKEY_CA_CERT_PATH. IAM credentials go only over a
  // verified channel (`gcp-iam` is checked inside `mintGcpAccessToken`).
  assertIamTransport({ authType, tls, verifyTlsCertificate }, caCertPath)
  const addresses = [{ host, port: Number(port) }]
  const credentials =
    authType === "iam"
      ? {
        username: username!,
        iamConfig: {
          clusterName: awsReplicationGroupId!,
          service: ServiceType.Elasticache,
          region: awsRegion!,
        },
      }
      : authType === "gcp-iam"
        ? { username: "default", password: await mintGcpAccessToken(tls, verifyTlsCertificate, caCertPath) }
        : password ? { username, password } : undefined

  return await createOrchestratorValkeyClient({ addresses, credentials, useTLS: tls, verifyTlsCertificate, caCertPath, databaseId: db })
}

export async function updateClusterNodeRegistry(
  client: GlideClusterClient | GlideClient,
  nodeInfo: NodeInfo,
  clusterId?: string,
  registry: Map<string, ClusterNodeMap> = clusterNodesRegistry,
) {
  try {
    const { discoveredClusterNodes, clusterId: discoveredClusterId } = await discoverCluster(client, { connectionDetails: nodeInfo })
    // Prefer the caller's known clusterId when refreshing an existing cluster: the
    // discovered id is derived from the first primary in CLUSTER SLOTS, which can
    // change on failover/resharding and would otherwise orphan the old entry.
    const key = clusterId ?? discoveredClusterId
    if (key && discoveredClusterNodes) {
      registry.set(key, discoveredClusterNodes)
      return key
    }
  }
  catch (err) {
    if (err instanceof ConnectionError) {
      console.warn("There was an error discovering cluster nodes")
    }
    console.error(err)
  }
  return undefined
}

/**
 * Decide how to refresh one tracked cluster. A user-connected cluster is refreshed
 * with its own client and metadata carried forward from an existing node (so a
 * refresh doesn't revert TLS/auth to server defaults). A preconfigured cluster
 * (K8s / headless Web) has no live user client, so it falls back to the initial
 * client with initialConnectionDetails. Returns undefined when the cluster can't
 * be refreshed (no client available).
 */
export async function resolveClusterRefreshTarget(
  clusterId: string,
  clusterNodes: ClusterNodeMap,
  userClient: GlideClusterClient | GlideClient | undefined,
  registry: Map<string, ClusterNodeMap> = clusterNodesRegistry,
): Promise<{ client: GlideClusterClient | GlideClient; nodeInfo: NodeInfo } | undefined> {
  if (userClient) return { client: userClient, nodeInfo: Object.values(clusterNodes)[0] }

  // Only the env owner's preconfigured cluster may be refreshed via the initial client.
  if (preConfiguredConnection && clusterId === preconfiguredClusterId && registry === clusterNodesRegistry) {
    return { client: await internals.getInitialClient(), nodeInfo: initialConnectionDetails }
  }
  return undefined
}

async function findDiff(
  metricsServerMap: MetricsServerMap,
  clusterNodeMap: ClusterNodeMap,
  ownerClients: OwnerState["clients"] = clients,
) {
  const clusterNodes = isKubernetes ? flattenClusterNodeMap(clusterNodeMap) : clusterNodeMap
  // These are nodes that are in the clusterMap but not metricsMap
  // TODO: Could use R.pickBy instead
  const nodesToAdd: ClusterNodeMap = Object.fromEntries(
    Object.entries(clusterNodes)
      .filter(([key]) => !metricsServerMap.has(key)),
  )
  const now = Date.now()
  // These are nodes that are in the metricsMap but not in clusterMap and clientsMap or stale nodes
  const nodesToRemove: string[] = Array.from(metricsServerMap.entries())
    .filter(([key, value]) => {
      // `key` is a metrics-node-id. `clients` keys are Connection_Identifiers.
      // Treat the metrics process as still-claimed if any open client strips
      // down to this node (N:1). Avoids evicting standalone metrics whose
      // owner connection is keyed `-db<N>`.
      const knownToClients = [...ownerClients.keys()].some(
        (id) => toNodeId(id) === key,
      )
      return (!clusterNodes[key] && !knownToClients) || (now - value.lastSeen) > ttl
    })
    .map(([key]) => key)

  return { nodesToAdd, nodesToRemove }
}

async function updateMetricsServers(
  nodesToAdd: ClusterNodeMap,
  nodesToRemove: string[],
  clusterId: string,
  state: OwnerState = envState,
) {
  await internals.startMetricsServers(nodesToAdd, clusterId, state)
  await internals.stopMetricsServers(nodesToRemove, state)
}

async function startMetricsServers(nodesToStart: ClusterNodeMap, clusterId: string, state: OwnerState = envState) {
  const password = state.clusterCredentials.get(clusterId)
  await Promise.all(
    Object.entries(nodesToStart).map(async ([nodeId, nodeInfo]) => {
      if (!state.metricsServerMap.has(nodeId)) {
        await startMetricsServer({ ...nodeInfo, password }, nodeId, state)
      }
    }),
  )
}

async function stopMetricsServers(nodesToStop: string[], state: OwnerState = envState) {
  await Promise.all(
    nodesToStop.map(async (node) => {
      if (state.metricsServerMap.has(node)) {
        await internals.stopMetricsServer(node, state)
      }
    }),
  )
}

/** Stop every owner's collectors. Used on graceful shutdown. */
export function stopAllMetricsServers() {
  for (const state of allOwnerStates()) {
    if (!isKubernetes) {
      state.metricsServerMap.forEach((metricsServer, nodeId) => {
        try {
          if (metricsServer.pid)
            process.kill(metricsServer.pid)
        } catch (e) {
          console.warn(`Failed to kill metrics server ${nodeId}:`, e)
        }
      })
    }
    state.metricsServerMap.clear()
    state.collectorKeys.clear()
  }
}

/**
 * Stop the collectors of `state` that no remaining connection of that owner
 * uses: a node is still used when one of the owner's clients is on it, or it
 * is in one of the owner's remaining clusters.
 */
export async function pruneOwnerCollectors(state: OwnerState) {
  const usedNodes = new Set([...state.clients.keys()].map(toNodeId))
  for (const clusterNodes of state.clusterNodesRegistry.values()) {
    Object.keys(clusterNodes).forEach((nodeId) => usedNodes.add(nodeId))
  }
  const unused = [...state.metricsServerMap.keys()].filter((nodeId) => !usedNodes.has(nodeId))
  await stopMetricsServers(unused, state)
}

const defaultDataDir = () =>
  process.env.DATA_DIR ?? path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data")

/**
 * The owner's own copy of the collector settings file. It is seeded once from
 * the base file, so a settings change from one owner never reaches another.
 */
function ownerConfigPath(ownerDir: string, baseConfigPath: string): string {
  const configPath = path.join(ownerDir, "config.yml")
  try {
    fs.mkdirSync(ownerDir, { recursive: true })
    if (!fs.existsSync(configPath)) fs.copyFileSync(baseConfigPath, configPath, fs.constants.COPYFILE_EXCL)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
      console.error(`Could not create the collector settings file ${configPath}:`, err)
    }
  }
  return configPath
}

/**
 * Indirection over `child_process.spawn` so tests can observe the environment
 * handed to a collector without starting a real process.
 */
function spawnProcess(command: string, args: string[], options: SpawnOptions): ChildProcess {
  return spawn(command, args, options)
}

/**
 * Variables that a per-user collector must not get: the collector password
 * variables that the collector file names, and the WebSocket and MCP tokens.
 * The per-user collector still gets its own user's `VALKEY_*` credentials.
 */
let userCollectorSecretEnv: ReadonlySet<string> = new Set()
const USER_COLLECTOR_SECRET_ENV = ["ELECTRON_WS_TOKEN", "VALKEY_ADMIN_WS_TOKEN", "VALKEY_ADMIN_MCP_TOKEN", "VALKEY_ADMIN_MCP_PASSWORD"]

/** Set the collector password variables to keep out of per-user collectors. The supervisor sets them at start-up. */
export const setCollectorSecretEnvForUserCollectors = (names: ReadonlySet<string>) => {
  userCollectorSecretEnv = names
}

const userCollectorBaseEnv = (): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => !userCollectorSecretEnv.has(name) && !USER_COLLECTOR_SECRET_ENV.includes(name)))

export async function startMetricsServer(nodeToStart: NodeInfo, nodeId: string, state: OwnerState = envState) {
  const processResourcesPath = process.env.PROCESS_RESOURCES_PATH  ?? ""
  const metricsServerPath = isElectron
    ? path.join(processResourcesPath, "server-metrics.js")
    : fileURLToPath(new URL("../../metrics/dist/index.cjs", import.meta.url))

  const baseConfigPath = process.env.CONFIG_PATH
    ?? (isElectron
      ? path.join(processResourcesPath, "config.yml")
      : fileURLToPath(new URL("../../metrics/config.yml", import.meta.url)))

  // Each owner keeps its own metrics history and collector settings.
  const ownerDir = path.join(defaultDataDir(), encodeOwnerDir(state.ownerKey))
  const configPath = ownerConfigPath(ownerDir, baseConfigPath)

  console.log("Starting metrics server for: ", nodeId)

  // Minted before the spawn so the key is already resolvable when the child
  // races ahead and registers.
  const collectorKey = generateOrchestratorAuthKey()
  state.collectorKeys.set(nodeId, collectorKey)

  const proc: ChildProcess = internals.spawnProcess(process.execPath, [metricsServerPath], {
    env: {
      ...userCollectorBaseEnv(),
      PORT: "0",
      VALKEY_HOST: nodeToStart.host,
      VALKEY_PORT: String(nodeToStart.port),
      VALKEY_USERNAME: nodeToStart.username,
      VALKEY_PASSWORD: nodeToStart.password,
      VALKEY_TLS: String(nodeToStart.tls),
      VALKEY_VERIFY_CERT: String(nodeToStart.verifyTlsCertificate),
      VALKEY_AUTH_TYPE: nodeToStart.authType ?? "password",
      VALKEY_AWS_REGION: nodeToStart.awsRegion,
      VALKEY_REPLICATION_GROUP_ID: nodeToStart.awsReplicationGroupId,
      SERVER_HOST: process.env.SERVER_HOST ?? "localhost",
      SERVER_PORT: process.env.SERVER_PORT ?? "8080",
      METRICS_BIND_HOST: process.env.METRICS_BIND_HOST ?? (isKubernetes ? "0.0.0.0" : "127.0.0.1"),
      DATA_DIR: path.join(ownerDir, nodeId),
      CONFIG_PATH: configPath,
      // MUST stay after the `...process.env` spread. The orchestrator may
      // itself carry an ORCHESTRATOR_KEY (the shared key used by externally
      // managed collectors), which the spread would otherwise hand to every
      // child.
      [ORCHESTRATOR_AUTH_KEY_ENV]: collectorKey,
    },
    stdio: ["ignore", "ignore", "pipe"], // only capture stderr
  })

  // Only log stderr (errors)
  if (proc.stderr) {
    proc.stderr.on("data", (data) => {
      console.error(`[MetricsServer ${nodeId} STDERR]: ${data.toString()}`)
    })
  }

  proc.on("exit", (code, signal) => {
    if (code !== 0) {
      console.warn(`Metrics server for ${nodeToStart.host}:${nodeToStart.port} exited with code ${code} and signal ${signal}`)
    }
  })

  proc.on("error", (err) => {
    console.error(`Failed to start metrics server for ${nodeToStart.host}:${nodeToStart.port}:`, err)
  })

  // Don't need to set metricsURI here since we need to wait for server to register itself
  state.metricsServerMap.set(nodeId,
    {
      metricsURI: "",
      pid: proc.pid,
      lastSeen: Date.now(),
    },
  )
}

async function stopMetricsServer(nodeToStop: string, state: OwnerState = envState) {
  try {
    console.log("Killing metrics server for ", nodeToStop)
    const entry = state.metricsServerMap.get(nodeToStop)
    if (isKubernetes) {
      state.metricsServerMap.delete(nodeToStop)
      forgetCollectorKey(nodeToStop, state)
      return
    }
    if (entry?.pid) {
      try { process?.kill(entry.pid, "SIGTERM") } catch { /* already dead */ }
      state.metricsServerMap.delete(nodeToStop)
      forgetCollectorKey(nodeToStop, state)
    }
  }
  catch (e) {
    console.warn(`Failed to kill metrics server for ${nodeToStop}:`, e)
  }
}

export async function reconcileClusterMetricsServers(state: OwnerState = envState) {
  const clusterIds = [...state.clusterNodesRegistry.keys()]
  if (clusterIds.length === 0) return

  await Promise.all(
    clusterIds.map(async (clusterId) => {
      try {
        const { nodesToAdd, nodesToRemove } = await internals.findDiff(
          state.metricsServerMap,
          state.clusterNodesRegistry.get(clusterId) ?? {},
          state.clients,
        )
        // Early return if nothing has changed
        if (Object.keys(nodesToAdd).length === 0 && nodesToRemove.length === 0) {
          console.debug("Cluster nodes and metrics servers are in sync")
          return
        }
        await internals.updateMetricsServers(nodesToAdd, nodesToRemove, clusterId, state)
      } catch (err) {
        console.error(`Failed to reconcile metrics servers for cluster ${clusterId}:`, err)
      }
    }),
  )
}

export async function startPreconfiguredStandaloneMetricsServer() {
  const nodeId = sanitizeUrl(`${initialConnectionDetails.host}-${initialConnectionDetails.port}`)
  await startMetricsServer(initialConnectionDetails, nodeId)
}

export async function startPreconfiguredMetricsServers() {
  const client = await getInitialClient()
  if (await belongsToCluster(client)) {
    if (isWebMode) {
      const { discoveredClusterNodes, clusterId } = await discoverCluster(client, { connectionDetails: initialConnectionDetails })
      if (clusterId && discoveredClusterNodes) {
        clusterNodesRegistry.set(clusterId, discoveredClusterNodes)
        setPreconfiguredClusterId(clusterId)
        if (!clusterCredentials.has(clusterId)) clusterCredentials.set(clusterId, initialConnectionDetails.password)
      }
      runReconcileLoop()
    }
  } else if (!isKubernetes) {
    await startPreconfiguredStandaloneMetricsServer()
  }
}

export async function runReconcileLoop() {
  const delay = (ms: number) => new Promise((res) => setTimeout(res, ms))
  while (true) {
    try {
      await Promise.all(allOwnerStates().map((state) => reconcileClusterMetricsServers(state)))
      await delay(10000)
    } catch (err) {
      console.error("Failed to reconcile metrics servers", err)
      await delay(10000)
    }
  }
}

export function cleanupOrchestratorResources() {
  initialClient?.close()
  stopAllMetricsServers()
}

// To help mock internal methods in tests
const internals =  {
  startMetricsServers,
  createClient,
  getInitialClient,
  updateClusterNodeRegistry,
  findDiff,
  flattenClusterNodeMap,
  updateMetricsServers,
  stopMetricsServers,
  stopMetricsServer,
  ttl,
  collectorKeys,
  spawnProcess,
  handleRegister,
  handlePing,
  setCollectorRegistry,
  userCollectorBaseEnv,
}

export { internals as __test__ }
