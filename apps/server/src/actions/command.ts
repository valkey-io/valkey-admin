import { VALKEY, findBlockedCommand, safeParseCommandArgs } from "valkey-common"
import { sendValkeyRunCommand } from "../send-command"
import { type Deps, withDeps } from "./utils"

type CommandAction = {
  command: string
  connectionId: string
}

export const sendRequested = withDeps<Deps, void>(
  async ({ ws, clients, connectionId, action }) => {
    const payload = action.payload as CommandAction

    const reject = (message: string) =>
      ws.send(
        JSON.stringify({
          meta: { command: payload.command, connectionId: payload.connectionId },
          type: VALKEY.COMMAND.sendFailed,
          payload: message,
        }),
      )

    const parsed = safeParseCommandArgs(payload.command)
    if (!parsed.ok) {
      reject(parsed.error)
      return
    }

    const blocked = findBlockedCommand(parsed.args)
    if (blocked) {
      reject(`Command blocked: ${blocked.reason}`)
      return
    }

    const connection = clients.get(connectionId!)

    if (connection) {
      sendValkeyRunCommand(connection.client, ws, payload)
      return
    }

    ws.send(
      JSON.stringify({
        type: VALKEY.COMMAND.sendFailed,
        payload: {
          error: "Invalid connection Id",
        },
      }),
    )
  },
)
