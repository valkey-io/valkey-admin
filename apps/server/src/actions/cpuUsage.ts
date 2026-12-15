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

type CpuUsageResponse = Array<{
  timestamp: number
  value: number
}>

const sendCpuUsageFulfilled = (
  ws: WebSocket,
  replyId: NodeTarget["replyId"],
  parsedResponse: CpuUsageResponse,
  requestId?: string,
) => {
  ws.send(
    JSON.stringify({
      type: VALKEY.CPU.cpuUsageFulfilled,
      payload: {
        ...replyId,
        parsedResponse,
        requestId,
      },
    }),
  )
}

const sendCpuUsageError = (
  ws: WebSocket,
  replyId: NodeTarget["replyId"],
  error: unknown,
  requestId?: string,
) => {
  console.error(error)
  ws.send(
    JSON.stringify({
      type: VALKEY.CPU.cpuUsageError,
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

export const cpuUsageRequested = withDeps<Deps, void>(
  async ({ ws, metricsServerMap, action, connectionId, ownerState }) => {
    const { nodeId: requestedNodeId, timeRange = 12 * MILLISECONDS_IN_AN_HOUR, requestId } = action.payload as unknown as RequestPayload
    // One node: the page's nodeId on a cluster connection (checked against the
    // cluster's topology), or the seed node, or the standalone node.
    const { nodeId, replyId } = nodeTargetOf(connectionId, requestedNodeId, ownerState)
    if (collectorFeaturesDisabled()) {
      sendCpuUsageError(ws, replyId, new Error(KUBERNETES_METRICS_UNAVAILABLE), requestId)
      return
    }
    const target = collectorTargetFor(nodeId, metricsServerMap, ownerState)
    if (!target.uri) {
      sendCpuUsageError(ws, replyId, new Error("Metrics server URI not found"), requestId)
      return
    }
    try {
      const since = Date.now() - timeRange
      const response = await collectorFetch(target, "GET", "/cpu", { since, maxPoints: 120 })
      const parsedResponse: CpuUsageResponse = await response.json() as CpuUsageResponse
      sendCpuUsageFulfilled(ws, replyId, parsedResponse, requestId)
    } catch (error) {
      sendCpuUsageError(ws, replyId, error, requestId)
    }
  })
