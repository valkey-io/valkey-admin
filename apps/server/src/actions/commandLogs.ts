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
import { withDeps, Deps } from "./utils"
import { denialText, featureGate, readAllNodes, type AccessDenied, type NodeRead } from "../user-collectors"
import type { CollectorHandle } from "../collector-supervisor"
import type { OwnerState } from "../owner"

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
  denied?: AccessDenied,
) => {
  if (!denied) console.error(error)
  ws.send(
    JSON.stringify({
      type: VALKEY.COMMANDLOGS.commandLogsError,
      payload: {
        ...(typeof clusterId === "string" && clusterId && { clusterId }),
        nodeId,
        error: error instanceof Error ? error.message : String(error),
        ...(denied && { errorKind: "collector-access", accessState: denied.state }),
      },
    }),
  )
}

type NodeCommandLogs = CommandLogsResponse & { checkAt?: number | null; nodeId?: string }

/**
 * Read the command logs of every collected node. A node whose first collection
 * has not run yet answers `checkAt`; the read is repeated once after that time.
 */
const readCommandLogs = async (
  handle: CollectorHandle,
  owner: OwnerState,
  connectionId: string,
  commandLogType: CommandLogType,
  count: number,
): Promise<NodeRead<NodeCommandLogs>[]> => {
  const read = () => readAllNodes<NodeCommandLogs>(handle, owner, connectionId, "commandlog", { type: commandLogType, count })
  const first = await read()
  const checkAt = Math.max(0, ...first.map((r) => ("data" in r && r.data.checkAt ? r.data.checkAt : 0)))
  if (checkAt === 0) return first
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, checkAt - Date.now())))
  return read()
}

export const commandLogsRequested = withDeps<Deps, void>(
  async ({ ws, action, ownerState }) => {
    const { connectionId, clusterId } = action.payload
    const commandLogType: CommandLogType = action.payload.commandLogType as CommandLogType
    const count = Number(action.payload.count) || Number(process.env.COMMAND_LOGS_COUNT) || 100
    const isCluster = typeof clusterId === "string" && clusterId !== ""
    const standaloneNodeId = toNodeId(connectionId)

    const gate = await featureGate(ws, ownerState, connectionId, "commandLogs")
    if ("denied" in gate) {
      sendCommandLogsError(ws, standaloneNodeId, new Error(denialText(gate.denied)), clusterId, gate.denied)
      return
    }

    let reads: NodeRead<NodeCommandLogs>[]
    try {
      reads = await readCommandLogs(gate.handle, ownerState!, connectionId, commandLogType, count)
    } catch (error) {
      sendCommandLogsError(ws, standaloneNodeId, error, clusterId)
      return
    }
    const results = reads.flatMap((r) => ("data" in r ? [{ ...r.data, nodeId: r.nodeId }] : []))
    const nodeErrors: NodeError[] = reads.flatMap((r) => ("error" in r ? [{ nodeId: r.nodeId, error: r.error }] : []))

    if (!isCluster) {
      // Standalone keeps the reply of one node, keyed by the db-less node id of the connection.
      if (results[0]) sendCommandLogsFulfilled(ws, { nodeId: standaloneNodeId }, results[0], commandLogType)
      else sendCommandLogsError(ws, standaloneNodeId, new Error(nodeErrors[0]?.error ?? "No command log data"))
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
