import { createSlice, type PayloadAction } from "@reduxjs/toolkit"
import { VALKEY } from "@common/src/constants.ts"
import { toNodeId } from "@common/src/connection-id.ts"
import * as R from "ramda"
import { COMMANDLOG_TYPE } from "@common/src/constants.ts"
import type {
  CommandLogRow,
  CommandLogsErrorPayload,
  CommandLogsFulfilledPayload,
  CommandLogsRequestPayload,
  CommandLogType
} from "@common/src/commandlogs.ts"
import type { NodeError } from "@common/src/node-results.ts"
import type { RootState } from "@/store.ts"

// `targetId` is the state key: `clusterId` for a cluster aggregate or the
// db-less `nodeId` for a standalone node.
export const selectCommandLogs =
  (targetId: string, type: CommandLogType) =>
    (state: RootState) =>
      R.path([VALKEY.COMMANDLOGS.name, targetId, "logs", type], state)

export const selectCommandLogsNodeErrors =
  (targetId: string) =>
    (state: RootState) =>
      R.path([VALKEY.COMMANDLOGS.name, targetId, "nodeErrors"], state) ?? []

interface CommandLogState {
  // Keyed by `targetId`: `clusterId` (cluster) or `nodeId` (standalone).
  [targetId: string]: {
    logs: Record<CommandLogType, CommandLogRow[]>
    count: number
    error?: string | null
    loading?: boolean
    nodeErrors?: NodeError[]
  }
}

const initialCommandLogsState: CommandLogState = {}

const commandLogsSlice = createSlice({
  name: "commandLogs",
  initialState: initialCommandLogsState,
  reducers: {
    commandLogsRequested: (state, action: PayloadAction<CommandLogsRequestPayload>) => {
      const { connectionId, clusterId } = action.payload
      // Standalone command logs state is node-level.
      const targetId = clusterId ?? toNodeId(connectionId)
      if (!state[targetId]) {
        state[targetId] = {
          logs: {
            slow: [],
            [COMMANDLOG_TYPE.LARGE_REQUEST]: [],
            [COMMANDLOG_TYPE.LARGE_REPLY]: [],
          },
          count: 50,
          loading: false,
        }
      }
      state[targetId].loading = true
    },
    commandLogsFulfilled: (state, action: PayloadAction<CommandLogsFulfilledPayload>) => {
      const { parsedResponse, nodeErrors, commandLogType } = action.payload
      const targetId = "clusterId" in action.payload ? action.payload.clusterId : action.payload.nodeId
      const { rows, count } = parsedResponse
      if (!state[targetId]) {
        state[targetId] = {
          logs: {
            slow: [],
            [COMMANDLOG_TYPE.LARGE_REQUEST]: [],
            [COMMANDLOG_TYPE.LARGE_REPLY]: [],
          },
          count: 50,
          loading: false,
        }
      }
      state[targetId].logs[commandLogType] = rows
      state[targetId].count = count
      state[targetId].loading = false
      state[targetId].nodeErrors = nodeErrors ?? []
    },
    commandLogsError: (state, action: PayloadAction<CommandLogsErrorPayload>) => {
      const { error } = action.payload
      const targetId = action.payload.clusterId ?? action.payload.nodeId
      if (state[targetId]) {
        state[targetId].error = error
        state[targetId].loading = false
      }
    },
  },
})

export default commandLogsSlice.reducer
export const {
  commandLogsRequested,
  commandLogsFulfilled,
  commandLogsError,
} = commandLogsSlice.actions
