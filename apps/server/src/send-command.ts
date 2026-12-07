import { GlideClient, GlideClusterClient, ConnectionError, ClosingError, TimeoutError, Decoder } from "@valkey/valkey-glide"
import WebSocket from "ws"
import { VALKEY, parseCommandArgBytes, parseCommandArgs } from "valkey-common"
import { decodeValkeyBytes, parseResponse } from "./utils"

export const isRequestError = (x: unknown): x is Error | string =>
  x instanceof Error ||
  (typeof x === "string" && x.startsWith("ResponseError:"))

export { parseCommandArgs }

const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

/**
 * Splits a command like valkey-cli and keeps the exact bytes: valid UTF-8 arguments are sent
 * as strings, and arguments with raw bytes such as "\xff" are sent as Buffers.
 */
export const toCommandArgs = (command: string): (string | Buffer)[] =>
  parseCommandArgBytes(command).map((bytes) => {
    try {
      return strictUtf8.decode(bytes)
    } catch {
      return Buffer.from(bytes)
    }
  })

function normalizeCommandReply(reply: unknown): unknown {
  if (reply instanceof Uint8Array) return decodeValkeyBytes(reply).value
  if (reply instanceof Error) return reply.message
  if (typeof reply === "bigint") return reply.toString()
  if (Array.isArray(reply)) return reply.map(normalizeCommandReply)
  if (reply !== null && typeof reply === "object") {
    return Object.fromEntries(Object.entries(reply).map(([key, value]) => [key, normalizeCommandReply(value)]))
  }
  return reply
}

export async function sendValkeyRunCommand(
  client: GlideClient | GlideClusterClient,
  ws: WebSocket,
  payload: { command: string; connectionId: string; nodeId?: string; route?: { host: string; port: number } },
) {
  let startTime: number | undefined
  // A node page names its node. Glide still sends a key command to the node that serves the key's slot.
  const nodeMeta = payload.nodeId !== undefined ? { nodeId: payload.nodeId } : {}
  try {
    const commandArgs = toCommandArgs(payload.command)
    startTime = performance.now()
    const route = payload.route && client instanceof GlideClusterClient
      ? { route: { type: "routeByAddress" as const, ...payload.route } }
      : {}
    // A write command may already have run when the string decoder encounters binary data.
    const response = await client.customCommand(commandArgs, { decoder: Decoder.Bytes, ...route })
    const durationMs = performance.now() - startTime
    const isError = isRequestError(response)
    const reply = normalizeCommandReply(response)

    ws.send(
      JSON.stringify({
        meta: {
          command: payload.command,
          connectionId: payload.connectionId,
          ...nodeMeta,
          durationMs,
        },
        type: isError
          ? VALKEY.COMMAND.sendFailed
          : VALKEY.COMMAND.sendFulfilled,
        // INFO formatting would reinterpret colons in an ordinary value or hash field.
        payload: !isError && typeof commandArgs[0] === "string" && commandArgs[0].toUpperCase() === "INFO"
          ? parseResponse(reply)
          : reply,
      }),
    )

  } catch (err) {
    const durationMs = startTime === undefined ? undefined : performance.now() - startTime
    console.error(`Valkey command error for ${payload.connectionId}:`, err)

    // Send command failure
    ws.send(
      JSON.stringify({
        meta: {
          connectionId: payload.connectionId,
          command: payload.command,
          ...nodeMeta,
          ...(durationMs !== undefined && { durationMs }),
        },
        type: VALKEY.COMMAND.sendFailed,
        payload: err instanceof Error ? err.message : String(err),
      }),
    )

    // valkey connection issue. Only triggered when actual connection related error
    if (
      err instanceof ConnectionError || err instanceof TimeoutError || err instanceof ClosingError
    ) {
      ws.send(
        JSON.stringify({
          type: VALKEY.CONNECTION.connectRejected,
          payload: {
            connectionId: payload.connectionId,
            errorMessage: "Connection to Valkey instance lost",
            shouldRetry: true,
          },
        }),
      )
    }

  }
}
