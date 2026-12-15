import { type WebSocket } from "ws"
import { VALKEY, type MonitorAction, type NodeReplyId, toNodeId } from "valkey-common"
import {
  withDeps,
  type Deps,
  collectorFeaturesDisabled,
  collectorFetch,
  collectorTargetFor,
  type CollectorTarget,
  KUBERNETES_METRICS_UNAVAILABLE
} from "./utils"
import { getOtherWatchers, scopedId } from "../node-watchers"

type MonitorResponse = {
  monitorRunning: boolean
  checkAt: number | null
  startedAt: number | null
  error?: string
}

/**
 * Monitor stores state per node. Every reply also names the connection of the
 * request, so the banner can send its Stop and settings actions with a bound
 * `connectionId`.
 */
type MonitorReplyId = NodeReplyId & { connectionId: string }

const sendMonitorFulfilled = (
  ws: WebSocket,
  replyId: MonitorReplyId,
  parsedResponse: MonitorResponse,
) => {
  ws.send(
    JSON.stringify({
      type: VALKEY.MONITOR.monitorFulfilled,
      payload: {
        ...replyId,
        parsedResponse,
      },
    }),
  )
}

const sendMonitorError = (
  ws: WebSocket,
  replyId: MonitorReplyId,
  error: unknown,
) => {
  console.error(error)
  ws.send(
    JSON.stringify({
      type: VALKEY.MONITOR.monitorError,
      payload: {
        ...replyId,
        error: error instanceof Error ? error.message : String(error),
      },
    }),
  )
}

export const monitorRequested = withDeps<Deps, void>(
  async ({ ws, metricsServerMap, action, clusterNodesRegistry, ownerKey, ownerState }) => {
    // Resolved against a bound connection, so the owner is known.
    if (ownerKey === undefined) return
    const { connectionId, clusterId, monitorAction } = action.payload
    if (collectorFeaturesDisabled()) {
      const nodeId = toNodeId(connectionId)
      const replyId = typeof clusterId === "string" && clusterId ? { connectionId, clusterId, nodeId } : { connectionId, nodeId }
      sendMonitorError(ws, replyId, new Error(KUBERNETES_METRICS_UNAVAILABLE))
      return
    }
    // Internal restriction used by the save flow to toggle only the nodes
    // whose config push succeeded.
    const restrictToNodeIds = action.payload.targetNodeIds as string[] | undefined

    if (typeof clusterId === "string") {
      const allNodeIds = Object.keys(clusterNodesRegistry.get(clusterId) ?? {})
      const targetNodeIds = restrictToNodeIds
        ? allNodeIds.filter((id) => restrictToNodeIds.includes(id))
        : allNodeIds
      const registered = targetNodeIds.filter((id) => metricsServerMap.has(id))
      await Promise.all(registered.map((nodeId) =>
        runMonitorForNode(
          ws, collectorTargetFor(nodeId, metricsServerMap, ownerState), monitorAction, { connectionId, clusterId, nodeId },
          scopedId(ownerKey, nodeId),
        ),
      ))
    } else {
      // Standalone path. Monitor state is keyed by the db-less nodeId.
      const nodeId = toNodeId(connectionId)
      await runMonitorForNode(
        ws, collectorTargetFor(nodeId, metricsServerMap, ownerState), monitorAction, { connectionId, nodeId }, scopedId(ownerKey, connectionId),
      )
    }
  })

/**
 * Issue a single node's monitor request and emit the reply.
 * @param replyId  the explicit id-space for the reply payload
 * @param watcherId the id watchers are subscribed under (db-suffixed
 *   `connectionId` on standalone, db-less `nodeId` on cluster)
 */
async function runMonitorForNode(
  ws: WebSocket,
  target: CollectorTarget,
  monitorAction: unknown,
  replyId: MonitorReplyId,
  watcherId: string,
) {
  if (!target.uri) {
    sendMonitorError(ws, replyId, new Error("Metrics server URI not found"))
    return
  }

  try {
    console.debug(`[Monitor] ${monitorAction} request to /monitor for node:`, replyId.nodeId)
    const response = await collectorFetch(target, "GET", "/monitor", { action: monitorAction as MonitorAction })
    const parsedResponse: MonitorResponse = await response.json() as MonitorResponse

    if (!response.ok) {
      sendMonitorError(ws, replyId, new Error(parsedResponse.error ?? `HTTP ${response.status}`))
      return
    }

    sendMonitorFulfilled(ws, replyId, parsedResponse)

    // No need to broadcast on status as no state change.
    if (monitorAction === "start" || monitorAction === "stop") {
      getOtherWatchers(watcherId, ws).forEach((watcher) => {
        sendMonitorFulfilled(watcher, replyId, parsedResponse)
      })
    }
  } catch (error) {
    // If we were trying to stop and the metrics server is dead,
    // report monitor as stopped — it's not running anywhere.
    if (monitorAction === "stop") {
      sendMonitorFulfilled(ws, replyId, { monitorRunning: false, checkAt: null, startedAt: null })
      getOtherWatchers(watcherId, ws).forEach((watcher) => {
        sendMonitorFulfilled(watcher, replyId, { monitorRunning: false, checkAt: null, startedAt: null })
      })
    } else {
      sendMonitorError(ws, replyId, error)
    }
  }
}

