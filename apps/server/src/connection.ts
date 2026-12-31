import { GlideClient, GlideClusterClient, InfoOptions, ServerCredentials, ServiceType } from "@valkey/valkey-glide"
import WebSocket from "ws"
import { VALKEY } from "valkey-common"
import {
  isRunId, isValidDatabaseIndex, isValkeyNodeId, nodeIdOf, normalizeEndpoint, type Endpoint
} from "valkey-common"
import {
  assertIamTransport, mintGcpAccessToken, registerGcpTokenRefresh, signElastiCacheIamToken, unregisterGcpTokenRefresh
} from "valkey-common"
import { KeyEvictionPolicy } from "common/dist"
import { 
  getKeyEvictionPolicy, 
  getServerVersion,
  parseInfo, 
  supportsClusterDb } from "./utils"
import { checkJsonModuleAvailability } from "./check-json-module"
import { type ConnectionDetails } from "./actions/connection"
import { scopedId, subscribe } from "./node-watchers"
import { clearCpuSamples } from "./node-utilization"
import { createClusterValkeyClient, createStandaloneValkeyClient, mintClientName } from "./valkey-client"
import { getCollectorDeps, resolveClusterId, resolveStandaloneCollector } from "./cluster-id"
import { clusterRecordOf, joinRecord, leaveRecord } from "./cluster-records"
import { accessSessions } from "./user-collectors"
import { openAuthProbe, type AuthProbe, type AuthProbeOptions, type ProbeCredentials } from "./auth-probe"
import { withAuthLimit, type PeerAddress } from "./auth-limiter"
import { removeOwnerStateIfUnused, valkeyUserOf, type ClientEntry, type OwnerState } from "./owner"
import { clientProfileOf, profileKeyOf, serverCaCertPath, type ClientProfile } from "./client-profile"
import type { ClusterNodeMap, NodeInfo } from "./cluster-records"

/** The fields of a connection that `discoverCluster` copies onto every node. */
type DiscoveryDetails = Pick<NodeInfo, "username" | "authType" | "awsRegion" | "awsReplicationGroupId">

type StandaloneConnectionDetails = {
  keyEvictionPolicy: KeyEvictionPolicy
  jsonModuleAvailable: boolean
  /**
   * Server-configured database count (`databases` / `cluster-databases`).
   * Omitted when the server's count could not be read (e.g. `CONFIG GET`
   * denied by ACL). Consumers must treat the absent case as "unknown" and
   * impose no range limit as substituting a default would cap the range at a
   * guess and reject databases the server actually has.
   */
  databasesCount?: number
}

type ClusterConnectionDetails = StandaloneConnectionDetails & {
  clusterId: string
}

type StandaloneConnectFulfilledPayload = {
  connectionId: string
  connectionDetails: StandaloneConnectionDetails
}

type ClusterConnectFulfilledPayload = {
  connectionId: string
  address: { host: string; port: number }
  connectionDetails: ClusterConnectionDetails
}

/**
 * Read the server's configured database count via `CONFIG GET`, trying each of
 * `configKeys` in order (cluster callers pass `["cluster-databases", "databases"]` as
 * Valkey 9 clusters expose the count as `cluster-databases`). Returns the first
 * parseable integer >= 1, or `null` when no key yields one (e.g. `CONFIG GET`
 * denied by ACL).
 */
async function getDatabasesCount(
  client: GlideClient | GlideClusterClient,
  configKeys: string[] = ["databases"],
): Promise<number | null> {
  for (const key of configKeys) {
    try {
      const response = await client.configGet([key])
      let raw = response?.[key]
      // Cluster configGet can return a per-node dict ({ nodeAddr: { key: value } })
      // when routed to multiple nodes; unwrap the first node's record.
      if (raw === undefined && response !== null && typeof response === "object") {
        const firstNode = Object.values(response)[0]
        if (firstNode !== null && typeof firstNode === "object") {
          raw = (firstNode as Record<string, unknown>)[key] as typeof raw
        }
      }
      const parsed = raw !== undefined ? Number.parseInt(String(raw), 10) : NaN
      if (Number.isInteger(parsed) && parsed >= 1) return parsed
    } catch (err) {
      console.warn(`Unable to read \`${key}\` from CONFIG GET:`, err)
    }
  }
  return null
}

/**
 * Typed error used to short-circuit `connectToValkeyLocked` for Database_Index
 * configuration problems (invalid shape, out of range, cluster gating). The
 * catch block in the locked function closes the client that the connect made
 * and sends `connectRejected`. The connection's entry in `clients` changes only
 * at the commit, so a rejected connect leaves the old entry as it was.
 */
class ConnectionRejectedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "ConnectionRejectedError"
  }
}

/**
 * Check the IAM transport rule against the profile, the same value that the
 * clients and the AUTH probe use. Never check the raw details: a request can
 * send a value that is not a boolean, for example `tls: "true"`. The raw value
 * passes the check, but the profile turns it into no TLS.
 */
const assertProfileIamTransport = (authType: ConnectionDetails["authType"], profile: ClientProfile): void =>
  assertIamTransport({ authType, tls: profile.useTLS, verifyTlsCertificate: profile.verifyTlsCertificate }, profile.caCertPath)

/** A GCP access token, minted only for the transport of `profile`. */
const mintGcpTokenFor = (profile: ClientProfile): Promise<string> =>
  mintGcpAccessToken(profile.useTLS, profile.verifyTlsCertificate, profile.caCertPath)

/**
 * Glide credentials for `details`. Mints a token for GCP IAM. IAM credentials
 * are built only for a verified TLS channel (`assertIamTransport`) in
 * `profile`, the transport of the client that gets them.
 */
async function buildCredentials(details: ConnectionDetails, profile: ClientProfile): Promise<ServerCredentials | undefined> {
  const { username, password, authType, awsRegion, awsReplicationGroupId } = details
  assertProfileIamTransport(authType, profile)
  if (authType === "iam") {
    return {
      username: username!,
      iamConfig: { clusterName: awsReplicationGroupId!, service: ServiceType.Elasticache, region: awsRegion! },
    }
  }
  if (authType === "gcp-iam") {
    return { username: "default", password: await mintGcpTokenFor(profile) }
  }
  return password ? { username, password } : undefined
}

/**
 * The credentials the AUTH probe sends. Glide signs ElastiCache IAM tokens in
 * its native core, but the probe is not Glide (see `auth-probe.ts`), so the
 * server signs the token here. Same transport rule as `buildCredentials`.
 */
async function buildProbeCredentials(details: ConnectionDetails, profile: ClientProfile): Promise<ProbeCredentials | undefined> {
  const { username, password, authType, awsRegion, awsReplicationGroupId } = details
  assertProfileIamTransport(authType, profile)
  if (authType === "iam") {
    return { username: username!, password: await signElastiCacheIamToken(username!, awsReplicationGroupId!, awsRegion) }
  }
  if (authType === "gcp-iam") {
    return { username: "default", password: await mintGcpTokenFor(profile) }
  }
  // Glide sends no AUTH without a password, and then the connection runs as
  // `default`. The probe does the same.
  return password ? { username, password } : undefined
}

/**
 * What the AUTH probe learned about the node: standalone, or a cluster with
 * its topology. `peer` is the address and port that the probe's socket was
 * connected to when Valkey accepted the credentials.
 */
export type ProbedTopology = { peer: PeerAddress } & (
  /** `runId` is the validated `run_id` of the node, or undefined when the node reports none. */
  | { cluster: false; runId?: string }
  | { cluster: true; discoveredClusterNodes: ClusterNodeMap }
)

/**
 * The address that the working Glide client connects to.
 *
 * The probe proved the credentials on one address (`peer`). Glide resolves a
 * host name again at connect and at every reconnect, so a name whose DNS
 * answer changes could send the client, and the user's password, to another
 * node outside the failed-AUTH limit. So the client gets the proven address.
 *
 * With TLS certificate verification, Glide checks the certificate against
 * the address it is given and has no option to check a host name on a fixed
 * address. So a verified TLS client keeps the host name, and the certificate
 * check stops a redirect to a node that does not hold the name's certificate.
 */
export const clientAddressOf = (
  endpoint: Endpoint,
  peer: PeerAddress,
  profile: ClientProfile,
): { host: string; port: number } =>
  profile.verifyTlsCertificate ? endpoint : { host: peer.address, port: peer.port }

/**
 * Prove that Valkey accepts `details`' credentials on `endpoint`, and learn
 * whether the node is in a cluster. Throws when Valkey rejects the credentials
 * (or the limit is reached). Call it before anything is created for the owner,
 * so a rejected request leaves nothing behind.
 *
 * The owner is chosen from what the probe proves: this identity, accepted by
 * this endpoint, and for a cluster the topology this endpoint reports. So the
 * probe, not a later client, runs `INFO cluster` and `CLUSTER SLOTS`.
 */
export async function proveCredentials(
  details: ConnectionDetails,
  endpoint: Endpoint,
  profile: ClientProfile = clientProfileOf(details, serverCaCertPath()),
): Promise<ProbedTopology> {
  const credentials = await buildProbeCredentials(details, profile)
  return verifyCredentials(details, {
    host: endpoint.host,
    port: endpoint.port,
    credentials,
    ...profile,
  }, async (probe) => {
    const { peer } = probe
    if (!(await belongsToCluster(probe))) return { peer, cluster: false, runId: await readRunId(probe) }
    const { discoveredClusterNodes } = await discoverCluster(probe, { connectionDetails: details })
    return { peer, cluster: true, discoveredClusterNodes }
  })
}

/**
 * Prove that Valkey accepts `details`' credentials on this node: open a
 * short-lived probe (`openAuthProbe`), run `inspect` on it, then close it.
 * Throws on rejection. Valkey Admin does not compare secrets itself, and it
 * keeps no user password after the connect.
 *
 * The failed-AUTH limit is keyed on the address that the probe's socket
 * connected to, so the probe opens the socket first and runs AUTH inside
 * `withAuthLimit`.
 *
 * Every connect and discovery runs this first. The working clients use
 * static node discovery, which does not reject bad credentials at creation.
 */
async function verifyCredentials<T>(
  details: ConnectionDetails,
  options: AuthProbeOptions,
  inspect: (probe: AuthProbe) => Promise<T>,
): Promise<T> {
  const probe = await openAuthProbe(options, (peer, authenticate) => withAuthLimit(details, peer, authenticate))
  try {
    return await inspect(probe)
  } finally {
    try { probe.close() } catch (err) {
      console.warn("Error closing AUTH probe:", err)
    }
  }
}

export async function connectToValkey(
  ctx: OwnerState,
  ws: WebSocket,
  payload: {
    connectionDetails: ConnectionDetails
    connectionId: string
    isRetry?: boolean
  },
  options: ConnectOptions = {},
) {
  // Per-connectionId mutex (per owner) around the entire connectToValkey body. The
  // second connector enters only after the first has fully committed (or failed),
  // at which point the getExistingConnection path reuses the committed entry
  // (standalone or cluster). Two connectionIds never share a client, so a
  // connection in database 1 never gets the client of database 0.
  const { connectInFlight } = ctx
  const { connectionId } = payload
  const priorConnect = connectInFlight.get(connectionId) ?? Promise.resolve()
  // .catch swallows the prior connect's failure so our turn still runs.
  const currentConnect = priorConnect.catch(() => {}).then(() =>
    connectToValkeyLocked(ctx, ws, payload, options),
  )
  connectInFlight.set(connectionId, currentConnect)
  try {
    return await currentConnect
  } finally {
    if (connectInFlight.get(connectionId) === currentConnect) {
      connectInFlight.delete(connectionId)
    }
  }
}

type ConnectOptions = {
  /**
   * The AUTH probe's result, when the caller ran it (`connectPending` does,
   * before it picks the owner). Without it the connect runs the probe itself.
   */
  probed?: ProbedTopology
  /** The endpoint from `normalizeEndpoint`. Defaults to the details' host and `Number(port)`. */
  endpoint?: Endpoint
  /**
   * The client profile that the owner key was built from (`connectPending`
   * passes it). Defaults to `clientProfileOf` of the details, with the CA
   * file from `serverCaCertPath`.
   */
  profile?: ClientProfile
}

async function connectToValkeyLocked(
  ctx: OwnerState,
  ws: WebSocket,
  payload: {
    connectionDetails: ConnectionDetails
    connectionId: string
    isRetry?: boolean
  },
  options: ConnectOptions,
) {
  const { clients } = ctx
  const valkeyUser = valkeyUserOf(payload.connectionDetails)

  const { authType } = payload.connectionDetails
  // The client settings come only from the profile of the owner key, so a
  // client of this owner never has other settings than the key says.
  const profile = options.profile ?? clientProfileOf(payload.connectionDetails, serverCaCertPath())
  const { useTLS, verifyTlsCertificate, caCertPath } = profile

  const db = payload.connectionDetails.db

  const { connectionId } = payload
  const endpoint = options.endpoint
    ?? { host: payload.connectionDetails.host, port: Number(payload.connectionDetails.port) }
  let standaloneClient: GlideClient | undefined

  try {
    // Inside the try, so a mismatch sends `connectRejected` to the browser.
    if (ctx.profileKey !== undefined && ctx.profileKey !== profileKeyOf(profile)) {
      throw new ConnectionRejectedError("The client profile does not match the owner key")
    }

    const credentials = await buildCredentials(payload.connectionDetails, profile)

    if (!isValidDatabaseIndex(db)) {
      throw new ConnectionRejectedError(
        "Invalid Database_Index: must be a non-negative integer",
      )
    }

    // Valkey must accept the presented credentials before anything else: before
    // an existing client is handed over (the owner key is not secret, so it
    // never grants reuse by itself) and before a retry closes the stale client.
    // The caller may already have proven them (connectPending does, before it
    // picks the owner's state).
    const probed = options.probed ?? await proveCredentials(payload.connectionDetails, endpoint, profile)
    const clientAddress = clientAddressOf(endpoint, probed.peer, profile)
    const addresses = [clientAddress]

    // A client of this connectionId that connects to another address than the
    // one just proved is stale: the host name now resolves to another node.
    // Replace it like a retry, and never hand it over.
    const current = clients.get(connectionId)
    const moved = current?.address !== undefined && !sameAddress(current.address, clientAddress)

    // A replacement (a retry, or a moved connect) builds the new client and
    // checks it while the old entry stays in place. Only `commitReplacement`
    // swaps them, in one step with no `await`, so a failed replacement leaves
    // the old client working, and other actions never see a missing entry or
    // the short-lived discovery client.
    const replaced = payload.isRetry === true || moved ? current : undefined

    const existingConnection = moved ? undefined : getExistingConnection(payload, clients)
    if (existingConnection) {
      if (existingConnection.clusterId) {
        const clusterClient = existingConnection.client as GlideClusterClient
        const discoveredClusterNodes =
          clusterRecordOf(ctx.recordScope, existingConnection.clusterId)?.topology ??
          (await discoverCluster(clusterClient, payload)).discoveredClusterNodes
        const reply = await readConnectReply(clusterClient, connectionId, ["cluster-databases", "databases"])
        const { clusterId, collectorName } = await bindAgain(ctx, connectionId, existingConnection, {
          seed: endpoint, topology: discoveredClusterNodes, valkeyUser,
        })
        commitReplacement(ctx, connectionId, undefined, {
          client: clusterClient,
          clusterId,
          clientName: existingConnection.clientName,
          collectorName,
          valkeyUser,
          db: existingConnection.db ?? 0,
          address: existingConnection.address ?? clientAddress,
        })
        sendClusterReply(ctx, ws, { connectionId, clusterId, seedAddress: endpoint, discoveredClusterNodes, reply })
        return clusterClient
      }
      if (!existingConnection.collectorName && existingConnection.clientName && !probed.cluster) {
        const collectorName = await resolveStandaloneCollector(
          { runId: probed.runId, valkeyUser, nonce: existingConnection.clientName },
          getCollectorDeps(),
        )
        if (collectorName && clients.get(connectionId) === existingConnection) {
          accessSessions().releaseConnection(ctx, connectionId)
          existingConnection.collectorName = collectorName
        }
      }
      const existingStandalone = existingConnection.client as GlideClient
      const [keyEvictionPolicy, jsonModuleAvailable, existingDatabasesCount] = await Promise.all([
        getKeyEvictionPolicy(existingStandalone),
        checkJsonModuleAvailability(existingStandalone, connectionId),
        getDatabasesCount(existingStandalone),
      ])
      sendStandaloneConnectFulfilled(ws, {
        connectionId,
        connectionDetails: {
          keyEvictionPolicy,
          jsonModuleAvailable,
          ...(existingDatabasesCount !== null && { databasesCount: existingDatabasesCount }),
        },
      })
      subscribe(scopedId(ctx.ownerKey, connectionId), ws)
      return existingStandalone
    }
    
    // The final user client gets a nonce name: for a standalone node in
    // database 0 this first client, else the client of the final database
    // below. The discovery client of a cluster connect gets none.
    const standaloneNonce = !probed.cluster ? mintClientName() : undefined
    standaloneClient = await createStandaloneValkeyClient({
      addresses,
      credentials,
      profile,
      ...(standaloneNonce && db === 0 && { clientName: standaloneNonce }),
    })

    // The AUTH probe already decided standalone or cluster and fetched the
    // topology. Read the Server_Version on this client BEFORE issuing any
    // `SELECT`. This is required for cluster gating: cluster nodes reject
    // `SELECT N` for any N (even 0), so we cannot bind the client to a `db`
    // without losing the chance to surface a friendly version-gating error.
    const serverVersion = probed.cluster ? await getServerVersion(standaloneClient) : null

    if (probed.cluster) {
      // Cluster gating: cluster mode honors a non-zero Database_Index only on
      // Valkey/Redis Server_Version >= 9.0.0. Detect the version
      // on the discovery client before tearing it down.
      const clusterDbSupported = supportsClusterDb(serverVersion)
      if (!clusterDbSupported && db > 0) {
        const versionLabel = serverVersion
          ? `${serverVersion.major}.${serverVersion.minor}.${serverVersion.patch}`
          : "unknown"
        throw new ConnectionRejectedError(
          `Cluster server version ${versionLabel} does not support a non-zero Database_Index`,
        )
      }
      const clusterDatabaseId = clusterDbSupported ? db : 0

      // Valkey 9 clusters expose the count as `cluster-databases` with fall back to `databases`.
      if (clusterDatabaseId > 0) {
        const clusterDatabasesCount = await getDatabasesCount(
          standaloneClient,
          ["cluster-databases", "databases"],
        )
        if (clusterDatabasesCount !== null && clusterDatabaseId >= clusterDatabasesCount) {
          throw new ConnectionRejectedError(
            `Database_Index ${db} is out of range: this cluster has cluster-databases = ` +
            `${clusterDatabasesCount} (valid range 0..${clusterDatabasesCount - 1})`,
          )
        }
      }

      const { discoveredClusterNodes } = probed
      // The discovery client was never in `clients`. Clear the variable first,
      // so the catch block does not close it twice.
      const discovery = standaloneClient
      standaloneClient = undefined
      discovery.close()

      // One cluster client for this connectionId, with the nonce as its name.
      const clientName = mintClientName()
      const clusterClient = await createClusterValkeyClient({
        addresses,
        credentials,
        profile,
        databaseId: clusterDatabaseId,
        clientName,
      })

      let committed = false
      try {
        // Read the connect reply first. The reads catch their own errors, so
        // they cannot fail the connect, but they wait on the network.
        const reply = await readConnectReply(clusterClient, connectionId, ["cluster-databases", "databases"])

        // The cluster id: the collector that finds the nonce, an open
        // record of this user with a proof, or a new server id. The record is
        // chosen with no wait after the collector checks, and the commit joins
        // it with no `await` in between. A record that waits for its first
        // member is invisible to `findRecord`, and a record whose last member
        // leaves is removed, so a wait here would split one cluster into two
        // ids, or join a removed record.
        const { clusterId, collectorName, record } = await resolveClusterId({
          scope: ctx.recordScope,
          valkeyUser,
          seed: endpoint,
          topology: discoveredClusterNodes,
          nonce: clientName,
        }, getCollectorDeps())

        commitReplacement(ctx, connectionId, replaced, {
          client: clusterClient, clusterId, clientName, collectorName, valkeyUser, db: clusterDatabaseId, address: clientAddress,
        }, () => joinRecord(record, { owner: ctx, connectionId, seed: endpoint }))
        committed = true

        sendClusterReply(ctx, ws, {
          connectionId, clusterId, seedAddress: endpoint, discoveredClusterNodes: record.topology, reply,
        })
        if (authType === "gcp-iam") {
          registerGcpTokenRefresh(clusterClient, `cluster ${clusterId}`, useTLS, verifyTlsCertificate, caCertPath)
        }
        return clusterClient
      } finally {
        if (!committed) {
          try {
            clusterClient.close()
          } catch (err) {
            console.error(`Error closing uncommitted cluster client for ${connectionId}:`, err)
          }
        }
      }
    }

    const databasesCount = await getDatabasesCount(standaloneClient)
    if (databasesCount !== null && db >= databasesCount) {
      throw new ConnectionRejectedError(
        `Database_Index ${db} is out of range: this server has databases = ` +
        `${databasesCount} (valid range 0..${databasesCount - 1})`,
      )
    }

    // Standalone path. Issue `SELECT` against the configured database AFTER
    // we know the server is standalone (cluster mode rejects `SELECT`). For
    // db > 0 we need to rebuild the client so Glide binds the connection to
    // the requested database. The first client was never in `clients`.
    if (db > 0) {
      const first = standaloneClient
      standaloneClient = undefined
      try { first.close() } catch (err) {
        console.error(`Error closing standalone probe for ${connectionId}:`, err)
      }
      standaloneClient = await createStandaloneValkeyClient({
        addresses,
        credentials,
        profile,
        databaseId: db,
        clientName: standaloneNonce,
      })
    }

    // The collector of the node, by run_id and the nonce. The reply does not change.
    const collectorName = standaloneNonce
      ? await resolveStandaloneCollector(
        { runId: probed.cluster ? undefined : probed.runId, valkeyUser, nonce: standaloneNonce },
        getCollectorDeps(),
      )
      : undefined

    const reply = await readConnectReply(standaloneClient, connectionId)

    commitReplacement(ctx, connectionId, replaced, {
      client: standaloneClient,
      valkeyUser,
      address: clientAddress,
      ...(standaloneNonce && { clientName: standaloneNonce }),
      ...(collectorName && { collectorName }),
      ...(db > 0 && { db }),
    })
    const committedClient = standaloneClient
    standaloneClient = undefined

    console.log("Connected to standalone")
    subscribe(scopedId(ctx.ownerKey, payload.connectionId), ws)
    sendStandaloneConnectFulfilled(ws, {
      connectionId,
      connectionDetails: {
        keyEvictionPolicy: reply.keyEvictionPolicy,
        jsonModuleAvailable: reply.jsonModuleAvailable,
        ...(databasesCount !== null && { databasesCount }),
      },
    })

    if (authType === "gcp-iam") registerGcpTokenRefresh(committedClient, connectionId, useTLS, verifyTlsCertificate, caCertPath)
    return committedClient
    
  } catch (err) {
    // A client that this connect made and did not commit. It was never in
    // `clients`, so the old entry, if any, is still in place.
    if (standaloneClient) {
      try {
        standaloneClient.close()
      } catch (closeErr) {
        console.error(`Error closing discovery client for ${connectionId}:`, closeErr)
      }
    }

    console.error("Error connecting to Valkey", err)
    const rawMessage = err instanceof Error ? err.message : String(err)
    // Fallback for db-switch failures the proactive CONFIG GET range check
    // couldn't catch (e.g. CONFIG GET denied by ACL): Glide's handshake
    // rejects with a ClosingError whose message carries the server's refusal.
    const isDbSwitchFailure =
      db > 0 &&
      !(err instanceof ConnectionRejectedError) &&
      /refused to switch database|DB index is out of range/i.test(rawMessage)
    const errorMessage = isDbSwitchFailure
      ? `Database_Index ${db} is not enabled on this server (it rejected SELECT ${db}). ` +
        "Check the server's configured database count with CONFIG GET databases " +
        "(or cluster-databases for Valkey 9+ clusters) and choose an index below it."
      : rawMessage
    ws.send(
      JSON.stringify({
        type: VALKEY.CONNECTION.connectRejected,
        payload: {
          errorMessage,
          connectionId,
        },
      }),
    )
    return undefined
  }
}

export async function discoverTopology(
  ws: WebSocket,
  payload: { discoveryId: string; connectionDetails: ConnectionDetails },
): Promise<void> {
  const { discoveryId, connectionDetails } = payload

  try {
    // The probe proves the credentials and reads `CLUSTER SLOTS` from the seed
    // node. No client is kept: discovery creates no owner state.
    const endpoint = normalizeEndpoint(connectionDetails.host, connectionDetails.port)
    const probed = await proveCredentials(connectionDetails, endpoint)
    if (!probed.cluster || Object.keys(probed.discoveredClusterNodes).length < 1) {
      throw new Error("Unable to discover cluster")
    }
    const { discoveredClusterNodes } = probed
    ws.send(
      JSON.stringify({
        type: VALKEY.TOPOLOGY.discoveryEndpointFulfilled,
        payload: { discoveryId, clusterNodes: discoveredClusterNodes },
      }),
    )
  } catch (err) {
    console.error("Error discovering topology", err)
    const errorMessage = err instanceof Error ? err.message : String(err)
    ws.send(
      JSON.stringify({
        type: VALKEY.TOPOLOGY.discoveryEndpointRejected,
        payload: { discoveryId, errorMessage },
      }),
    )
  }
}

/** The node's `run_id` from `INFO server`, when it is 40 hex characters. A failed read gives undefined. */
async function readRunId(client: Pick<GlideClient, "info">): Promise<string | undefined> {
  try {
    const runId = parseInfo(await client.info([InfoOptions.Server]))["run_id"]
    return isRunId(runId) ? runId : undefined
  } catch {
    return undefined
  }
}

export async function belongsToCluster(client: Pick<GlideClient, "info">): Promise<boolean> {
  const response = await client.info([InfoOptions.Cluster])
  const parsed = parseInfo(response)
  return parsed["cluster_enabled"] === "1"
}

/** What the connect reply reads from the new client. The reads do not throw. */
type ConnectReply = {
  keyEvictionPolicy: KeyEvictionPolicy
  jsonModuleAvailable: boolean
  /** Read only when `databaseKeys` is given. */
  databasesCount: number | null
}

async function readConnectReply(
  client: GlideClient | GlideClusterClient,
  connectionId: string,
  databaseKeys?: string[],
): Promise<ConnectReply> {
  const [keyEvictionPolicy, jsonModuleAvailable, databasesCount] = await Promise.all([
    getKeyEvictionPolicy(client),
    checkJsonModuleAvailability(client, connectionId),
    databaseKeys ? getDatabasesCount(client, databaseKeys) : Promise.resolve(null),
  ])
  return { keyEvictionPolicy, jsonModuleAvailable, databasesCount }
}

/**
 * Put `entry` in `clients`, and release what the `replaced` entry held. This
 * is the only step of a connect that changes the connection's entry, and it
 * has no `await`, so other actions see the old entry or the new one, never a
 * missing entry or a half-built one.
 *
 * `join` adds the connection to its new cluster record, after the entry is
 * written. When `replaced` is still the current entry (no teardown removed it
 * during the connect), the commit also:
 *
 * - ends the access sessions of the connection, so the next collector read
 *   checks the user's access again on the new client and collector;
 * - leaves the old cluster record, when the new entry has another cluster id
 *   or none;
 * - closes the old client and stops its token refresh, when no other entry
 *   of the owner uses it.
 */
function commitReplacement(
  ctx: OwnerState,
  connectionId: string,
  replaced: ClientEntry | undefined,
  entry: ClientEntry,
  join?: () => void,
): void {
  const { clients } = ctx
  const releasesOld = replaced !== undefined && clients.get(connectionId) === replaced
  clients.set(connectionId, entry)
  join?.()
  if (!releasesOld) return

  accessSessions().releaseConnection(ctx, connectionId)

  if (replaced.clusterId !== undefined && replaced.clusterId !== entry.clusterId) {
    const topology = clusterRecordOf(ctx.recordScope, replaced.clusterId)?.topology
    const kept = entry.clusterId === undefined ? undefined : clusterRecordOf(ctx.recordScope, entry.clusterId)?.topology
    if (leaveRecord(ctx, connectionId, replaced.clusterId)) {
      // The CPU baselines of nodes that the new entry does not show any more.
      Object.keys(topology ?? {})
        .filter((nodeId) => !Object.hasOwn(kept ?? {}, nodeId))
        .forEach((nodeId) => clearCpuSamples(scopedId(ctx.ownerKey, nodeId)))
    }
  }

  const oldClient = replaced.client
  if (oldClient !== entry.client && ![...clients.values()].some((other) => other.client === oldClient)) {
    unregisterGcpTokenRefresh(oldClient)
    try { oldClient.close() } catch (error) {
      console.log(`Error closing replaced client for ${connectionId}:`, error)
    }
  }
}

/** Watch the connection, and send the cluster and the connect reply to the browser. */
function sendClusterReply(
  ctx: OwnerState,
  ws: WebSocket,
  { connectionId, clusterId, seedAddress, discoveredClusterNodes, reply }: {
    connectionId: string
    clusterId: string
    /** The endpoint the user entered. */
    seedAddress: Endpoint
    discoveredClusterNodes: ClusterNodeMap
    reply: ConnectReply
  },
): void {
  subscribe(scopedId(ctx.ownerKey, connectionId), ws)
  sendAddCluster(ws, clusterId, discoveredClusterNodes)
  sendClusterConnectFulfilled(ws, {
    connectionId,
    address: seedAddress,
    connectionDetails: {
      clusterId,
      keyEvictionPolicy: reply.keyEvictionPolicy,
      jsonModuleAvailable: reply.jsonModuleAvailable,
      ...(reply.databasesCount !== null && { databasesCount: reply.databasesCount }),
    },
  })
}

/**
 * A reconnect reuses the client of a cluster connection. When no collector
 * bound the connection at its first connect (the collector was in `error`,
 * or still starting after the wait), choose and bind a collector again, with
 * the same client and nonce. A bind that passes moves the connection to the
 * collector's record, so its cluster id becomes the collector name, and ends
 * its access sessions, which hold the state of no collector.
 */
async function bindAgain(
  ctx: OwnerState,
  connectionId: string,
  entry: ClientEntry,
  { seed, topology, valkeyUser }: { seed: Endpoint; topology: ClusterNodeMap; valkeyUser: string },
): Promise<{ clusterId: string; collectorName: string | undefined }> {
  const current = { clusterId: entry.clusterId!, collectorName: entry.collectorName }
  if (entry.collectorName || !entry.clientName) return current
  const resolved = await resolveClusterId({
    scope: ctx.recordScope, valkeyUser, seed, topology, nonce: entry.clientName,
  }, getCollectorDeps())
  if (!resolved.collectorName || ctx.clients.get(connectionId) !== entry) return current
  leaveRecord(ctx, connectionId, current.clusterId)
  joinRecord(resolved.record, { owner: ctx, connectionId, seed })
  accessSessions().releaseConnection(ctx, connectionId)
  return { clusterId: resolved.clusterId, collectorName: resolved.collectorName }
}

function sendStandaloneConnectFulfilled(ws: WebSocket, payload: StandaloneConnectFulfilledPayload) {
  ws.send(JSON.stringify({ type: VALKEY.CONNECTION.standaloneConnectFulfilled, payload }))
}

/** One node entry of a `CLUSTER SLOTS` slot range: host, port and node id. */
const readSlotNode = (raw: unknown): { host: string; port: number; id: string } => {
  if (!Array.isArray(raw)) throw new Error("CLUSTER SLOTS node is not an array")
  const [host, port, id] = raw
  if (typeof host !== "string" || !Number.isInteger(port) || !isValkeyNodeId(id)) {
    throw new Error("CLUSTER SLOTS node has an invalid host, port or node id")
  }
  return { host, port, id }
}

/**
 * Read the cluster topology from `CLUSTER SLOTS`.
 *
 * Every node id must be 40 hex characters (`isValkeyNodeId`). One invalid
 * entry rejects the whole reply, so no Valkey string becomes a key before
 * it is checked.
 *
 * @returns the primaries keyed by `<host>-<port>` with their node id and
 * replicas, the id of the first primary, and the set of all node ids.
 */
export async function discoverCluster(
  client: Pick<GlideClient | GlideClusterClient | AuthProbe, "customCommand">,
  payload: { connectionDetails: DiscoveryDetails, connectionId?: string;},
)  {
  try {
    const response = await client.customCommand(["CLUSTER", "SLOTS"])
    if (!Array.isArray(response) || response.length === 0) throw new Error("Empty CLUSTER SLOTS reply")

    const nodeIds = new Set<string>()
    const discoveredClusterNodes: Record<string, {
      id: string;
      host: string;
      port: number;
      username?: string,
      replicas: { id: string; host: string; port: number }[];
    }> = {}
    let clusterId: string | undefined

    for (const slotRange of response) {
      if (!Array.isArray(slotRange) || slotRange.length < 3) throw new Error("CLUSTER SLOTS range has no node")
      const [, , ...rawNodes] = slotRange
      const [primary, ...replicas] = rawNodes.map(readSlotNode)
      clusterId ??= primary.id
      nodeIds.add(primary.id)
      // The same key as the connection id and the collector node id: the
      // normalized (lower-case) host and the port.
      const primaryKey = nodeIdOf(primary.host, primary.port)

      if (!Object.hasOwn(discoveredClusterNodes, primaryKey)) {
        discoveredClusterNodes[primaryKey] = {
          id: primary.id,
          host: primary.host,
          port: primary.port,
          username: payload.connectionDetails.username,
          ...(payload.connectionDetails.authType === "iam" && {
            authType: "iam" as const,
            awsRegion: payload.connectionDetails.awsRegion,
            awsReplicationGroupId: payload.connectionDetails.awsReplicationGroupId,
          }),
          ...(payload.connectionDetails.authType === "gcp-iam" && {
            authType: "gcp-iam" as const,
          }),
          replicas: [],
        }
      }
      // add replicas under their primary
      replicas.forEach(({ host, port, id }) => {
        nodeIds.add(id)
        const known = discoveredClusterNodes[primaryKey].replicas
        // avoid duplicates
        if (!known.some((r) => r.id === id)) known.push({ id, host, port })
      })
    }

    return { discoveredClusterNodes, clusterId, nodeIds }
  } catch (err) {
    console.error("Error discovering cluster:", err)
    throw new Error("Failed to discover cluster") 
  }
}

function sendAddCluster(
  ws: WebSocket,
  clusterId: string,
  clusterNodes: ClusterNodeMap,
) {
  ws.send(
    JSON.stringify({
      type: VALKEY.CLUSTER.addCluster,
      payload: { clusterId, clusterNodes },
    }),
  )
}

function sendClusterConnectFulfilled(ws: WebSocket, payload: ClusterConnectFulfilledPayload) {
  ws.send(JSON.stringify({ type: VALKEY.CONNECTION.clusterConnectFulfilled, payload }))
}

/**
 * The owner's existing client for this connectionId, if any. `clients` holds
 * only the clients of one owner (one Valkey user on one deployment), so a hit
 * is a client this identity already opened to this deployment. Reuse is by id
 * only; the caller proved the credentials with a fresh AUTH first.
 */
const sameAddress = (a: { host: string; port: number }, b: { host: string; port: number }): boolean =>
  a.host === b.host && a.port === b.port

export function getExistingConnection(
  payload: { connectionId: string, isRetry?: boolean },
  clients: OwnerState["clients"],
): ReturnType<OwnerState["clients"]["get"]> {
  // If the frontend is retrying a broken connection, it's not a duplicate
  if (payload.isRetry) return undefined
  return clients.get(payload.connectionId)
}

/**
 * Close an owner's client for `connectionId` when no other entry shares it.
 *
 * The cluster record keeps the topology while another member uses it. The
 * owner's CPU baselines go when the owner has no member left in the record.
 * The access sessions of the connection end.
 */
export function teardownConnection(
  ctx: OwnerState,
  connectionId: string,
) {
  const { clients, ownerKey } = ctx
  accessSessions().releaseConnection(ctx, connectionId)

  const connection = clients.get(connectionId)
  clients.delete(connectionId)

  if (connection && ![...clients.values()].some((c) => c.client === connection.client)) {
    unregisterGcpTokenRefresh(connection.client)
    try {
      connection.client.close()
    } catch (error) {
      console.error(`Error closing connection ${connectionId}:`, error)
    }
  }

  if (connection?.clusterId) {
    const { clusterId } = connection
    const topology = clusterRecordOf(ctx.recordScope, clusterId)?.topology
    if (leaveRecord(ctx, connectionId, clusterId)) {
      Object.keys(topology ?? {}).forEach((nodeId) => clearCpuSamples(scopedId(ownerKey, nodeId)))
    }
  }

  removeOwnerStateIfUnused(ctx)
}
