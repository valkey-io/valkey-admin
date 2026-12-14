import net from "node:net"
import { InfoOptions } from "@valkey/valkey-glide"
import { Subject, timer } from "rxjs"
import { exhaustMap } from "rxjs/operators"
import { buildNormalizedConnectionId, isRunId, isValkeyNodeId, toNodeId } from "valkey-common"

/** The most nodes that one topology may have. A larger reply is not valid. */
export const MAX_TOPOLOGY_NODES = 1000
/** A collected node that stays out of the targets this long is removed. */
export const REMOVE_AFTER_MS = 60_000

/** A `CLUSTER SHARDS` or `INFO server` reply that is not valid. The message has no value from the reply. */
export class TopologyError extends Error {
  constructor(message) {
    super(message)
    this.name = "TopologyError"
  }
}

const HEALTH = new Set(["online", "failed", "loading"])
const HOSTNAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,252})$/

/** The node id of an address, as the server builds it: `<host>-<port>`, sanitized, with the host in lower case. */
export const nodeIdOf = (host, port) => toNodeId(buildNormalizedConnectionId(host, port))

const isHost = (value) => typeof value === "string" && (HOSTNAME.test(value) || net.isIP(value) !== 0)
const isPort = (value) => Number.isInteger(value) && value >= 1 && value <= 65535

/**
 * Glide returns each map of `CLUSTER SHARDS` as a list of `{ key, value }`.
 * The fields go into a `Map`, so no name from the reply becomes an object key.
 */
const toFields = (raw) => {
  if (Array.isArray(raw)) {
    if (!raw.every((entry) => entry !== null && typeof entry === "object" && "key" in entry && "value" in entry)) {
      throw new TopologyError("CLUSTER SHARDS has an entry that is not a map")
    }
    return new Map(raw.map(({ key, value }) => [String(key), value]))
  }
  if (raw !== null && typeof raw === "object") return new Map(Object.entries(raw))
  throw new TopologyError("CLUSTER SHARDS has an entry that is not a map")
}

const toRole = (role) => {
  if (role === "master" || role === "primary") return "primary"
  if (role === "replica" || role === "slave") return "replica"
  return "unknown"
}

/**
 * Read the nodes from a `CLUSTER SHARDS` reply.
 *
 * Every node id must be 40 hex characters, and every address must be a host
 * name or an IP address with a valid port. One node that is not valid rejects
 * the whole reply, as for `CLUSTER SLOTS` on the server.
 *
 * @param {unknown} reply
 * @param {{ tls?: boolean }} [options] - with TLS, the port is `tls-port`.
 * @returns {{ nodeId: string, host: string, port: number, valkeyNodeId: string,
 *   role: "primary" | "replica" | "unknown", health: string, hasSlots: boolean }[]}
 */
export const parseClusterShards = (reply, { tls = false } = {}) => {
  if (!Array.isArray(reply)) throw new TopologyError("CLUSTER SHARDS is not a list")
  const nodes = []
  const seenNodeIds = new Set()
  const seenValkeyIds = new Set()
  for (const rawShard of reply) {
    const shard = toFields(rawShard)
    const slots = shard.get("slots")
    const shardNodes = shard.get("nodes")
    if (!Array.isArray(slots) || !Array.isArray(shardNodes)) throw new TopologyError("CLUSTER SHARDS has a shard with no slots or nodes list")
    for (const rawNode of shardNodes) {
      if (nodes.length >= MAX_TOPOLOGY_NODES) throw new TopologyError(`CLUSTER SHARDS has more than ${MAX_TOPOLOGY_NODES} nodes`)
      const fields = toFields(rawNode)
      const valkeyNodeId = fields.get("id")
      if (!isValkeyNodeId(valkeyNodeId)) throw new TopologyError("CLUSTER SHARDS has a node with an invalid node id")
      const endpoint = fields.get("endpoint")
      const host = typeof endpoint === "string" && endpoint !== "" && endpoint !== "?" ? endpoint : fields.get("ip")
      const port = tls && fields.has("tls-port") ? fields.get("tls-port") : fields.get("port")
      if (!isHost(host) || !isPort(port)) throw new TopologyError("CLUSTER SHARDS has a node with an invalid address")
      const nodeId = nodeIdOf(host, port)
      if (seenNodeIds.has(nodeId) || seenValkeyIds.has(valkeyNodeId)) throw new TopologyError("CLUSTER SHARDS lists one node twice")
      seenNodeIds.add(nodeId)
      seenValkeyIds.add(valkeyNodeId)
      const health = fields.get("health")
      nodes.push({
        nodeId,
        host,
        port,
        valkeyNodeId,
        role: toRole(fields.get("role")),
        health: HEALTH.has(health) ? health : "unknown",
        hasSlots: slots.length > 0,
      })
    }
  }
  return nodes
}

/** Read `run_id` from an `INFO server` reply. It must be 40 hex characters. */
export const parseRunId = (raw) => {
  const line = String(raw ?? "").split(/\r?\n/).find((l) => l.startsWith("run_id:"))
  const runId = line?.slice("run_id:".length).trim()
  if (!isRunId(runId)) throw new TopologyError("INFO server has no valid run_id")
  return runId
}

// `lastTargetAt` is internal to the removal timer.
const withoutLastTargetAt = (node) => {
  const copy = { ...node }
  delete copy.lastTargetAt
  return copy
}

const isTarget = (node) => node.role === "primary" && node.hasSlots && node.health === "online"
const toTarget = ({ nodeId, host, port }) => ({ nodeId, host, port })

/**
 * Keep the topology that the collector polls.
 *
 * For a cluster, each `refresh` reads `CLUSTER SHARDS` through the cluster
 * client. The targets are the online primaries that serve slots. A collected
 * node that stays out of the targets for `REMOVE_AFTER_MS` is removed, and
 * `changes$` names it once, so its writers and OTel provider can close. A node
 * that is out of the reply for `REMOVE_AFTER_MS` leaves the topology.
 *
 * For a standalone seed, the seed is the one target. Each `refresh` reads
 * `INFO server` and keeps the latest `run_id`.
 *
 * A reply that is not valid, or a failed read, keeps the last topology.
 *
 * @param {object} options
 * @param {object} options.client - the collector's Glide client
 * @param {"cluster" | "standalone"} options.mode
 * @param {{ host: string, port: number }} options.seed
 * @param {boolean} [options.tls]
 * @param {() => number} [options.now]
 * @param {{ warn: Function }} options.log
 */
export const makeTopologyTracker = ({ client, mode, seed, tls = false, now = Date.now, log }) => {
  /** nodeId -> node, in reply order. */
  let nodes = new Map()
  const changes$ = new Subject()
  let warned = false

  const warnOnce = (message) => {
    if (warned) return
    warned = true
    log.warn(`${message}. The collector keeps the last topology.`)
  }

  if (mode === "standalone") {
    const nodeId = nodeIdOf(seed.host, seed.port)
    nodes.set(nodeId, {
      nodeId, host: seed.host, port: seed.port, valkeyNodeId: null, runId: null,
      role: "primary", health: "online", collected: true, removed: false, lastSeenAt: null,
    })
  }

  const refreshStandalone = async () => {
    const [node] = nodes.values()
    let runId
    try {
      runId = parseRunId(await client.info([InfoOptions.Server]))
    } catch (err) {
      warnOnce(err instanceof TopologyError ? err.message : "INFO server failed")
      return
    }
    warned = false
    nodes.set(node.nodeId, { ...node, runId, lastSeenAt: now() })
  }

  const refreshCluster = async () => {
    let parsed
    try {
      parsed = parseClusterShards(await client.customCommand(["CLUSTER", "SHARDS"]), { tls })
    } catch (err) {
      warnOnce(err instanceof TopologyError ? err.message : "CLUSTER SHARDS failed")
      return
    }
    warned = false
    const t = now()
    const previousTargets = targets().map((n) => n.nodeId).join(",")
    const removedNodeIds = []
    const next = new Map()

    for (const node of parsed) {
      const before = nodes.get(node.nodeId)
      const collected = isTarget(node)
      const lastTargetAt = collected ? t : before?.lastTargetAt ?? null
      const removed = !collected && lastTargetAt !== null && t - lastTargetAt >= REMOVE_AFTER_MS
      if (removed && !before?.removed) removedNodeIds.push(node.nodeId)
      next.set(node.nodeId, { ...node, runId: null, collected, removed, lastTargetAt, lastSeenAt: t })
    }
    for (const [nodeId, before] of nodes) {
      if (next.has(nodeId)) continue
      const goneFor = t - before.lastSeenAt
      const removable = before.lastTargetAt !== null && !before.removed
      if (goneFor >= REMOVE_AFTER_MS) {
        if (removable) removedNodeIds.push(nodeId)
        continue
      }
      next.set(nodeId, { ...before, collected: false })
    }
    nodes = next

    if (removedNodeIds.length > 0 || targets().map((n) => n.nodeId).join(",") !== previousTargets) {
      changes$.next({ targets: targets(), removedNodeIds })
    }
  }

  const refresh = () => (mode === "standalone" ? refreshStandalone() : refreshCluster())

  /** The nodes to collect now: `{ nodeId, host, port }`. */
  const targets = () => [...nodes.values()].filter((n) => n.collected).map(toTarget)

  /** Every node, for `GET /topology`. */
  const topology = () => [...nodes.values()].map(withoutLastTargetAt)

  /** One node by its `nodeId`, or `undefined`. */
  const get = (nodeId) => {
    const node = nodes.get(nodeId)
    return node ? withoutLastTargetAt(node) : undefined
  }

  /** Refresh once at once, then every `intervalMs`. Returns a stop function. */
  const start = (intervalMs) => {
    const sub = timer(0, intervalMs).pipe(exhaustMap(() => refresh())).subscribe()
    return () => sub.unsubscribe()
  }

  return { refresh, start, targets, topology, get, changes$ }
}
