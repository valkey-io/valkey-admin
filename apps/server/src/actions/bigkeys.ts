import { type WebSocket } from "ws"
import {
  VALKEY,
  type AggregateReplyId,
  type BigKey,
  type BigKeysResponse,
  type NodeError,
  toNodeId
} from "valkey-common"
import * as R from "ramda"
import { withDeps, Deps } from "./utils"
import { denialText, featureGate, readAllNodes, type AccessDenied } from "../user-collectors"

// Scan-policy defaults, always forwarded to the metrics nodes.
// batchSize is left to the metrics layer's own default.
const DEFAULT_TOP_N = 50
const DEFAULT_SCAN_LIMIT = 10000

const sendBigKeysFulfilled = (
  ws: WebSocket,
  replyId: AggregateReplyId,
  parsedResponse: BigKeysResponse,
  nodeErrors?: NodeError[],
) => {
  ws.send(
    JSON.stringify({
      type: VALKEY.BIGKEYS.bigKeysFulfilled,
      payload: {
        ...replyId,
        parsedResponse,
        ...(nodeErrors?.length ? { nodeErrors } : {}),
      },
    }),
  )
}

const sendBigKeysError = (
  ws: WebSocket,
  nodeId: string,
  error: unknown,
  clusterId?: unknown,
  denied?: AccessDenied,
) => {
  if (!denied) console.error(error)
  ws.send(
    JSON.stringify({
      type: VALKEY.BIGKEYS.bigKeysError,
      payload: {
        ...(typeof clusterId === "string" && clusterId && { clusterId }),
        nodeId,
        error: error instanceof Error ? error.message : String(error),
        ...(denied && { errorKind: "collector-access", accessState: denied.state }),
      },
    }),
  )
}

export const bigKeysRequested = withDeps<Deps, void>(
  async ({ ws, action, ownerState }) => {
    const { connectionId, clusterId, scanLimit, topN } = action.payload
    const isCluster = typeof clusterId === "string" && clusterId !== ""
    const standaloneNodeId = toNodeId(connectionId)

    // Resolve once so every node and the merge cap use the same value.
    const effectiveTopN = Number(topN) || DEFAULT_TOP_N
    const effectiveScanLimit = Number(scanLimit) || DEFAULT_SCAN_LIMIT

    const gate = await featureGate(ws, ownerState, connectionId, "bigKeys")
    if ("denied" in gate) {
      sendBigKeysError(ws, standaloneNodeId, new Error(denialText(gate.denied)), clusterId, gate.denied)
      return
    }

    let reads
    try {
      reads = await readAllNodes<BigKeysResponse>(gate.handle, ownerState!, connectionId, "big-keys", {
        scanLimit: effectiveScanLimit, topN: effectiveTopN,
      })
    } catch (error) {
      sendBigKeysError(ws, standaloneNodeId, error, clusterId)
      return
    }
    const results = reads.flatMap((r) => ("data" in r ? [{ ...r.data, nodeId: r.nodeId }] : []))
    const nodeErrors: NodeError[] = reads.flatMap((r) => ("error" in r ? [{ nodeId: r.nodeId, error: r.error }] : []))

    if (!isCluster) {
      const single = results[0]
      if (!single) {
        sendBigKeysError(ws, standaloneNodeId, nodeErrors[0]?.error ?? "No big keys data")
        return
      }
      // Tag each key with the node it came from, as the frontend keys it.
      const keys = single.keys.map((k) => ({ ...k, nodeId: standaloneNodeId }))
      sendBigKeysFulfilled(ws, { nodeId: standaloneNodeId }, { ...single, nodeId: standaloneNodeId, keys })
      return
    }

    if (results.length === 0) {
      const emptyResponse: BigKeysResponse = { keys: [], scanned: 0, totalKeys: 0, nodeId: "", scannedAt: Date.now() }
      sendBigKeysFulfilled(ws, { clusterId: clusterId as string }, emptyResponse, nodeErrors)
      return
    }

    // Merge every node's keys, keep the globally largest top N, each key carries its nodeId.
    const mergedKeys = R.pipe(
      R.chain((res: BigKeysResponse) => res.keys.map((k): BigKey => ({ ...k, nodeId: res.nodeId }))),
      R.sort<BigKey>(R.descend((k) => k.sizeBytes)),
      R.take(effectiveTopN),
    )(results) as BigKey[]
    const scanned = R.sum(results.map((r) => r.scanned))
    const totalKeys = R.sum(results.map((r) => r.totalKeys))
    const scannedAt = Math.max(...results.map((r) => r.scannedAt))
    const aggregatedResponse: BigKeysResponse = { keys: mergedKeys, scanned, totalKeys, nodeId: clusterId as string, scannedAt }
    sendBigKeysFulfilled(ws, { clusterId: clusterId as string }, aggregatedResponse, nodeErrors)
  })
