// The get_command_logs tool: recent slow commands, large requests or large replies,
// as on the Valkey Admin command logs page. On a cluster it merges every node.
import {
  COMMANDLOG_TYPE,
  VALKEY,
  type CommandLogRow,
  type CommandLogType,
  type CommandLogsErrorPayload,
  type CommandLogsFulfilledPayload,
  type CommandLogsRequestPayload,
  type CommandLogsResponse,
  type LargeCommandLogEntry,
  type NodeError,
  type SlowCommandLogEntry
} from "valkey-common"
import { z } from "zod"
import { METRICS_NOT_STARTED, NotReadyError, retryWhileNotReady } from "./not-ready"
import { toolResult } from "./tool-result"
import type { AdminClient } from "../admin-client"
import type { McpServer } from "@modelcontextprotocol/server"

type ParsedCommandLogs = Pick<CommandLogsResponse, "nodeId"> & { rows: Pick<CommandLogRow, "values">[] }

const METRICS_URI_NOT_FOUND = "Metrics server URI not found"
const NEEDS_COMMANDLOG = "Command logs need Valkey 8.1 or later, which adds the COMMANDLOG command"
const TRUNCATED_ARGS = /^\.\.\. \((\d+) more arguments\)$/
// Fetch every retained entry, since the collector keeps them newest first and
// cuts to the requested count before this tool can sort by duration or size.
const FETCH_COUNT = 100

const inputSchema = z.object({
  type: z.enum([COMMANDLOG_TYPE.SLOW, COMMANDLOG_TYPE.LARGE_REQUEST, COMMANDLOG_TYPE.LARGE_REPLY] satisfies CommandLogType[])
    .default(COMMANDLOG_TYPE.SLOW)
    .describe("Which log to read: slow commands, large requests or large replies"),
  count: z.number().int().min(1).max(100).default(20)
    .describe("How many entries to return, largest duration or size first"),
})

const nodeErrorSchema = z.object({
  nodeId: z.string(),
  error: z.string(),
}) satisfies z.ZodType<NodeError>

const logEntryBaseSchema = z.object({
  id: z.string(),
  ts: z.number(),
  argv: z.array(z.string()).default([]),
  addr: z.string(),
  client: z.string(),
  nodeId: z.string().optional(),
})

const slowEntrySchema = logEntryBaseSchema.extend({
  duration_us: z.number(),
}) satisfies z.ZodType<SlowCommandLogEntry>

const largeEntrySchema = logEntryBaseSchema.extend({
  size: z.number(),
}) satisfies z.ZodType<LargeCommandLogEntry>

const logEntrySchema = z.union([slowEntrySchema, largeEntrySchema])

const responseSchema = z.object({
  rows: z.array(z.object({ values: z.array(logEntrySchema).default([]) })).default([]),
  nodeId: z.string().optional(),
}) satisfies z.ZodType<ParsedCommandLogs>

const fulfilledPayloadSchema = z.object({
  parsedResponse: responseSchema,
  nodeErrors: z.array(nodeErrorSchema).optional(),
}) satisfies z.ZodType<
  Pick<CommandLogsFulfilledPayload, "nodeErrors"> & {
    parsedResponse: ParsedCommandLogs
  }
>

const errorPayloadSchema = z.object({
  error: z.string(),
}) satisfies z.ZodType<Pick<CommandLogsErrorPayload, "error">>

const entrySchema = z.object({
  id: z.string(),
  timestamp: z.number().describe("When the command ran, in milliseconds since the epoch"),
  durationMicroseconds: z.number().optional().describe("Execution time, for slow commands"),
  sizeBytes: z.number().optional().describe("Request or reply size, for large requests and large replies"),
  command: z.string().describe("Command name only. Arguments are never returned, so key names and values stay out"),
  argumentCount: z.number(),
  clientAddress: z.string(),
  clientName: z.string(),
  nodeId: z.string().optional(),
})

const outputSchema = z.object({
  type: inputSchema.shape.type.unwrap(),
  entries: z.array(entrySchema),
  nodeErrors: z.array(nodeErrorSchema),
})

const isMissingCommandLog = (error: string) => /unknown command/i.test(error)

// Counts arguments without returning them. Valkey truncates long argv to
// "... (N more arguments)", so that marker adds N instead of counting as one.
const countArguments = (argv: string[]) => {
  const truncated = TRUNCATED_ARGS.exec(argv.at(-1) ?? "")
  return truncated ? argv.length - 2 + Number(truncated[1]) : Math.max(argv.length - 1, 0)
}

const toEntry = (entry: z.infer<typeof logEntrySchema>, fallbackNodeId?: string) => {
  const nodeId = entry.nodeId ?? fallbackNodeId
  return {
    id: entry.id,
    timestamp: entry.ts,
    ...("duration_us" in entry ? { durationMicroseconds: entry.duration_us } : { sizeBytes: entry.size }),
    command: (entry.argv[0] ?? "").toUpperCase(),
    argumentCount: countArguments(entry.argv),
    clientAddress: entry.addr,
    clientName: entry.client,
    ...(nodeId !== undefined && { nodeId }),
  }
}

const rank = (entry: z.infer<typeof entrySchema>) => entry.durationMicroseconds ?? entry.sizeBytes ?? entry.timestamp

// Requests one command log type, passing the cluster ID so the server queries
// every node, and returns the largest entries first. Throws NotReadyError while
// collectors are starting, either as the whole reply's error or when every node
// fails with that error.
const fetchCommandLogs = async (admin: AdminClient, { type, count }: z.infer<typeof inputSchema>) => {
  const reply = await admin.requestWithAccess(
    { page: "activity", feature: "commandLogs" },
    VALKEY.COMMANDLOGS.commandLogsRequested,
    ({ clusterId }) => {
      const payload: CommandLogsRequestPayload = { connectionId: admin.connectionId, clusterId, commandLogType: type, count: FETCH_COUNT }
      return { ...payload }
    },
    [VALKEY.COMMANDLOGS.commandLogsFulfilled, VALKEY.COMMANDLOGS.commandLogsError],
  )
  if (reply.type === VALKEY.COMMANDLOGS.commandLogsError) {
    const message = errorPayloadSchema.safeParse(reply.payload).data?.error ?? "Valkey Admin could not load command logs"
    if (message === METRICS_NOT_STARTED || message === METRICS_URI_NOT_FOUND) throw new NotReadyError(METRICS_NOT_STARTED)
    throw new Error(isMissingCommandLog(message) ? NEEDS_COMMANDLOG : message)
  }
  const { parsedResponse, nodeErrors = [] } = fulfilledPayloadSchema.parse(reply.payload)
  const entries = parsedResponse.rows
    .flatMap((row) => row.values)
    .map((value) => toEntry(value, parsedResponse.nodeId))
    .sort((a, b) => rank(b) - rank(a))
    .slice(0, count)
  if (entries.length === 0 && nodeErrors.length > 0) {
    if (nodeErrors.every(({ error }) => error === METRICS_NOT_STARTED)) throw new NotReadyError(METRICS_NOT_STARTED)
    if (nodeErrors.every(({ error }) => isMissingCommandLog(error))) throw new Error(NEEDS_COMMANDLOG)
  }
  const result: z.infer<typeof outputSchema> = { type, entries, nodeErrors }
  return result
}

// Registers get_command_logs on the MCP server.
export const registerCommandLogs = (server: McpServer, admin: AdminClient) =>
  server.registerTool(
    "get_command_logs",
    {
      title: "Command logs (via Valkey Admin)",
      description:
        "Returns recent slow commands, large requests or large replies from COMMANDLOG, as shown on the Valkey Admin command logs page, " +
        "largest duration or size first. In cluster mode it covers every node. Each node keeps its latest 50 entries per log, " +
        "so this shows recent activity, not a time range. Returns the command name and argument count only, never the arguments. " +
        "Requires Valkey 8.1 or later.",
      inputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) => toolResult(await retryWhileNotReady(() => fetchCommandLogs(admin, input))),
  )
