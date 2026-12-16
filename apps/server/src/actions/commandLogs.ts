import { type WebSocket } from "ws"
import {
  VALKEY,
  type AggregateReplyId,
  type CommandLogEntry,
  type CommandLogType,
  type CommandLogsResponse,
  type NodeError,
  toNodeId
} from "valkey-common"
import * as R from "ramda"
import {
  withDeps,
  Deps,
  collectorFeaturesDisabled,
  collectorFetch,
  collectorTargetFor,
  type CollectorTarget,
  KUBERNETES_METRICS_UNAVAILABLE
} from "./utils"

const sendCommandLogsFulfilled = (
  ws: WebSocket,
  replyId: AggregateReplyId, // Commandlogs aggregates all cluster nodes into one result
  parsedResponse: CommandLogsResponse,
  commandLogType: CommandLogType,
  nodeErrors?: NodeError[],
) => {
  ws.send(
    JSON.stringify({
      type: VALKEY.COMMANDLOGS.commandLogsFulfilled,
      payload: {
        ...replyId,
        parsedResponse,
        commandLogType,
        ...(nodeErrors?.length ? { nodeErrors } : {}),
      },
    }),
  )
}

const sendCommandLogsError = (
  ws: WebSocket,
  nodeId: string,
  error: unknown,
  clusterId?: unknown,
) => {
  console.error(error)
  ws.send(
    JSON.stringify({
      type: VALKEY.COMMANDLOGS.commandLogsError,
      payload: {
        ...(typeof clusterId === "string" && clusterId && { clusterId }),
        nodeId,
        error: error instanceof Error ? error.message : String(error),
      },
    }),
  )
}

const fetchCommandLogs = async (target: CollectorTarget, commandLogType: CommandLogType, count: number): Promise<CommandLogsResponse> => {
  const fetchOnce = () =>
    collectorFetch(target, "GET", "/commandlog", { type: commandLogType, count }, undefined, { timeoutMs: null })
  const initialResponse = await fetchOnce()
  if (!initialResponse.ok) {
    const body = await initialResponse.json().catch(() => ({})) as { error?: string }
    throw new Error(body.error ?? `HTTP ${initialResponse.status}`)
  }
  const parsed = await initialResponse.json() as CommandLogsResponse
  if (parsed.checkAt) {
    const delay = parsed.checkAt - Date.now()
    await new Promise((resolve) => setTimeout(resolve, delay))
    const dataResponse = await fetchOnce()
    return await dataResponse.json() as CommandLogsResponse
  }
  return parsed
}

export const commandLogsRequested = withDeps<Deps, void>(
  async ({ ws, metricsServerMap, action, clusterNodesRegistry, ownerState }) => {
    const { connectionId, clusterId } = action.payload
    if (collectorFeaturesDisabled()) {
      sendCommandLogsError(ws, toNodeId(connectionId), KUBERNETES_METRICS_UNAVAILABLE, clusterId)
      return
    }
    const commandLogType: CommandLogType = action.payload.commandLogType as CommandLogType
    const count = Number(action.payload.count) || Number(process.env.COMMAND_LOGS_COUNT) || 100

    const nodes = typeof clusterId === "string" ? clusterNodesRegistry.get(clusterId) : undefined
    const nodeIds = nodes ? Object.keys(nodes) : [toNodeId(connectionId)]

    const promises = nodeIds.map(async (nodeId: string) => {
      const target = collectorTargetFor(nodeId, metricsServerMap, ownerState)
      if (!target.uri) {
        if (!nodes) sendCommandLogsError(ws, nodeId, new Error("Metrics server URI not found"))
        return { nodeId, error: "Metrics server not started" } as NodeError
      }
      try {
        console.debug(`[Command Logs ${commandLogType}] Fetching /commandlog for node:`, nodeId)
        return await fetchCommandLogs(target, commandLogType, count)
      } catch (error) {
        if (!nodes) sendCommandLogsError(ws, nodeId, error)
        return { nodeId, error: error instanceof Error ? error.message : String(error) } as NodeError
      }
    })

    const settled = await Promise.all(promises)
    const results = settled.filter((r): r is CommandLogsResponse => !!r && "rows" in r)
    const nodeErrors = nodes ? settled.filter((r): r is NodeError => !!r && "error" in r) : []

    if (!nodes) {
      if (results[0]) sendCommandLogsFulfilled(ws, { nodeId: toNodeId(connectionId) }, results[0], commandLogType)
      return
    }

    const sortedValues = R.pipe(
      R.chain((r: CommandLogsResponse) => (r.rows ?? []).map((row) => ({ row, nodeId: r.nodeId }))),
      R.chain(({ row, nodeId }): CommandLogEntry[] => (row.values ?? []).map((v) => ({ ...v, nodeId }))),
      R.sort(
        R.descend(
          (v: CommandLogEntry) =>
            "duration_us" in v ? v.duration_us : v.size ?? v.ts,
        ),
      ),
    )(results)

    const limitedValues = sortedValues.slice(0, count)
    const totalCount = results[0]?.count ?? 0
    sendCommandLogsFulfilled(
      ws,
      { clusterId: clusterId as string },
      { rows: [{ ts: Date.now(), metric: commandLogType, values: limitedValues }], count: totalCount, checkAt: 0 },
      commandLogType,
      nodeErrors,
    )
  })
