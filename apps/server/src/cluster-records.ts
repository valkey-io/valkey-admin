/**
 * Cluster records: the topology of one cluster, shared by the cluster
 * connections of one Valkey user with one client profile that reach it.
 *
 * A record is keyed by the record scope of its owners (`recordScopeOf`: the
 * Valkey user and the client profile key) and the cluster id.
 * The cluster id is the collector name when a collector bound the
 * connection (rule 1), or a server id (`~` and 8 characters) minted here.
 * A connection joins a server-id record only with a proof that it reaches
 * the same cluster:
 *
 * - Rule 2: the record has the connection's seed, and at least half of the
 *   primary node ids match (the larger set counts).
 * - Rule 3, for a seed that is not a seed of the record: the record's
 *   topology lists the connection's seed, and the connection's topology
 *   lists one of the record's seeds. Each topology
 *   comes from that connection's own client, so a fake server cannot pass
 *   both sides.
 *
 * A record named after a collector is never matched by rules 2 and 3.
 * A match shares only the topology and the name, never a client. The record
 * goes away when its last member leaves.
 */
import crypto from "node:crypto"
import { isValkeyNodeId, normalizeEndpoint, toNodeId, type Endpoint } from "valkey-common"
import type { OwnerState } from "./owner"

/**
 * One primary of a cluster topology, from `CLUSTER SLOTS`, with the
 * connection's auth fields. It holds no client setting: a topology is shared
 * by the members of a record, and each member has its own client.
 */
export type NodeInfo = {
  /** The Valkey node id (40 hex), when it came from `CLUSTER SLOTS`. */
  id?: string;
  host: string;
  port: number | string;
  username?: string;
  replicas?: { id: string; host: string; port: number }[];
  authType?: "password" | "iam" | "gcp-iam";
  awsRegion?: string;
  awsReplicationGroupId?: string;
}

/** The primaries of a cluster, keyed by node id (`<host>-<port>`). */
export type ClusterNodeMap = Record<string, NodeInfo>;

/** A server id: `~` and 8 characters from `[a-z0-9]`. A collector name cannot start with `~`. */
export const SERVER_ID_PATTERN = /^~[a-z0-9]{8}$/
const SERVER_ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789"

export type RecordMember = { owner: OwnerState; connectionId: string; seed: Endpoint }

export type ClusterRecord = {
  clusterId: string
  /** The record scope of the members' owners (`OwnerState.recordScope`). */
  scope: string
  /** The collector that bound a connection of this record (rule 1), or undefined for a server id. */
  collectorName: string | undefined
  topology: ClusterNodeMap
  /** The node ids of the primaries that serve slots. */
  nodeIds: Set<string>
  /** `ownerKey|connectionId` -> member */
  members: Map<string, RecordMember>
  /** The order of the latest join. Several matches go to the highest. */
  lastConnectAt: number
}

let connectSeq = 0

/** record scope -> clusterId -> record */
const clusters = new Map<string, Map<string, ClusterRecord>>()

export const mintServerId = (): string => {
  const bytes = crypto.randomBytes(8)
  return `~${[...bytes].map((b) => SERVER_ID_ALPHABET[b % SERVER_ID_ALPHABET.length]).join("")}`
}

/** The validated node ids of the primaries in a topology. */
export const primaryNodeIds = (topology: ClusterNodeMap): Set<string> =>
  new Set(Object.values(topology).map((n) => n.id).filter((id): id is string => isValkeyNodeId(id)))

const safeNormalize = (host: string, port: string | number): Endpoint | undefined => {
  try {
    return normalizeEndpoint(host, port)
  } catch {
    return undefined
  }
}

const sameEndpoint = (a: Endpoint, b: Endpoint) => a.host === b.host && a.port === b.port

/** Every address that a topology lists, primaries and replicas, normalized. */
const endpointsOf = (topology: ClusterNodeMap): Endpoint[] => Object.values(topology)
  .flatMap((n) => [safeNormalize(n.host, n.port), ...(n.replicas ?? []).map((r) => safeNormalize(r.host, r.port))])
  .filter((e): e is Endpoint => e !== undefined)

const lists = (topology: ClusterNodeMap, endpoint: Endpoint) => endpointsOf(topology).some((e) => sameEndpoint(e, endpoint))

const seedsOf = (record: ClusterRecord): Endpoint[] => [...record.members.values()].map((m) => m.seed)

const hasSeed = (record: ClusterRecord, seed: Endpoint) => seedsOf(record).some((s) => sameEndpoint(s, seed))

/** Rule 2: the share of matching primary node ids, against the larger of the two sets. */
const nodeIdMatch = (a: Set<string>, b: Set<string>) => {
  const larger = Math.max(a.size, b.size)
  if (larger === 0) return 0
  return [...a].filter((id) => b.has(id)).length / larger
}

const recordsOf = (scope: string): ClusterRecord[] => [...(clusters.get(scope)?.values() ?? [])]

/**
 * The server-id record of `scope` that a connection through `seed` with
 * `topology` joins, by rule 2 and then rule 3. Several matches go to the
 * latest connect.
 */
export const findRecord = (scope: string, seed: Endpoint, topology: ClusterNodeMap): ClusterRecord | undefined => {
  const nodeIds = primaryNodeIds(topology)
  const candidates = recordsOf(scope).filter((r) => r.collectorName === undefined && r.members.size > 0)
  const latest = (records: ClusterRecord[]) => records.sort((a, b) => b.lastConnectAt - a.lastConnectAt)[0]
  const rule2 = candidates.filter((r) => hasSeed(r, seed) && nodeIdMatch(r.nodeIds, nodeIds) >= 0.5)
  if (rule2.length > 0) return latest(rule2)
  // Rule 3 is for another seed. A known seed that fails rule 2 is a rebuilt cluster at the same address.
  const rule3 = candidates.filter((r) => !hasSeed(r, seed) && lists(r.topology, seed) && seedsOf(r).some((s) => lists(topology, s)))
  return rule3.length > 0 ? latest(rule3) : undefined
}

/**
 * The record for a new cluster id: the collector's record of `scope`
 * (created when missing), or a new server-id record.
 */
export const recordFor = ({ scope, topology, collectorName }: {
  scope: string
  seed: Endpoint
  topology: ClusterNodeMap
  collectorName: string | undefined
}): ClusterRecord => {
  let byId = clusters.get(scope)
  if (!byId) {
    byId = new Map()
    clusters.set(scope, byId)
  }
  if (collectorName !== undefined) {
    const existing = byId.get(collectorName)
    if (existing) return existing
  }
  let clusterId = collectorName ?? mintServerId()
  while (collectorName === undefined && byId.has(clusterId)) clusterId = mintServerId()
  const record: ClusterRecord = {
    clusterId, scope, collectorName, topology, nodeIds: primaryNodeIds(topology), members: new Map(), lastConnectAt: ++connectSeq,
  }
  byId.set(clusterId, record)
  return record
}

const memberKey = (ownerKey: string, connectionId: string) => `${ownerKey}|${connectionId}`

/** Add a connection to a record. */
export const joinRecord = (record: ClusterRecord, member: RecordMember): void => {
  record.members.set(memberKey(member.owner.ownerKey, member.connectionId), member)
  record.lastConnectAt = ++connectSeq
}

/** Replace the topology and the node ids together. */
export const setTopology = (record: ClusterRecord, topology: ClusterNodeMap): void => {
  record.topology = topology
  record.nodeIds = primaryNodeIds(topology)
}

/**
 * Remove a connection from its record. When the record has no member left,
 * it goes. Returns true when the owner has no member left in the record, so
 * the caller can clear the owner's samples.
 */
export const leaveRecord = (owner: OwnerState, connectionId: string, clusterId: string): boolean => {
  const byId = clusters.get(owner.recordScope)
  const record = byId?.get(clusterId)
  if (!record || !record.members.delete(memberKey(owner.ownerKey, connectionId))) return false
  const ownerLeft = ![...record.members.values()].some((m) => m.owner.ownerKey === owner.ownerKey)
  if (record.members.size === 0) {
    byId!.delete(clusterId)
    if (byId!.size === 0) clusters.delete(owner.recordScope)
  }
  return ownerLeft
}

export const clusterRecordOf = (scope: string, clusterId: string): ClusterRecord | undefined =>
  clusters.get(scope)?.get(clusterId)

/** The topology of the cluster of `clusterId` for `owner`, from its record. */
export const topologyOf = (owner: OwnerState, clusterId: string): ClusterNodeMap | undefined =>
  clusterRecordOf(owner.recordScope, clusterId)?.topology

/** True when `nodeId` names a primary in `topology`. Only own keys count. */
export const isPrimaryOf = (topology: ClusterNodeMap | undefined, nodeId: unknown): nodeId is string =>
  typeof nodeId === "string" && topology !== undefined && Object.hasOwn(topology, nodeId)

/**
 * The node of a cluster connection that its pages use when they name no node:
 * the topology key of the seed, or the first primary when the seed is not a
 * primary under that name (a hostname alias, or `localhost` for nodes that
 * announce `127.0.0.1`).
 */
export const seedNodeIdOf = (topology: ClusterNodeMap | undefined, connectionId: string): string | undefined => {
  if (!topology) return undefined
  const seed = toNodeId(connectionId)
  return Object.hasOwn(topology, seed) ? seed : Object.keys(topology)[0]
}

/** Every record, for the topology refresh. */
export const allClusterRecords = (): ClusterRecord[] => [...clusters.values()].flatMap((byId) => [...byId.values()])

/** Tests only. */
export const _resetClusterRecords = () => clusters.clear()
