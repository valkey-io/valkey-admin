import { createAction, createSlice, type PayloadAction } from "@reduxjs/toolkit"
import * as R from "ramda"
import { VALKEY } from "@common/src/constants"
import { toNodeId } from "@common/src/connection-id.ts"
import type { RootState } from "@/store"

/** The MONITOR settings of a collector. The operator sets them in the collector file. */
export interface MonitorSettings {
  // How long each MONITOR run lasts (ms)
  monitoringDuration?: number
  // How long to wait between runs (ms)
  monitoringInterval?: number
  // The most commands that one run captures
  maxCommandsPerRun?: number
  // The fewest accesses for a key to count as hot
  cutoffFrequency?: number
  // The longest time of the shared run (ms). The collector stops it then.
  maxRunMs?: number
}

export interface ConfigEntry {
  /** The read-only MONITOR settings, or undefined before the first reply. */
  monitoring?: MonitorSettings
  errorMessage?: string | null
}

/**
 * Collector settings keyed by `targetId`: `clusterId` for a cluster, or the
 * db-less `nodeId` for a standalone node. The ids come from server replies,
 * so the record has no prototype.
 */
type ConfigState = Record<string, ConfigEntry>

const initialState: ConfigState = Object.create(null)

type SettingsReplyId = { connectionId: string; clusterId?: string; nodeId?: string }

const targetIdOf = ({ clusterId, nodeId, connectionId }: SettingsReplyId): string | undefined =>
  (typeof clusterId === "string" && clusterId) || (typeof nodeId === "string" && nodeId) || (connectionId && toNodeId(connectionId)) || undefined

const entryOf = (state: ConfigState, targetId: string): ConfigEntry => {
  if (!Object.hasOwn(state, targetId)) state[targetId] = {}
  return state[targetId]
}

export const selectConfig = (targetId: string) => (state: RootState): ConfigEntry | undefined => {
  const config = R.path<ConfigState>([VALKEY.CONFIG.name], state)
  return config && Object.hasOwn(config, targetId) ? config[targetId] : undefined
}

/** The Monitoring dialog opens: the epic asks the server for the collector's settings. */
export const collectorSettingsRequested = createAction<{ connectionId: string; clusterId?: string }>(VALKEY.CONFIG.collectorSettingsRequested)

const MONITOR_FIELDS = ["monitoringDuration", "monitoringInterval", "maxCommandsPerRun", "cutoffFrequency", "maxRunMs"] as const

const configSlice = createSlice({
  name: "config",
  initialState,
  reducers: {
    /** Seeds an empty entry for a connection. The settings come from `collectorSettingsFulfilled`. */
    setConfig: (state, action) => {
      const { connectionId, connectionDetails: { clusterId } } = action.payload
      const targetId = clusterId ?? toNodeId(connectionId)
      entryOf(state, targetId)
    },
    collectorSettingsFulfilled: (state, action: PayloadAction<SettingsReplyId & { settings: MonitorSettings }>) => {
      const targetId = targetIdOf(action.payload)
      if (!targetId) return
      const entry = entryOf(state, targetId)
      entry.monitoring = R.pick(MONITOR_FIELDS, action.payload.settings ?? {})
      entry.errorMessage = null
    },
    collectorSettingsError: (state, action: PayloadAction<SettingsReplyId & { error: string }>) => {
      const targetId = targetIdOf(action.payload)
      if (!targetId) return
      entryOf(state, targetId).errorMessage = action.payload.error
    },
  },
})

export default configSlice.reducer
export const {
  setConfig,
  collectorSettingsFulfilled,
  collectorSettingsError,
} = configSlice.actions
