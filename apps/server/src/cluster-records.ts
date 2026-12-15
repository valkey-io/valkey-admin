/**
 * Cluster records: the topology of one cluster, shared by the cluster
 * connections of one Valkey user that reach it.
 *
 * A record is keyed by the Valkey user (`identityOf`) and the cluster id.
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
 *
 * For now, each member owner keeps a copy of the topology in its
 * `clusterNodesRegistry`, for the old readers (per-user collectors, data
 * actions). `setTopology` and `leaveRecord` keep the copies in step.
 */
import crypto from "node:crypto"
import { isValkeyNodeId, normalizeEndpoint, toNodeId, type Endpoint } from "valkey-common"
import type { ClusterNodeMap } from "./metrics-orchestrator"
import type { OwnerState } from "./owner"

/** A server id: `~` and 8 characters from `[a-z0-9]`. A collector name cannot start with `~`. */
export const SERVER_ID_PATTERN = /^~[a-z0-9]{8}$/
const SERVER_ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789"

export type RecordMember = { owner: OwnerState; connectionId: string; seed: Endpoint }

export type ClusterRecord = {
  clusterId: string
  identity: string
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

/** identity -> clusterId -> record */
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

const recordsOf = (identity: string): ClusterRecord[] => [...(clusters.get(identity)?.values() ?? [])]

/**
 * The server-id record of `identity` that a connection through `seed` with
 * `topology` joins, by rule 2 and then rule 3. Several matches go to the
 * latest connect.
 */
export const findRecord = (identity: string, seed: Endpoint, topology: ClusterNodeMap): ClusterRecord | undefined => {
  const nodeIds = primaryNodeIds(topology)
  const candidates = recordsOf(identity).filter((r) => r.collectorName === undefined && r.members.size > 0)
  const latest = (records: ClusterRecord[]) => records.sort((a, b) => b.lastConnectAt - a.lastConnectAt)[0]
  const rule2 = candidates.filter((r) => hasSeed(r, seed) && nodeIdMatch(r.nodeIds, nodeIds) >= 0.5)
  if (rule2.length > 0) return latest(rule2)
  // Rule 3 is for another seed. A known seed that fails rule 2 is a rebuilt cluster at the same address.
  const rule3 = candidates.filter((r) => !hasSeed(r, seed) && lists(r.topology, seed) && seedsOf(r).some((s) => lists(topology, s)))
  return rule3.length > 0 ? latest(rule3) : undefined
}

/**
 * The record for a new cluster id: the collector's record of `identity`
 * (created when missing), or a new server-id record.
 */
export const recordFor = ({ identity, topology, collectorName }: {
  identity: string
  seed: Endpoint
  topology: ClusterNodeMap
  collectorName: string | undefined
}): ClusterRecord => {
  let byId = clusters.get(identity)
  if (!byId) {
    byId = new Map()
    clusters.set(identity, byId)
  }
  if (collectorName !== undefined) {
    const existing = byId.get(collectorName)
    if (existing) return existing
  }
  let clusterId = collectorName ?? mintServerId()
  while (collectorName === undefined && byId.has(clusterId)) clusterId = mintServerId()
  const record: ClusterRecord = {
    clusterId, identity, collectorName, topology, nodeIds: primaryNodeIds(topology), members: new Map(), lastConnectAt: ++connectSeq,
  }
  byId.set(clusterId, record)
  return record
}

const memberKey = (ownerKey: string, connectionId: string) => `${ownerKey}|${connectionId}`

/** Add a connection to a record, and write the record's topology into its owner's view. */
export const joinRecord = (record: ClusterRecord, member: RecordMember): void => {
  record.members.set(memberKey(member.owner.ownerKey, member.connectionId), member)
  record.lastConnectAt = ++connectSeq
  member.owner.clusterNodesRegistry.set(record.clusterId, record.topology)
}

/** Replace the topology and the node ids together, and every member owner's view. */
export const setTopology = (record: ClusterRecord, topology: ClusterNodeMap): void => {
  record.topology = topology
  record.nodeIds = primaryNodeIds(topology)
  for (const { owner } of record.members.values()) owner.clusterNodesRegistry.set(record.clusterId, topology)
}

/**
 * Remove a connection from its record. When the owner has no member left in
 * the record, its view and its stored password for the record go. When the
 * record has no member left, it goes. Returns true when the owner left the
 * record, so the caller can clear the owner's samples.
 */
export const leaveRecord = (owner: OwnerState, connectionId: string, clusterId: string): boolean => {
  const byId = clusters.get(owner.identity)
  const record = byId?.get(clusterId)
  if (!record || !record.members.delete(memberKey(owner.ownerKey, connectionId))) return false
  // By key: callers pass copies of the owner state (`{ ...state, ... }`) that share its maps.
  const ownerLeft = ![...record.members.values()].some((m) => m.owner.ownerKey === owner.ownerKey)
  if (ownerLeft) {
    owner.clusterNodesRegistry.delete(clusterId)
    owner.clusterCredentials.delete(clusterId)
  }
  if (record.members.size === 0) {
    byId!.delete(clusterId)
    if (byId!.size === 0) clusters.delete(owner.identity)
  }
  return ownerLeft
}

export const clusterRecordOf = (identity: string, clusterId: string): ClusterRecord | undefined =>
  clusters.get(identity)?.get(clusterId)

/**
 * The topology of the cluster of `clusterId` for `owner`: the record's, or the
 * owner's own view when the cluster has no record (the env owner's
 * preconfigured cluster).
 */
export const topologyOf = (owner: OwnerState, clusterId: string): ClusterNodeMap | undefined =>
  clusterRecordOf(owner.identity, clusterId)?.topology ?? owner.clusterNodesRegistry.get(clusterId)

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
