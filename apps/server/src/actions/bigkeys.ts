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

/** The keys of a reply when the request names no `topN`. */
const DEFAULT_TOP_N = 50

/** One node's stored scan, from the collector. `scannedAt` is null before the first scan. */
type NodeBigKeys = BigKeysResponse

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

/**
 * The stored big keys of the connection's database, from every collected
 * node. The collector scans on its own schedule, so a request sends no
 * command to Valkey. `topN` is at most the `topN` that the collector stores.
 */
export const bigKeysRequested = withDeps<Deps, void>(
  async ({ ws, action, ownerState }) => {
    const { connectionId, clusterId, topN } = action.payload
    const isCluster = typeof clusterId === "string" && clusterId !== ""
    const standaloneNodeId = toNodeId(connectionId)

    const gate = await featureGate(ws, ownerState, connectionId, "bigKeys")
    if ("denied" in gate) {
      sendBigKeysError(ws, standaloneNodeId, new Error(denialText(gate.denied)), clusterId, gate.denied)
      return
    }

    const db = ownerState!.clients.get(connectionId)?.db ?? 0
    let reads
    try {
      reads = await readAllNodes<NodeBigKeys>(gate.handle, ownerState!, connectionId, "big-keys", { db })
    } catch (error) {
      sendBigKeysError(ws, standaloneNodeId, error, clusterId)
      return
    }
    const results = reads.flatMap((r) => ("data" in r ? [{ ...r.data, nodeId: r.nodeId }] : []))
    const nodeErrors: NodeError[] = reads.flatMap((r) => ("error" in r ? [{ nodeId: r.nodeId, error: r.error }] : []))
    if (results.length === 0) {
      sendBigKeysError(ws, standaloneNodeId, nodeErrors[0]?.error ?? "No big keys data", clusterId)
      return
    }

    // Every node has the same settings. Resolve the cap once so every node and the merge use the same value.
    const { maxTopN, intervalMs } = results[0]
    const limit = Math.min(Number(topN) || DEFAULT_TOP_N, maxTopN ?? Infinity)
    const replyId: AggregateReplyId = isCluster ? { clusterId: clusterId as string } : { nodeId: standaloneNodeId }
    const targetNodeId = isCluster ? clusterId as string : standaloneNodeId

    // Merge every node's keys, keep the largest `limit`, and tag each key with its node.
    const keys = R.pipe(
      R.chain((res: NodeBigKeys) => res.keys.map((k): BigKey => ({ ...k, nodeId: isCluster ? res.nodeId : standaloneNodeId }))),
      R.sort<BigKey>(R.descend((k) => k.sizeBytes)),
      R.take(limit),
    )(results) as BigKey[]
    // The oldest scan of the nodes that have one, so the time is true for every key. Null before the first scan.
    const scanTimes = results.flatMap((r) => (typeof r.scannedAt === "number" ? [r.scannedAt] : []))
    const scannedAt = scanTimes.length > 0 ? Math.min(...scanTimes) : null
    sendBigKeysFulfilled(ws, replyId, {
      keys,
      scanned: R.sum(results.map((r) => r.scanned)),
      totalKeys: R.sum(results.map((r) => r.totalKeys)),
      nodeId: targetNodeId,
      scannedAt,
      db,
      maxTopN,
      intervalMs,
    }, nodeErrors)
  })
