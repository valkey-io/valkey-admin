import { GlideClient, GlideClusterClient, ConnectionError, ClosingError, TimeoutError } from "@valkey/valkey-glide"
import WebSocket from "ws"
import { VALKEY, parseCommandArgBytes, parseCommandArgs } from "valkey-common"
import { parseResponse } from "./utils"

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
    const response = payload.route && client instanceof GlideClusterClient
      ? await client.customCommand(commandArgs, { route: { type: "routeByAddress", ...payload.route } })
      : await client.customCommand(commandArgs)
    const durationMs = performance.now() - startTime
    const isError = isRequestError(response)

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
        payload: isError
          ? response
          : parseResponse(response),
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
        payload: err,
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
