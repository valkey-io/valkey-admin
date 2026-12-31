/**
 * The collector of a user connection: the handle that bound it at connect,
 * its access sessions, and the signed calls that read its data.
 *
 * `collectors.ts` sets the supervisor at start-up. Until then, and with no
 * collector file, every feature is `not-configured`.
 */
import { collectorFetch, type CollectorTarget } from "./actions/utils"
import { createAccessSessions, recheckMsFromEnv, type AccessSessionDeps, type AccessSessions } from "./access-sessions"
import { collectedNodes, collectorNodeOf } from "./collector-nodes"
import { topologyOf } from "./cluster-records"
import type { Feature, FeatureAccess } from "valkey-common"
import type WebSocket from "ws"
import type { CollectorHandle } from "./collector-supervisor"
import type { OwnerState } from "./owner"

type Supervisor = { get: (name: string) => CollectorHandle | undefined; all: () => CollectorHandle[] }

let supervisor: Supervisor | undefined

const postAccess: AccessSessionDeps["postAccess"] = async (handle, body) => {
  const res = await collectorFetch({ uri: handle.metricsURI, key: handle.key }, "POST", "/access", {}, body)
  if (!res.ok) throw new Error(`status ${res.status}`)
  return await res.json() as Awaited<ReturnType<AccessSessionDeps["postAccess"]>>
}

const createSessions = () => createAccessSessions({
  collector: (name) => supervisor?.get(name),
  configured: () => (supervisor?.all().length ?? 0) > 0,
  postAccess,
  recheckMs: recheckMsFromEnv(),
})

let sessions: AccessSessions = createSessions()

/** Set the supervisor, and start new access sessions. `collectors.ts` calls it at start-up and at stop. */
export const setUserCollectorSupervisor = (next: Supervisor | undefined) => {
  supervisor = next
  sessions = createSessions()
}

export const accessSessions = (): AccessSessions => sessions

/** The handle of the collector that bound a connection, when it is registered. */
export const collectorOf = (owner: OwnerState | undefined, connectionId: string): CollectorHandle | undefined => {
  const name = owner?.clients.get(connectionId)?.collectorName
  const handle = name ? supervisor?.get(name) : undefined
  return handle?.state === "ready" && handle.metricsURI ? handle : undefined
}

export const targetOf = (handle: CollectorHandle): CollectorTarget => ({ uri: handle.metricsURI, key: handle.key })

/** The collector `nodeId` of the page node (`collectorNodeOf`). */
export const collectorNodeIdOf = (handle: CollectorHandle, owner: OwnerState, connectionId: string, recordNodeId: string | undefined) =>
  collectorNodeOf(handle, owner, connectionId, recordNodeId)?.nodeId

/** The record `nodeId` of a collector `nodeId`, for replies keyed by the frontend's node ids. */
export const recordNodeIdOf = (handle: CollectorHandle, owner: OwnerState, connectionId: string, collectorNodeId: string) => {
  const clusterId = owner.clients.get(connectionId)?.clusterId
  const valkeyNodeId = collectedNodes(handle).find((n) => n.nodeId === collectorNodeId)?.valkeyNodeId
  if (!clusterId || !valkeyNodeId) return collectorNodeId
  const topology = topologyOf(owner, clusterId) ?? {}
  return Object.entries(topology).find(([, node]) => node.id === valkeyNodeId)?.[0] ?? collectorNodeId
}

export type AccessDenied = { state: Exclude<FeatureAccess["state"], "allowed">; reason?: string; node?: string }

/**
 * The access of a feature for a data action, or the denial to send. The
 * caller sends collector data only when `handle` is set.
 *
 * A connect can replace the connection's client while the access check waits
 * (`commitReplacement`). The check then ran for the old collector and nonce,
 * and its verdict says nothing about the new ones. So the gate keeps the
 * verdict only when the collector and the nonce of the entry are the same
 * after the wait. Else it answers `not-verified`, and the next request checks
 * the new collector. The gate compares these fields, not the entry objects,
 * because a reuse writes a new entry object for the same client.
 */
export const featureGate = async (
  ws: WebSocket,
  owner: OwnerState | undefined,
  connectionId: string,
  feature: Feature,
  nodeId?: string,
): Promise<{ handle: CollectorHandle } | { denied: AccessDenied }> => {
  if (!owner) return { denied: { state: "not-bound" } }
  const before = owner.clients.get(connectionId)
  const access = await sessions.featureAccess(ws, owner, { connectionId, feature, nodeId })
  const after = owner.clients.get(connectionId)
  if (after?.collectorName !== before?.collectorName || after?.clientName !== before?.clientName) {
    return { denied: { state: "not-verified" } }
  }
  const handle = collectorOf(owner, connectionId)
  if (!access.allowed) {
    const { state, reason, node } = access
    return { denied: { state, ...(reason && { reason }), ...(node && { node }) } as AccessDenied }
  }
  if (!handle) return { denied: { state: "not-ready" } }
  return { handle }
}

/**
 * The text of a denial, for the error field of the existing error replies.
 * The UI shows its own notice from the verdict, so this text is for the MCP
 * server and the logs: the state, then the reason, then the node.
 */
export const denialText = ({ state, reason, node }: AccessDenied): string => {
  const where = node ? ` (node ${node})` : ""
  return reason ? `Collector access is ${state}: ${reason.replace(/\.$/, "")}${where}.` : `Collector access is ${state}${where}.`
}

/** One node's result of a collector read, with the record `nodeId` (the frontend key). */
export type NodeRead<T> = { nodeId: string; data: T } | { nodeId: string; error: string }

/**
 * Read one data route of every collected node: `GET /cluster/:route` for a
 * cluster, `GET /nodes/:nodeId/:route` for the one node of a standalone
 * collector. A failed node gives `{ error }` and does not hold back the others.
 */
export const readAllNodes = async <T>(
  handle: CollectorHandle,
  owner: OwnerState,
  connectionId: string,
  route: "commandlog" | "hot-keys" | "big-keys",
  query: Record<string, string | number>,
): Promise<NodeRead<T>[]> => {
  const target = targetOf(handle)
  if (handle.topology?.mode === "standalone") {
    const nodeId = collectedNodes(handle)[0]?.nodeId
    if (!nodeId) return []
    const res = await collectorFetch(target, "GET", `/nodes/${encodeURIComponent(nodeId)}/${route}`, query, undefined, { timeoutMs: null })
    const body = await res.json().catch(() => ({})) as T & { error?: string }
    return [res.ok ? { nodeId, data: body } : { nodeId, error: body.error ?? `HTTP ${res.status}` }]
  }
  const res = await collectorFetch(target, "GET", `/cluster/${route}`, query, undefined, { timeoutMs: null })
  const body = await res.json().catch(() => ({})) as {
    nodeResults?: Array<{ nodeId: string; success: boolean; message: string; data?: T }>
    error?: string
  }
  if (!res.ok || !Array.isArray(body.nodeResults)) throw new Error(body.error ?? `HTTP ${res.status}`)
  return body.nodeResults.map((r) => {
    const nodeId = recordNodeIdOf(handle, owner, connectionId, r.nodeId)
    return r.success ? { nodeId, data: r.data as T } : { nodeId, error: r.message || "failed" }
  })
}
