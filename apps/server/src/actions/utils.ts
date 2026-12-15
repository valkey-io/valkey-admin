import { type GlideClient, type GlideClusterClient } from "@valkey/valkey-glide"
import {
  FETCH_TIMEOUT_MS,
  ORCHESTRATOR_AUTH_HEADER,
  ORCHESTRATOR_AUTH_TIMESTAMP_HEADER,
  createRequestCredential,
  hashRequestBody,
  toNodeId
} from "valkey-common"
import { isKubernetes, resolveCollectorKey } from "../metrics-orchestrator"
import { ClusterNodeMap, MetricsServerMap } from "../metrics-orchestrator"
import { isPrimaryOf, seedNodeIdOf, topologyOf } from "../cluster-records"
import type { OwnerState } from "../owner"
import type { SocketBinding } from "../socket-binding"
import type WebSocket from "ws"

export type Deps = {
  ws: WebSocket
  clients: Map<string, {client: GlideClient | GlideClusterClient, clusterId?: string}>
  connectionId: string,
  metricsServerMap: MetricsServerMap,
  clusterNodesRegistry: Map<string, ClusterNodeMap>,
  /**
   * Owner the action runs as. The maps above are this owner's. Undefined for
   * a connect or a discovery: those pick the owner after the AUTH probe. Every
   * other action is rejected before it reaches a handler when no owner is bound.
   */
  ownerKey: string | undefined,
  /** The owner's state. Undefined exactly when `ownerKey` is. */
  ownerState: OwnerState | undefined,
  /** What the requesting socket may act on. */
  binding: SocketBinding,
}

export type ReduxAction = {
  type: string
  payload: {
    connectionId: string
    [k: string]: unknown
  },
  meta: unknown
}

export type WsActionMessage = {
  payload: {
    connectionId: string,
    clusterId?: string,
  },
  type: string
}

// most actions need ws, clients, connectionId before they can process a redux action
export const withDeps =
  <D, R>(fn: (ctx: D & { action: ReduxAction }) => R | Promise<R>) =>
    (deps: D) =>
      async (action: ReduxAction): Promise<Awaited<R>> => {
        return await fn({ ...deps, action })
      }

export type Handler = (deps: Deps) => (action: ReduxAction) => Promise<void>

/**
 * In Kubernetes, each Valkey pod runs one metrics sidecar under one set of
 * credentials, so its data cannot be scoped to the requesting user. Phase 1
 * turns off the collector-backed features there and answers with this message.
 */
export const KUBERNETES_METRICS_UNAVAILABLE = "Metrics collection is not available in Kubernetes in this release."

/** True when collector-backed features are turned off (Kubernetes mode). */
export const collectorFeaturesDisabled = (): boolean => isKubernetes

export const unknownHandler: Handler = () =>
  async (action: { type: string }) => {
    console.warn("Unknown action type:", action.type)
  }

/**
 * Send a serialized websocket message only when the socket is still open; a
 * closed socket drops the message (with a warning) instead of throwing. Use
 * for replies emitted after an await, where the client may have disconnected
 * mid-operation (e.g. during a long-running retry session).
 */
export const safeSend = (ws: WebSocket, message: string): void => {
  if (ws.readyState === ws.OPEN) {
    ws.send(message)
  } else {
    // Expected race, not a failure: the client can close mid-operation.
    console.warn(`[safeSend] Dropped message: websocket is not open (readyState ${ws.readyState})`)
  }
}

/**
 * Fetch with a timeout, optionally composed with an external abort signal so
 * a caller-side cancellation (e.g. an aborted retry session or an expired
 * per-attempt bound) tears down the underlying request instead of leaving it
 * running in the background.
 */
export async function fetchWithTimeout(
  url: string,
  options: RequestInit = {},
  timeoutMs: number = FETCH_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<Response> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), timeoutMs)
  const combinedSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal

  try {
    const response = await fetch(url, {
      ...options,
      signal: combinedSignal,
    })
    return response
  } finally {
    clearTimeout(timeout)
  }
}

/** Where a collector listens, and the key that signs requests to it. */
export type CollectorTarget = {
  uri: string | undefined
  key: string | undefined
}

/**
 * Send one signed request to a collector.
 *
 * Every server call to a collector goes through this function. The credential
 * covers the method, the path, the query, the body and a timestamp, so a
 * captured request cannot be sent again with other values. It throws when
 * there is no key, so no request goes out unsigned.
 *
 * Callers log only `path`, never the URI or the query.
 */
export async function collectorFetch(
  { uri, key }: CollectorTarget,
  method: "GET" | "POST",
  path: string,
  query: Record<string, string | number> = {},
  body?: unknown,
  options: { timeoutMs?: number | null; signal?: AbortSignal } = {},
): Promise<Response> {
  if (!uri) throw new Error("Metrics server URI not found")
  const url = new URL(path, uri)
  for (const [name, value] of Object.entries(query)) url.searchParams.set(name, String(value))
  const rawBody = body === undefined ? undefined : JSON.stringify(body)
  const timestamp = Date.now()
  const credential = key
    ? createRequestCredential(key, {
      method,
      path: url.pathname,
      query: url.search.slice(1),
      bodySha256: hashRequestBody(rawBody),
      timestamp,
    })
    : null
  if (!credential) throw new Error("Collector key not found")
  const init: RequestInit = {
    method,
    headers: {
      [ORCHESTRATOR_AUTH_HEADER]: credential,
      [ORCHESTRATOR_AUTH_TIMESTAMP_HEADER]: String(timestamp),
      ...(rawBody === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: rawBody,
  }
  // `null` keeps a long request (a big keys scan) open with no timeout.
  if (options.timeoutMs === null) return await fetch(url.toString(), { ...init, signal: options.signal })
  return await fetchWithTimeout(url.toString(), init, options.timeoutMs ?? FETCH_TIMEOUT_MS, options.signal)
}

/**
 * The collector of `nodeId` for one owner: its URI and its key.
 * Both come from the owner state, so one owner never signs with another
 * owner's key.
 */
export const collectorTargetFor = (
  nodeId: string,
  metricsServerMap: MetricsServerMap,
  ownerState: OwnerState | undefined,
): CollectorTarget => ({
  uri: metricsServerMap.get(nodeId)?.metricsURI || undefined,
  key: ownerState ? resolveCollectorKey(nodeId, ownerState) : undefined,
})

/**
 * The node that a dashboard action reads, and the ids its reply carries.
 *
 * - Standalone: the db-less node id of the connection. The reply carries only
 *   the `connectionId`.
 * - Cluster: the `nodeId` of the payload, which `resolveAction` checked
 *   against the cluster's topology, or the seed node when there is none. The
 *   reply carries `connectionId`, `clusterId` and `nodeId`.
 */
export type NodeTarget = {
  nodeId: string
  replyId: { connectionId: string } | { connectionId: string; clusterId: string; nodeId: string }
}

export const nodeTargetOf = (
  connectionId: string,
  payloadNodeId: unknown,
  ownerState: OwnerState | undefined,
): NodeTarget => {
  const clusterId = ownerState?.clients.get(connectionId)?.clusterId
  if (!clusterId || !ownerState) return { nodeId: toNodeId(connectionId), replyId: { connectionId } }
  const topology = topologyOf(ownerState, clusterId)
  const nodeId = isPrimaryOf(topology, payloadNodeId) ? payloadNodeId : seedNodeIdOf(topology, connectionId) ?? toNodeId(connectionId)
  return { nodeId, replyId: { connectionId, clusterId, nodeId } }
}
