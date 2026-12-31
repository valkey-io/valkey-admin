import { VALKEY } from "valkey-common"
import { CONNECTION_TEARDOWN_DELAY_MS } from "valkey-common"
import { findOwnerState, type OwnerState } from "./owner"
import { getWatcherCount, scopedId } from "./node-watchers"
import { teardownConnection } from "./connection"
import { isPrimaryOf, topologyOf } from "./cluster-records"

/**
 * What one browser WebSocket may act on.
 *
 * A socket may act only on Valkey connections it opened itself with
 * credentials that Valkey accepted. Each bound connection records the owner
 * identity it authenticated as, and every action resolves to that owner's
 * state. This replaces the old cookie sessions.
 */
export type SocketBinding = {
  /** connectionId → owner key */
  connections: Map<string, string>
}

export const createSocketBinding = (): SocketBinding => ({
  connections: new Map(),
})

/** Bind a connection to the socket. Returns the owner it was bound to before, if that was another owner. */
export const bindConnection = (binding: SocketBinding, ownerKey: string, connectionId: string): string | undefined => {
  const previous = binding.connections.get(connectionId)
  binding.connections.set(connectionId, ownerKey)
  return previous !== undefined && previous !== ownerKey ? previous : undefined
}

export const unbindConnection = (binding: SocketBinding, connectionId: string): void => {
  binding.connections.delete(connectionId)
}

type ActionLike = {
  type: string
  payload?: { connectionId?: string; clusterId?: unknown; nodeId?: unknown; connectionDetails?: unknown }
}

export type ResolvedAction =
  /**
   * A connect or a discovery. The owner is not known yet: it depends on the
   * endpoint that the AUTH probe succeeds against. `connectPending` picks it
   * after the probe.
   */
  | { ok: true; connect: true; ownerKey?: undefined; state?: undefined }
  | { ok: true; connect?: false; ownerKey: string; state: OwnerState }
  | { ok: false; reason: string }

/**
 * Decide which owner's state an action runs against, or reject it.
 *
 * - A connect or a discovery carries connection details and no owner yet. The
 *   handler proves the credentials and then picks the owner. The connection is
 *   bound to the socket only after Valkey accepts the credentials.
 * - Any other action must name a connectionId bound on this socket. A
 *   clusterId is accepted only if it is the cluster of that connection. An
 *   empty clusterId counts as absent.
 * - A nodeId is accepted only on a cluster connection, and only when it is a
 *   primary in the topology of that connection's cluster. The handler takes
 *   the node's address from that topology, never from the request.
 */
export const resolveAction = (
  binding: SocketBinding,
  action: ActionLike,
  lookup: (ownerKey: string) => OwnerState | undefined = findOwnerState,
): ResolvedAction => {
  const payload = action.payload ?? {}

  if (action.type === VALKEY.CONNECTION.connectPending || action.type === VALKEY.TOPOLOGY.discoveryEndpointPending) {
    const details = payload.connectionDetails
    if (!details || typeof details !== "object") return { ok: false, reason: "missing connection details" }
    return { ok: true, connect: true }
  }

  const { connectionId } = payload
  if (typeof connectionId !== "string" || connectionId.length === 0) {
    return { ok: false, reason: "missing connectionId" }
  }
  const ownerKey = binding.connections.get(connectionId)
  if (ownerKey === undefined) return { ok: false, reason: `connection ${connectionId} is not bound to this socket` }
  const state = lookup(ownerKey)
  if (!state) return { ok: false, reason: `no state for the owner of ${connectionId}` }

  const connectionCluster = state.clients.get(connectionId)?.clusterId
  const { clusterId, nodeId } = payload
  if (clusterId && connectionCluster !== clusterId) {
    return { ok: false, reason: `connection ${connectionId} is not part of cluster ${String(clusterId)}` }
  }
  if (nodeId !== undefined) {
    if (!connectionCluster) return { ok: false, reason: `connection ${connectionId} is not a cluster connection` }
    if (!isPrimaryOf(topologyOf(state, connectionCluster), nodeId)) {
      return { ok: false, reason: `node ${String(nodeId)} is not a primary of cluster ${connectionCluster}` }
    }
  }
  return { ok: true, ownerKey, state }
}

/**
 * Tear down an owner's connection after the teardown delay, unless a socket
 * watches it again in that time.
 */
export const scheduleRelease = (state: OwnerState, connectionId: string): void => {
  setTimeout(() => {
    if (getWatcherCount(scopedId(state.ownerKey, connectionId)) === 0) {
      teardownConnection(state, connectionId)
    }
  }, CONNECTION_TEARDOWN_DELAY_MS)
}
