import { GlideClient, GlideClusterClient, ConnectionError, ClosingError, TimeoutError, Decoder } from "@valkey/valkey-glide"
import WebSocket from "ws"
import { VALKEY, parseCommandArgs } from "valkey-common"
import { decodeValkeyBytes, parseResponse } from "./utils"

export const isRequestError = (x: unknown): x is Error | string =>
  x instanceof Error ||
  (typeof x === "string" && x.startsWith("ResponseError:"))

export { parseCommandArgs }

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
  payload: { command: string; connectionId: string },
) {
  let startTime: number | undefined
  try {
    const commandArgs = parseCommandArgs(payload.command)
    startTime = performance.now()
    // A write command may already have run when the string decoder encounters binary data.
    const response = await client.customCommand(commandArgs, { decoder: Decoder.Bytes })
    const durationMs = performance.now() - startTime
    const isError = isRequestError(response)
    const reply = normalizeCommandReply(response)

    ws.send(
      JSON.stringify({
        meta: {
          command: payload.command,
          connectionId: payload.connectionId,
          durationMs,
        },
        type: isError
          ? VALKEY.COMMAND.sendFailed
          : VALKEY.COMMAND.sendFulfilled,
        // INFO formatting would reinterpret colons in an ordinary value or hash field.
        payload: !isError && commandArgs[0]?.toUpperCase() === "INFO"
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
