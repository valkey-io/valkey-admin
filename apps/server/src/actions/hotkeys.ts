import { type WebSocket } from "ws"
import {
  VALKEY,
  type AggregateReplyId,
  type HotKeysResponse,
  type NodeError,
  toNodeId
} from "valkey-common"
import * as R from "ramda"
import { withDeps, Deps } from "./utils"
import { denialText, featureGate, readAllNodes, type AccessDenied, type NodeRead } from "../user-collectors"
import type { CollectorHandle } from "../collector-supervisor"
import type { OwnerState } from "../owner"

// One node's reply from the metrics server. Its tuples have no nodeId; the merge below adds it for HotKeysResponse.
type MetricsHotKeysResponse = {
  nodeId: string
  hotKeys: [string, number, number | null, number, number?][]
  checkAt: number | null
  monitorRunning: boolean
  lastCollectedAt: number | null
}

const sendHotKeysFulfilled = (
  ws: WebSocket,
  replyId: AggregateReplyId, // Hotkeys aggregates all cluster nodes into one result
  parsedResponse: HotKeysResponse,
  nodeErrors?: NodeError[],
) => {
  ws.send(
    JSON.stringify({
      type: VALKEY.HOTKEYS.hotKeysFulfilled,
      payload: {
        ...replyId,
        parsedResponse,
        ...(nodeErrors?.length ? { nodeErrors } : {}),
      },
    }),
  )
}

const sendHotKeysError = (
  ws: WebSocket,
  nodeId: string,
  error: unknown,
  clusterId?: unknown,
  denied?: AccessDenied,
) => {
  if (!denied) console.error(error)
  ws.send(
    JSON.stringify({
      type: VALKEY.HOTKEYS.hotKeysError,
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
 * Read the hot keys of every collected node. During the first MONITOR run of
 * a start, the nodes answer `checkAt`: wait until then, and read again up to
 * 3 times (1 s apart) until the rows are written.
 */
const readHotKeys = async (
  handle: CollectorHandle,
  owner: OwnerState,
  connectionId: string,
  query: Record<string, string | number>,
): Promise<NodeRead<MetricsHotKeysResponse>[]> => {
  const read = () => readAllNodes<MetricsHotKeysResponse>(handle, owner, connectionId, "hot-keys", query)
  const first = await read()
  const waiting = first.filter((r) => "data" in r && r.data.checkAt && !r.data.hotKeys)
  if (waiting.length === 0) return first
  const checkAt = Math.max(...waiting.map((r) => ("data" in r ? r.data.checkAt ?? 0 : 0)))
  await new Promise((resolve) => setTimeout(resolve, Math.max(checkAt - Date.now(), 0)))
  let result = first
  for (let attempt = 0; attempt < 3; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 1000))
    result = await read()
    if (result.some((r) => "data" in r && (r.data.hotKeys?.length ?? 0) > 0)) return result
  }
  return result
}

export const hotKeysRequested = withDeps<Deps, void>(
  async ({ ws, action, ownerState }) => {
    const { connectionId, clusterId, lfuEnabled, clusterSlotStatsEnabled } = action.payload
    const count = Number(action.payload.count) || Number(process.env.HOT_KEYS_COUNT) || 50
    const isCluster = typeof clusterId === "string" && clusterId !== ""
    const standaloneNodeId = toNodeId(connectionId)
    const useHotSlots = Boolean(clusterSlotStatsEnabled && lfuEnabled)

    const gate = await featureGate(ws, ownerState, connectionId, useHotSlots ? "hotKeysSlots" : "hotKeysMonitor")
    if ("denied" in gate) {
      sendHotKeysError(ws, standaloneNodeId, new Error(denialText(gate.denied)), clusterId, gate.denied)
      return
    }

    let reads
    try {
      reads = await readHotKeys(gate.handle, ownerState!, connectionId, { ...(useHotSlots ? { useHotSlots: "true" } : {}), count })
    } catch (error) {
      sendHotKeysError(ws, standaloneNodeId, error, clusterId)
      return
    }
    const results = reads.flatMap((r) => ("data" in r && r.data.hotKeys ? [{ ...r.data, nodeId: r.nodeId }] : []))
    const nodeErrors: NodeError[] = reads.flatMap((r) => ("error" in r ? [{ nodeId: r.nodeId, error: r.error }] : []))

    if (!isCluster) {
      if (results[0]) {
        sendHotKeysFulfilled(ws, { nodeId: standaloneNodeId }, { ...results[0], nodeId: standaloneNodeId } as unknown as HotKeysResponse)
      } else if (nodeErrors[0]) {
        sendHotKeysError(ws, standaloneNodeId, nodeErrors[0].error)
      } else {
        sendHotKeysFulfilled(ws, { nodeId: standaloneNodeId }, { hotKeys: [], monitorRunning: false, checkAt: 0, nodeId: standaloneNodeId })
      }
      return
    }

    if (results.length === 0) {
      const emptyResponse: HotKeysResponse = { hotKeys: [], monitorRunning: false, checkAt: 0, nodeId: "" }
      sendHotKeysFulfilled(ws, { clusterId: clusterId as string }, emptyResponse, nodeErrors)
      return
    }

    type HotKeyTuple = [string, number, number | null, number, string, number?]
    const aggregatedHotKeys = R.pipe(
      R.chain(({ hotKeys, nodeId: nId }: MetricsHotKeysResponse) =>
        hotKeys.map(
          ([key, count, size, ttl, slotId]) => [key, count, size, ttl, nId, slotId] as HotKeyTuple,
        ),
      ),
      // A Map, so a key name such as `__proto__` stays data.
      R.reduce((acc: Map<string, HotKeyTuple>, [key, count, size, ttl, nId, slotId]: HotKeyTuple) => {
        const prev = acc.get(key)
        acc.set(key, [key, (prev?.[1] ?? 0) + count, prev?.[2] ?? size, prev?.[3] ?? ttl, nId, prev?.[5] ?? slotId])
        return acc
      }, new Map<string, HotKeyTuple>()),
      (byKey: Map<string, HotKeyTuple>) => [...byKey.values()],
      R.sort(R.descend(R.nth(1) as (x: HotKeyTuple) => number)),
      R.take(count),
    )(results)
    const { checkAt, nodeId } = results[0]
    const monitorRunning = results.every((r) => r.monitorRunning)
    const lastCollectedAt = results.reduce((max, r) => Math.max(max, r.lastCollectedAt ?? 0), 0) || null
    const aggregatedResponse = {
      hotKeys: aggregatedHotKeys, monitorRunning, checkAt, nodeId, lastCollectedAt,
    } as unknown as HotKeysResponse
    sendHotKeysFulfilled(ws, { clusterId: clusterId as string }, aggregatedResponse, nodeErrors)
  })
