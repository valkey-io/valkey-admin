import { createSelector, createSlice } from "@reduxjs/toolkit"
import { VALKEY } from "@common/src/constants.ts"
import { toNodeId } from "@common/src/connection-id.ts"
import * as R from "ramda"
import type { RootState } from "@/store.ts"

/** The shared MONITOR run of one collector, as the server reports it. */
export interface MonitorEntry {
  monitorRunning: boolean
  checkAt: number | null
  loading: boolean
  error?: string | null
  startedAt: number | null
  startedBy: string | null
  stoppedAt: number | null
  stoppedBy: string | null
  /** Why the last run stopped: `user`, or `maxRunMs` when the collector stopped it. */
  stopReason: "user" | "maxRunMs" | null
  /** When the running run stops by itself, or null. */
  willStopAt: number | null
  /** The last run of each node, with its error. */
  nodes: Array<{ nodeId: string; lastRunAt: number | null; error: string | null }>
  /** Present on a cluster entry. */
  clusterId?: string
  /** The connection of the latest reply. Banner actions send it, because the server accepts only a connectionId that the socket opened. */
  connectionId?: string
}

/**
 * One entry for each collector: keyed by `clusterId` for a cluster, or by
 * the db-less `nodeId` for a standalone node. The keys come from server
 * replies, so the record has no prototype.
 */
type MonitorState = Record<string, MonitorEntry>

const monitorStateOf = (state: RootState): MonitorState => R.path<MonitorState>([VALKEY.MONITOR.name], state) ?? {}

const entryOf = (state: RootState, key: string): MonitorEntry | undefined => {
  const monitor = monitorStateOf(state)
  return Object.hasOwn(monitor, key) ? monitor[key] : undefined
}

/** The run of a standalone node, by its db-less `nodeId`. */
export const selectMonitorRunning = (nodeId: string) => (state: RootState) => entryOf(state, nodeId)?.monitorRunning ?? false

export const selectMonitorLoading = (nodeId: string) => (state: RootState) => entryOf(state, nodeId)?.loading ?? false

export const selectMonitorError = (key: string) => (state: RootState) => entryOf(state, key)?.error ?? null

/** The run of a cluster, by its `clusterId`. */
export const selectClusterMonitorRunning = (clusterId: string) => (state: RootState): boolean =>
  entryOf(state, clusterId)?.monitorRunning ?? false

export const selectClusterMonitorLoading = (clusterId: string) => (state: RootState): boolean =>
  entryOf(state, clusterId)?.loading ?? false

const NO_ERRORS: { nodeId: string; error: string }[] = []

/** The nodes whose last MONITOR run failed, for a partial-run notice. */
export const selectClusterMonitorNodeErrors = (clusterId: string) => (state: RootState): { nodeId: string; error: string }[] => {
  const nodes = entryOf(state, clusterId)?.nodes
  if (!nodes?.some((n) => n.error)) return NO_ERRORS
  return nodes.filter((n): n is { nodeId: string; lastRunAt: number | null; error: string } => !!n.error)
    .map(({ nodeId, error }) => ({ nodeId, error }))
}

export type RunningMonitor = {
  /** The entry key: the `clusterId`, or the db-less `nodeId` of a standalone node. */
  nodeId: string
  connectionId?: string
  clusterId?: string
  startedAt: number | null
  startedBy: string | null
  stoppedAt: number | null
  stoppedBy: string | null
  stopReason: "user" | "maxRunMs" | null
  willStopAt: number | null
  nodeCount: number
}

/** Every running shared run, for the MONITOR banner. */
export const selectRunningMonitorConnections = createSelector(
  [(state: RootState) => monitorStateOf(state)],
  (monitor): RunningMonitor[] => Object.entries(monitor)
    .filter(([, entry]) => entry.monitorRunning)
    .map(([key, entry]) => ({
      nodeId: key,
      connectionId: entry.connectionId,
      clusterId: entry.clusterId,
      startedAt: entry.startedAt,
      startedBy: entry.startedBy,
      stoppedAt: entry.stoppedAt,
      stoppedBy: entry.stoppedBy,
      stopReason: entry.stopReason,
      willStopAt: entry.willStopAt,
      nodeCount: entry.nodes.length,
    })),
)

const emptyEntry = (): MonitorEntry => ({
  monitorRunning: false,
  checkAt: null,
  loading: false,
  startedAt: null,
  startedBy: null,
  stoppedAt: null,
  stoppedBy: null,
  stopReason: null,
  willStopAt: null,
  nodes: [],
})

type ReplyId = { connectionId?: string; clusterId?: string; nodeId?: string }

/** A cluster reply keys by `clusterId`; a standalone reply by its `nodeId`, or the connection's node. */
const keyOf = ({ clusterId, nodeId, connectionId }: ReplyId): string | undefined =>
  (typeof clusterId === "string" && clusterId) || (typeof nodeId === "string" && nodeId)
  || (typeof connectionId === "string" ? toNodeId(connectionId) : undefined)

const ensure = (state: MonitorState, key: string): MonitorEntry => {
  if (!Object.hasOwn(state, key)) state[key] = emptyEntry()
  return state[key]
}

const initialMonitorState: MonitorState = Object.create(null)

const monitorSlice = createSlice({
  name: "monitor",
  initialState: initialMonitorState,
  reducers: {
    monitorRequested: (state, action) => {
      const key = keyOf(action.payload)
      if (key) ensure(state, key).loading = true
    },
    monitorFulfilled: (state, action) => {
      const key = keyOf(action.payload)
      if (!key) return
      const { clusterId, connectionId, parsedResponse } = action.payload
      const entry = ensure(state, key)
      if (clusterId) entry.clusterId = clusterId
      if (connectionId) entry.connectionId = connectionId
      entry.monitorRunning = parsedResponse.monitorRunning ?? false
      entry.checkAt = parsedResponse.checkAt ?? null
      entry.startedAt = parsedResponse.startedAt ?? null
      entry.startedBy = parsedResponse.startedBy ?? null
      entry.stoppedAt = parsedResponse.stoppedAt ?? null
      entry.stoppedBy = parsedResponse.stoppedBy ?? null
      entry.stopReason = parsedResponse.stopReason ?? null
      entry.willStopAt = parsedResponse.willStopAt ?? null
      entry.nodes = Array.isArray(parsedResponse.nodes) ? parsedResponse.nodes : []
      entry.loading = false
      entry.error = null
    },
    monitorError: (state, action) => {
      const key = keyOf(action.payload)
      if (!key) return
      const { clusterId, connectionId, error } = action.payload
      const entry = ensure(state, key)
      if (clusterId) entry.clusterId = clusterId
      if (connectionId) entry.connectionId = connectionId
      entry.error = error
      entry.loading = false
    },
  },
})

export default monitorSlice.reducer
export const {
  monitorRequested,
  monitorFulfilled,
  monitorError,
} = monitorSlice.actions
