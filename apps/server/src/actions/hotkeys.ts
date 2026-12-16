import { type WebSocket } from "ws"
import {
  VALKEY,
  type AggregateReplyId,
  type HotKeysResponse,
  type NodeError,
  toNodeId,
  buildUrl,
  type KeyEvictionPolicy
} from "valkey-common"
import * as R from "ramda"
import { withDeps, Deps, collectorFeaturesDisabled, KUBERNETES_METRICS_UNAVAILABLE } from "./utils"
import { readKeyEvictionPolicy, readClusterSlotStatsEnabled } from "../utils"

// One node's reply from the metrics server. Its tuples have no nodeId; the merge below adds it for HotKeysResponse.
type MetricsHotKeysResponse = {
  nodeId: string
  hotKeys: [string, number, number | null, number, number?][]
  checkAt: number
  monitorRunning: boolean
  lastCollectedAt: number | null
}

const sendHotKeysFulfilled = (
  ws: WebSocket,
  replyId: AggregateReplyId, // Hotkeys aggregates all cluster nodes into one result
  parsedResponse: HotKeysResponse,
  nodeErrors?: NodeError[],
  configUpdates?: { keyEvictionPolicy?: KeyEvictionPolicy; clusterSlotStatsEnabled?: boolean },
) => {
  ws.send(
    JSON.stringify({
      type: VALKEY.HOTKEYS.hotKeysFulfilled,
      payload: {
        ...replyId,
        parsedResponse,
        ...(nodeErrors?.length ? { nodeErrors } : {}),
        ...(configUpdates?.keyEvictionPolicy !== undefined && { keyEvictionPolicy: configUpdates.keyEvictionPolicy }),
        ...(configUpdates?.clusterSlotStatsEnabled !== undefined && { clusterSlotStatsEnabled: configUpdates.clusterSlotStatsEnabled }),
      },
    }),
  )
}

const sendHotKeysError = (
  ws: WebSocket,
  nodeId: string,
  error: unknown,
  clusterId?: unknown,
) => {
  console.error(error)
  ws.send(
    JSON.stringify({
      type: VALKEY.HOTKEYS.hotKeysError,
      payload: {
        ...(typeof clusterId === "string" && clusterId && { clusterId }),
        nodeId,
        error: error instanceof Error ? error.message : String(error),
      },
    }),
  )
}

export const hotKeysRequested = withDeps<Deps, void>(
  async ({ ws, metricsServerMap, action, clusterNodesRegistry, clients }) => {
    const { connectionId, clusterId, lfuEnabled, clusterSlotStatsEnabled } = action.payload
    if (collectorFeaturesDisabled()) {
      sendHotKeysError(ws, toNodeId(connectionId), KUBERNETES_METRICS_UNAVAILABLE, clusterId)
      return
    }
    const count = Number(action.payload.count) || Number(process.env.HOT_KEYS_COUNT) || 50

    let client = clients?.get(connectionId)?.client
    if (!client && clusterId && clients) {
      for (const entry of clients.values()) {
        if (entry.clusterId === clusterId) {
          client = entry.client
          break
        }
      }
    }

    let liveKeyEvictionPolicy: KeyEvictionPolicy | undefined
    let liveClusterSlotStatsEnabled: boolean | undefined

    if (client) {
      try {
        const isCluster = Boolean(clusterId) || client.constructor.name === "GlideClusterClient"
        if (isCluster) {
          const [evictionPolicy, slotStats] = await Promise.all([
            readKeyEvictionPolicy(client),
            readClusterSlotStatsEnabled(client as never),
          ])
          liveKeyEvictionPolicy = evictionPolicy
          liveClusterSlotStatsEnabled = slotStats
        } else {
          liveKeyEvictionPolicy = await readKeyEvictionPolicy(client)
          liveClusterSlotStatsEnabled = false
        }
      } catch (err) {
        console.warn("[Hot keys] Failed to query live config:", err)
      }
    }

    const effectiveLfuEnabled = liveKeyEvictionPolicy !== undefined
      ? liveKeyEvictionPolicy.includes("lfu")
      : Boolean(lfuEnabled)

    const effectiveClusterSlotStatsEnabled = liveClusterSlotStatsEnabled !== undefined
      ? liveClusterSlotStatsEnabled
      : Boolean(clusterSlotStatsEnabled)

    const useHotSlots = effectiveClusterSlotStatsEnabled && effectiveLfuEnabled

    const configUpdates = {
      keyEvictionPolicy: liveKeyEvictionPolicy,
      clusterSlotStatsEnabled: liveClusterSlotStatsEnabled,
    }

    const nodes =
      typeof clusterId === "string" 
        ? clusterNodesRegistry.get(clusterId)
        : undefined

    const nodeIds = nodes ? Object.keys(nodes) : [toNodeId(connectionId)]

    const promises = nodeIds.map(async (nodeId: string) => {
      const metricsServerURI = metricsServerMap.get(nodeId)?.metricsURI
      if (!metricsServerURI) {
        console.warn("Metrics server not started for node: ", nodeId)
        return { nodeId, error: "Metrics server not started" } as NodeError
      }
      const url = buildUrl(metricsServerURI, "/hot-keys", {
        ...(useHotSlots ? { useHotSlots: "true" } : {}),
        count,
      })
      try {
        console.debug("[Hot keys] Fetching from:", url)
        const initialResponse = await fetch(url)
        if (!initialResponse.ok) {
          const errorBody = await initialResponse.json() as { error?: string }
          return { nodeId, error: errorBody.error ?? `HTTP ${initialResponse.status}` } as NodeError
        }
        const initialParsedResponse = await initialResponse.json() as MetricsHotKeysResponse
        // Reads monitor data and returns when to fetch results (`checkAt`).
        if (initialParsedResponse.checkAt) {
          // Monitor collects data in memory for the full duration, then writes
          // to disk asynchronously after collectLogs returns. The re-fetch may
          // arrive before the write completes. Wait until checkAt, then retry up
          // to 3 times (1s apart) if data still isn't available.
          const delay = initialParsedResponse.checkAt - Date.now()
          await new Promise((resolve) => setTimeout(resolve, Math.max(delay, 0)))

          let result = initialParsedResponse
          for (let attempt = 0; attempt < 3; attempt++) {
            await new Promise((resolve) => setTimeout(resolve, 1000))
            const dataResponse = await fetch(url)
            result = await dataResponse.json() as MetricsHotKeysResponse
            if (result.hotKeys?.length > 0) return result
          }
          return result
        }
        else {
          return initialParsedResponse
        }
      } catch (error) {
        return { nodeId, error: error instanceof Error ? error.message : String(error) } as NodeError
      }
    })

    const settled = await Promise.all(promises)
    const results = settled.filter((r): r is MetricsHotKeysResponse => !!r && "hotKeys" in r)
    const nodeErrors = settled.filter((r): r is NodeError => !!r && "error" in r)

    if (results.length === 0) {
      if (nodes) {
        const emptyResponse: HotKeysResponse = { hotKeys: [], monitorRunning: false, checkAt: 0, nodeId: "" }
        sendHotKeysFulfilled(ws, { clusterId: clusterId as string }, emptyResponse, nodeErrors, configUpdates)
        return
      }
      // Standalone: surface the node's error if it failed; otherwise emit an
      // empty fulfilled so the request still terminates (clears the spinner).
      if (nodeErrors[0]) {
        sendHotKeysError(ws, toNodeId(connectionId), nodeErrors[0].error)
      } else {
        const nodeId = toNodeId(connectionId)
        const emptyResponse: HotKeysResponse = { hotKeys: [], monitorRunning: false, checkAt: 0, nodeId }
        sendHotKeysFulfilled(ws, { nodeId }, emptyResponse, undefined, configUpdates)
      }
      return
    }

    if (!nodes) {
      sendHotKeysFulfilled(ws, { nodeId: toNodeId(connectionId) }, results[0] as unknown as HotKeysResponse, undefined, configUpdates)
      return
    }

    type HotKeyTuple = [string, number, number | null, number, string, number?]
    const aggregatedHotKeys = R.pipe(
      R.chain(({ hotKeys, nodeId: nId }: MetricsHotKeysResponse) =>
        hotKeys.map(
          ([key, count, size, ttl, slotId]) => [key, count, size, ttl, nId, slotId] as HotKeyTuple,
        ),
      ),
      R.reduce((acc: Record<string, HotKeyTuple>, [key, count, size, ttl, nId, slotId]: HotKeyTuple) => ({
        ...acc,
        [key]: [key, (acc[key]?.[1] ?? 0) + count, acc[key]?.[2] ?? size, acc[key]?.[3] ?? ttl, nId, acc[key]?.[5] ?? slotId] as HotKeyTuple,
      }), {}),
      R.values,
      R.sort(R.descend(R.nth(1) as (x: HotKeyTuple) => number)),
      R.take(count),
    )(results)
    const { checkAt, nodeId } = results[0]
    const monitorRunning = results.every((r) => r.monitorRunning)
    const lastCollectedAt = results.reduce((max, r) => Math.max(max, r.lastCollectedAt ?? 0), 0) || null
    const aggregatedResponse = {
      hotKeys: aggregatedHotKeys, monitorRunning, checkAt, nodeId, lastCollectedAt,
    } as unknown as HotKeysResponse
    sendHotKeysFulfilled(ws, { clusterId: clusterId as string }, aggregatedResponse, nodeErrors, configUpdates)
  })
