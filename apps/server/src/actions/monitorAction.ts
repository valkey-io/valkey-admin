import { type WebSocket } from "ws"
import { VALKEY, MONITOR_ACTION, toNodeId } from "valkey-common"
import { withDeps, type Deps, collectorFetch, safeSend } from "./utils"
import { accessSessions, denialText, featureGate, targetOf, type AccessDenied } from "../user-collectors"
import type { OwnerState } from "../owner"

/** The state of the shared MONITOR run of one collector, from `GET /monitor`. */
type CollectorMonitorState = {
  running: boolean
  startedBy: string | null
  startedAt: number | null
  stoppedBy: string | null
  stoppedAt: number | null
  /** Why the last run stopped: `user`, or `maxRunMs` when the collector stopped it. */
  stopReason?: "user" | "maxRunMs" | null
  willCompleteAt: number | null
  /** When the run stops by itself, or null when it is not running. */
  willStopAt?: number | null
  nodes?: Array<{ nodeId: string; lastRunAt?: number | null; error?: string | null }>
}

type MonitorResponse = {
  monitorRunning: boolean
  checkAt: number | null
  startedAt: number | null
  startedBy: string | null
  stoppedAt: number | null
  stoppedBy: string | null
  stopReason: "user" | "maxRunMs" | null
  willCompleteAt: number | null
  willStopAt: number | null
  nodes: Array<{ nodeId: string; lastRunAt: number | null; error: string | null }>
}

/**
 * One reply for each collector: `{ connectionId, clusterId }` for a cluster,
 * `{ connectionId, nodeId }` for standalone, where `nodeId` is the db-less
 * node id of the connection (the frontend key).
 */
type MonitorReplyId = { connectionId: string; clusterId: string } | { connectionId: string; nodeId: string }

const replyIdOf = (owner: OwnerState, connectionId: string): MonitorReplyId => {
  const clusterId = owner.clients.get(connectionId)?.clusterId
  return clusterId ? { connectionId, clusterId } : { connectionId, nodeId: toNodeId(connectionId) }
}

const toResponse = (state: CollectorMonitorState): MonitorResponse => ({
  monitorRunning: state.running,
  checkAt: state.willCompleteAt,
  startedAt: state.startedAt,
  startedBy: state.startedBy,
  stoppedAt: state.stoppedAt,
  stoppedBy: state.stoppedBy,
  stopReason: state.stopReason ?? null,
  willCompleteAt: state.willCompleteAt,
  willStopAt: state.willStopAt ?? null,
  nodes: (state.nodes ?? []).map(({ nodeId, lastRunAt, error }) => ({ nodeId, lastRunAt: lastRunAt ?? null, error: error ?? null })),
})

const sendMonitorFulfilled = (ws: WebSocket, replyId: MonitorReplyId, parsedResponse: MonitorResponse) => {
  safeSend(ws, JSON.stringify({ type: VALKEY.MONITOR.monitorFulfilled, payload: { ...replyId, parsedResponse } }))
}

const sendMonitorError = (ws: WebSocket, replyId: MonitorReplyId, error: unknown, denied?: AccessDenied) => {
  if (!denied) console.error(error)
  safeSend(ws, JSON.stringify({
    type: VALKEY.MONITOR.monitorError,
    payload: {
      ...replyId,
      error: error instanceof Error ? error.message : String(error),
      ...(denied && { errorKind: "collector-access", accessState: denied.state }),
    },
  }))
}

/**
 * MONITOR status, start and stop of the shared run of the connection's
 * collector. A start or a stop names the Valkey user of the connection, not a
 * user from the browser. The new state goes to every other socket whose own
 * verdict allows MONITOR on that collector, with that socket's connection.
 */
export const monitorRequested = withDeps<Deps, void>(
  async ({ ws, action, ownerState }) => {
    if (!ownerState) return
    const { connectionId, monitorAction } = action.payload
    const replyId = replyIdOf(ownerState, connectionId)

    const gate = await featureGate(ws, ownerState, connectionId, "monitor")
    if ("denied" in gate) {
      sendMonitorError(ws, replyId, new Error(denialText(gate.denied)), gate.denied)
      return
    }
    const { handle } = gate
    const user = ownerState.clients.get(connectionId)?.valkeyUser
    const change = monitorAction === MONITOR_ACTION.START || monitorAction === MONITOR_ACTION.STOP

    try {
      console.debug(`[Monitor] ${String(monitorAction)} on collector ${handle.name}`)
      const response = change
        ? await collectorFetch(targetOf(handle), "POST", `/monitor/${monitorAction === MONITOR_ACTION.START ? "start" : "stop"}`, {}, { user })
        : await collectorFetch(targetOf(handle), "GET", "/monitor")
      const body = await response.json() as CollectorMonitorState & { error?: string }
      if (!response.ok) {
        sendMonitorError(ws, replyId, new Error(body.error ?? `HTTP ${response.status}`))
        return
      }
      const parsedResponse = toResponse(body)
      sendMonitorFulfilled(ws, replyId, parsedResponse)

      // No push for a status, because nothing changed.
      if (!change) return
      for (const target of accessSessions().allowedTargets(handle.name, "monitor")) {
        if (target.ws === ws && target.connectionId === connectionId) continue
        sendMonitorFulfilled(target.ws, replyIdOf(target.owner, target.connectionId), parsedResponse)
      }
    } catch (error) {
      sendMonitorError(ws, replyId, error)
    }
  })
