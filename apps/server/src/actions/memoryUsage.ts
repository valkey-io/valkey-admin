import { type WebSocket } from "ws"
import { VALKEY, MILLISECONDS_IN_AN_HOUR } from "valkey-common"
import { withDeps, Deps, collectorFetch, nodeTargetOf, type NodeTarget } from "./utils"
import { collectorNodeIdOf, denialText, featureGate, targetOf } from "../user-collectors"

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
  accessState?: string,
) => {
  if (!accessState) console.error(error)
  ws.send(
    JSON.stringify({
      type: VALKEY.MEMORY.memoryUsageError,
      payload: {
        ...replyId,
        error: error instanceof Error ? error.message : String(error),
        requestId,
        ...(accessState && { errorKind: "collector-access", accessState }),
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
  async ({ ws, action, connectionId, ownerState }) => {
    const { nodeId: requestedNodeId, timeRange = 12 * MILLISECONDS_IN_AN_HOUR, requestId } = action.payload as unknown as RequestPayload
    // One node: the page's nodeId on a cluster connection (checked against the
    // cluster's topology), or the seed node, or the standalone node.
    const { nodeId, replyId } = nodeTargetOf(connectionId, requestedNodeId, ownerState)
    const recordNodeId = "nodeId" in replyId ? nodeId : undefined
    const gate = await featureGate(ws, ownerState, connectionId, "dashboard", recordNodeId)
    if ("denied" in gate) {
      sendMemoryUsageError(ws, replyId, new Error(denialText(gate.denied)), requestId, gate.denied.state)
      return
    }
    const collectorNodeId = collectorNodeIdOf(gate.handle, ownerState!, connectionId, recordNodeId)
    if (!collectorNodeId) {
      sendMemoryUsageError(ws, replyId, new Error("The node is not collected now"), requestId, "not-verified")
      return
    }
    try {
      const since = Date.now() - timeRange
      // The key count chart shows the database of the connection.
      const db = ownerState!.clients.get(connectionId)?.db ?? 0
      const response = await collectorFetch(targetOf(gate.handle), "GET", `/nodes/${encodeURIComponent(collectorNodeId)}/memory`, {
        since, maxPoints: 60, db,
      })
      if (!response.ok) throw new Error(`Collector responded with ${response.status}`)
      const parsedResponse: MemoryUsageResponse = await response.json() as MemoryUsageResponse
      sendMemoryUsageFulfilled(ws, replyId, parsedResponse, requestId)
    } catch (error) {
      sendMemoryUsageError(ws, replyId, error, requestId)
    }
  })
