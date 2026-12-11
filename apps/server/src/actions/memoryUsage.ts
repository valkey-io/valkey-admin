import { type WebSocket } from "ws"
import { VALKEY, toNodeId, MILLISECONDS_IN_AN_HOUR } from "valkey-common"
import { withDeps, Deps, collectorFeaturesDisabled, collectorFetch, collectorTargetFor, KUBERNETES_METRICS_UNAVAILABLE } from "./utils"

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
  connectionId: string,
  parsedResponse: MemoryUsageResponse,
  requestId?: string,
) => {
  ws.send(
    JSON.stringify({
      type: VALKEY.MEMORY.memoryUsageFulfilled,
      payload: {
        connectionId,
        parsedResponse,
        requestId,
      },
    }),
  )
}

const sendMemoryUsageError = (
  ws: WebSocket,
  connectionId: string,
  error: unknown,
  requestId?: string,
) => {
  console.error(error)
  ws.send(
    JSON.stringify({
      type: VALKEY.MEMORY.memoryUsageError,
      payload: {
        connectionId,
        error: error instanceof Error ? error.message : String(error),
        requestId,
      },
    }),
  )
}

type RequestPayload = {
  connectionId: string,
  clusterId: string,
  timeRange?: number,
  requestId?: string,
}

export const memoryUsageRequested = withDeps<Deps, void>(
  async ({ ws, metricsServerMap, action, connectedNodesByCluster, ownerState }) => {
    const { connectionId, clusterId, timeRange = 12 * MILLISECONDS_IN_AN_HOUR, requestId } = action.payload as unknown as RequestPayload
    if (collectorFeaturesDisabled()) {
      sendMemoryUsageError(ws, connectionId, new Error(KUBERNETES_METRICS_UNAVAILABLE), requestId)
      return
    }
    const connectionIds = clusterId ? connectedNodesByCluster.get(clusterId as string) ?? [] : [connectionId]
    const promises = connectionIds.map(async (connectionId: string) => {
      // metricsServerMap is keyed by metrics-node-id.
      // Idempotent on the cluster-fan-out path where ids already lack `-db`.
      const target = collectorTargetFor(toNodeId(connectionId), metricsServerMap, ownerState)

      if (!target.uri) {
        sendMemoryUsageError(ws, connectionId, new Error("Metrics server URI not found"), requestId)
        return
      }

      try {
        const since = Date.now() - timeRange

        const response = await collectorFetch(target, "GET", "/memory", { since, maxPoints: 60 })
        const parsedResponse: MemoryUsageResponse = await response.json() as MemoryUsageResponse

        sendMemoryUsageFulfilled(ws, connectionId, parsedResponse, requestId)
      } catch (error) {
        sendMemoryUsageError(ws, connectionId, error, requestId)
      }
    })
    await Promise.all(promises)
  })
