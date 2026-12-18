import { type WebSocket } from "ws"
import { GlideClusterClient } from "@valkey/valkey-glide"
import { VALKEY, toNodeId } from "valkey-common"
import { Deps, withDeps, collectorFetch, safeSend } from "./utils"
import { denialText, featureGate, targetOf, type AccessDenied } from "../user-collectors"

/** The MONITOR settings that the Monitoring dialog shows, from `GET /settings`. */
type MonitorSettings = {
  monitoringDuration?: number
  monitoringInterval?: number
  maxCommandsPerRun?: number
  cutoffFrequency?: number
  maxRunMs?: number
}

const MONITOR_FIELDS = ["monitoringDuration", "monitoringInterval", "maxCommandsPerRun", "cutoffFrequency", "maxRunMs"] as const

type SettingsReplyId = { connectionId: string; clusterId: string } | { connectionId: string; nodeId: string }

const replyIdOf = (connectionId: string, clusterId: unknown): SettingsReplyId =>
  typeof clusterId === "string" && clusterId ? { connectionId, clusterId } : { connectionId, nodeId: toNodeId(connectionId) }

const sendSettingsError = (ws: WebSocket, replyId: SettingsReplyId, error: unknown, denied?: AccessDenied) => {
  if (!denied) console.error(error)
  safeSend(ws, JSON.stringify({
    type: VALKEY.CONFIG.collectorSettingsError,
    payload: {
      ...replyId,
      error: error instanceof Error ? error.message : String(error),
      ...(denied && { errorKind: "collector-access", accessState: denied.state }),
    },
  }))
}

/**
 * The MONITOR settings of the connection's collector, read only. The
 * operator sets them in the collector file. The user needs the
 * "Collector settings view" row of the access check.
 */
export const collectorSettingsRequested = withDeps<Deps, void>(
  async ({ ws, action, ownerState }) => {
    const { connectionId, clusterId } = action.payload
    const replyId = replyIdOf(connectionId, clusterId)
    const gate = await featureGate(ws, ownerState, connectionId, "settings")
    if ("denied" in gate) {
      sendSettingsError(ws, replyId, new Error(denialText(gate.denied)), gate.denied)
      return
    }
    try {
      const response = await collectorFetch(targetOf(gate.handle), "GET", "/settings")
      if (!response.ok) throw new Error(`Collector responded with ${response.status}`)
      const body = await response.json() as { epics?: Record<string, Record<string, unknown>> }
      const monitor = body.epics?.monitor ?? {}
      const settings: MonitorSettings = Object.fromEntries(MONITOR_FIELDS
        .filter((field) => typeof monitor[field] === "number")
        .map((field) => [field, monitor[field]]))
      safeSend(ws, JSON.stringify({ type: VALKEY.CONFIG.collectorSettingsFulfilled, payload: { ...replyId, settings } }))
    } catch (error) {
      sendSettingsError(ws, replyId, error)
    }
  },
)

// TODO: Add frontend component to dispatch this
export const enableClusterSlotStats = withDeps<Deps, void>(
  async ({ clients, connectionId }) => {
    const connection = clients.get(connectionId)
    if (!connection) return
    const args = ["CONFIG", "SET", "cluster-slot-stats-enabled", "yes"]
    if (connection.client instanceof GlideClusterClient) {
      await connection.client.customCommand(args, { route: "allPrimaries" })
    } else {
      await connection.client.customCommand(args)
    }
  },
)
