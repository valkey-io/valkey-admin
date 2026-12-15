import { type WebSocket } from "ws"
import { VALKEY, MILLISECONDS_IN_AN_HOUR } from "valkey-common"
import {
  withDeps,
  Deps,
  collectorFeaturesDisabled,
  collectorFetch,
  collectorTargetFor,
  nodeTargetOf,
  KUBERNETES_METRICS_UNAVAILABLE,
  type NodeTarget
} from "./utils"

interface MemoryMetric {
  description: string
  series: Array<{
    timestamp: number
    value: number
  }>
}

type MemoryUsageResponse = {
  [key: string]: MemoryMetric
}

const sendMemoryUsageFulfilled = (
  ws: WebSocket,
  replyId: NodeTarget["replyId"],
  parsedResponse: MemoryUsageResponse,
  requestId?: string,
) => {
  ws.send(
    JSON.stringify({
      type: VALKEY.MEMORY.memoryUsageFulfilled,
      payload: {
        ...replyId,
        parsedResponse,
        requestId,
      },
    }),
  )
}

const sendMemoryUsageError = (
  ws: WebSocket,
  replyId: NodeTarget["replyId"],
  error: unknown,
  requestId?: string,
) => {
  console.error(error)
  ws.send(
    JSON.stringify({
      type: VALKEY.MEMORY.memoryUsageError,
      payload: {
        ...replyId,
        error: error instanceof Error ? error.message : String(error),
        requestId,
      },
    }),
  )
}

type RequestPayload = {
  connectionId: string,
  nodeId?: string,
  timeRange?: number,
  requestId?: string,
}

export const memoryUsageRequested = withDeps<Deps, void>(
  async ({ ws, metricsServerMap, action, connectionId, ownerState }) => {
    const { nodeId: requestedNodeId, timeRange = 12 * MILLISECONDS_IN_AN_HOUR, requestId } = action.payload as unknown as RequestPayload
    // One node: the page's nodeId on a cluster connection (checked against the
    // cluster's topology), or the seed node, or the standalone node.
    const { nodeId, replyId } = nodeTargetOf(connectionId, requestedNodeId, ownerState)
    if (collectorFeaturesDisabled()) {
      sendMemoryUsageError(ws, replyId, new Error(KUBERNETES_METRICS_UNAVAILABLE), requestId)
      return
    }
    const target = collectorTargetFor(nodeId, metricsServerMap, ownerState)
    if (!target.uri) {
      sendMemoryUsageError(ws, replyId, new Error("Metrics server URI not found"), requestId)
      return
    }
    try {
      const since = Date.now() - timeRange
      const response = await collectorFetch(target, "GET", "/memory", { since, maxPoints: 60 })
      const parsedResponse: MemoryUsageResponse = await response.json() as MemoryUsageResponse
      sendMemoryUsageFulfilled(ws, replyId, parsedResponse, requestId)
    } catch (error) {
      sendMemoryUsageError(ws, replyId, error, requestId)
    }
  })
