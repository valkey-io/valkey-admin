import type { COMMANDLOG_TYPE } from "./constants"
import type { NodeError } from "./node-results"
import type { AggregateReplyId } from "./reply-id"

export type CommandLogType = typeof COMMANDLOG_TYPE[keyof typeof COMMANDLOG_TYPE]

export interface CommandLogsRequestPayload {
  connectionId: string
  clusterId?: string
  commandLogType: CommandLogType
  count?: number
}

interface CommandLogEntryBase {
  id: string
  ts: number
  argv: string[]
  addr: string
  client: string
  nodeId?: string
}

export interface SlowCommandLogEntry extends CommandLogEntryBase {
  duration_us: number
}

export interface LargeCommandLogEntry extends CommandLogEntryBase {
  size: number
}

export type CommandLogEntry = SlowCommandLogEntry | LargeCommandLogEntry

export interface CommandLogRow {
  ts: number
  metric: string
  values: CommandLogEntry[]
}

export interface CommandLogsResponse {
  count: number
  rows: CommandLogRow[]
  checkAt?: number | null
  lastUpdatedAt?: number | null
  nodeId?: string
}

export type CommandLogsFulfilledPayload = AggregateReplyId & {
  parsedResponse: CommandLogsResponse
  commandLogType: CommandLogType
  nodeErrors?: NodeError[]
}

export interface CommandLogsErrorPayload {
  nodeId: string
  clusterId?: string
  error: string
}
