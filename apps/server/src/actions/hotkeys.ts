import { type WebSocket } from "ws"
import {
  VALKEY,
  type AggregateReplyId,
  type HotKeysResponse,
  type HotKeysSource,
  type NodeError,
  hotKeysCount,
  toNodeId
} from "valkey-common"
import * as R from "ramda"
import { withDeps, Deps } from "./utils"
import { collectedNodes } from "../collector-nodes"
import { collectorOf, denialText, featureGate, readAllNodes, type AccessDenied, type NodeRead } from "../user-collectors"
import type { CollectorHandle } from "../collector-supervisor"
import type { OwnerState } from "../owner"

// One node's reply from the metrics server. Its tuples have no nodeId; the merge below adds it for HotKeysResponse.
type MetricsHotKeysResponse = {
  nodeId: string
  source: HotKeysSource
  hotKeys?: [string, number, number | null, number, number?][]
  checkAt?: number | null
  monitorRunning?: boolean
  lastCollectedAt: number | null
  /** Hot slots: why this node has none. */
  unavailable?: string
  maxTopN?: number
  intervalMs?: number
  /** MONITOR: why the keys have no size and no TTL. */
  sizeUnavailable?: string
}

/**
 * The hot keys source of a collector: hot slots when one collected node can
 * have them, else MONITOR. A standalone collector has no slots. The
 * collector reports each node with no hot slots in its topology, with the
 * reason.
 */
const sourceOf = (handle: CollectorHandle): HotKeysSource => {
  if (handle.topology?.mode !== "cluster") return "monitor"
  const nodes = collectedNodes(handle)
  return nodes.length > 0 && nodes.every((n) => n.hotSlotsUnavailable) ? "monitor" : "hotSlots"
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
  source?: HotKeysSource,
) => {
  if (!denied) console.error(error)
  ws.send(
    JSON.stringify({
      type: VALKEY.HOTKEYS.hotKeysError,
      payload: {
        ...(typeof clusterId === "string" && clusterId && { clusterId }),
        nodeId,
        error: error instanceof Error ? error.message : String(error),
        ...(source && { source }),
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

/**
 * The hot keys of the connection. The server picks the source from the
 * collector (`sourceOf`), so the request names none:
 *
 * - Hot slots: the stored scans of the connection's database, no command to
 *   Valkey. A node with no hot slots is a node error with the reason.
 *   `count` is at most the `topN` that the collector stores.
 * - MONITOR: the rows of the shared MONITOR run for the connection's database.
 */
export const hotKeysRequested = withDeps<Deps, void>(
  async ({ ws, action, ownerState }) => {
    const { connectionId, clusterId } = action.payload
    // 1 to MAX_HOT_KEYS_COUNT. HOT_KEYS_COUNT is the default when the request names no count.
    const requested = hotKeysCount(action.payload.count, hotKeysCount(process.env.HOT_KEYS_COUNT))
    const isCluster = typeof clusterId === "string" && clusterId !== ""
    const standaloneNodeId = toNodeId(connectionId)

    // Before the access check, the source comes from the topology only: it holds no user data.
    const handle = collectorOf(ownerState, connectionId)
    const source: HotKeysSource = handle ? sourceOf(handle) : "monitor"
    const gate = await featureGate(ws, ownerState, connectionId, source === "hotSlots" ? "hotKeysSlots" : "hotKeysMonitor")
    if ("denied" in gate) {
      sendHotKeysError(ws, standaloneNodeId, new Error(denialText(gate.denied)), clusterId, gate.denied, source)
      return
    }

    const db = ownerState!.clients.get(connectionId)?.db ?? 0
    let reads
    try {
      reads = source === "hotSlots"
        ? await readAllNodes<MetricsHotKeysResponse>(gate.handle, ownerState!, connectionId, "hot-keys", { source, db })
        : await readHotKeys(gate.handle, ownerState!, connectionId, { count: requested, db })
    } catch (error) {
      sendHotKeysError(ws, standaloneNodeId, error, clusterId, undefined, source)
      return
    }
    const results = reads.flatMap((r) => ("data" in r && r.data.hotKeys ? [{ ...r.data, nodeId: r.nodeId }] : []))
    const nodeErrors: NodeError[] = reads.flatMap((r) => {
      if ("error" in r) return [{ nodeId: r.nodeId, error: r.error }]
      return r.data.unavailable ? [{ nodeId: r.nodeId, error: r.data.unavailable }] : []
    })
    const count = Math.min(requested, results[0]?.maxTopN ?? requested)
    const settings = source === "hotSlots" && results[0] ? { maxTopN: results[0].maxTopN, intervalMs: results[0].intervalMs } : {}

    if (!isCluster) {
      if (results[0]) {
        const { hotKeys = [], ...rest } = results[0]
        sendHotKeysFulfilled(ws, { nodeId: standaloneNodeId }, {
          ...rest, hotKeys: hotKeys.slice(0, count), nodeId: standaloneNodeId, source,
        } as unknown as HotKeysResponse)
      } else if (nodeErrors[0]) {
        sendHotKeysError(ws, standaloneNodeId, nodeErrors[0].error, undefined, undefined, source)
      } else {
        const empty: HotKeysResponse = { hotKeys: [], monitorRunning: false, checkAt: 0, nodeId: standaloneNodeId, source }
        sendHotKeysFulfilled(ws, { nodeId: standaloneNodeId }, empty)
      }
      return
    }

    if (results.length === 0) {
      const emptyResponse: HotKeysResponse = { hotKeys: [], monitorRunning: false, checkAt: 0, nodeId: "", source }
      sendHotKeysFulfilled(ws, { clusterId: clusterId as string }, emptyResponse, nodeErrors)
      return
    }

    type HotKeyTuple = [string, number, number | null, number | null, string, number?]
    const aggregatedHotKeys = R.pipe(
      R.chain(({ hotKeys = [], nodeId: nId }: MetricsHotKeysResponse) =>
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
    // Every node gives the same reason, because the collector settings are the same for every node.
    const sizeUnavailable = results.find((r) => r.sizeUnavailable)?.sizeUnavailable
    const aggregatedResponse = {
      hotKeys: aggregatedHotKeys, monitorRunning, checkAt, nodeId, lastCollectedAt, source, ...settings,
      ...(sizeUnavailable && { sizeUnavailable }),
    } as unknown as HotKeysResponse
    sendHotKeysFulfilled(ws, { clusterId: clusterId as string }, aggregatedResponse, nodeErrors)
  })
