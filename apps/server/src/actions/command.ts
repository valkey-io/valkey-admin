import { VALKEY, findBlockedCommand, parseCommandArgs } from "valkey-common"
import { sendValkeyRunCommand } from "../send-command"
import { isPrimaryOf, topologyOf } from "../cluster-records"
import { type Deps, withDeps } from "./utils"

type CommandAction = {
  command: string
  connectionId: string
  /** A primary of the connection's cluster. Set by a node page. */
  nodeId?: string
}

export const sendRequested = withDeps<Deps, void>(
  async ({ ws, clients, connectionId, action, ownerState }) => {
    const payload = action.payload as CommandAction

    const reject = (message: string) =>
      ws.send(
        JSON.stringify({
          meta: { command: payload.command, connectionId: payload.connectionId, ...(payload.nodeId && { nodeId: payload.nodeId }) },
          type: VALKEY.COMMAND.sendFailed,
          payload: message,
        }),
      )

    const parsed = parseCommandArgs(payload.command)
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
      // The address comes from the cluster's topology, never from the request.
      // `resolveAction` already checked that the nodeId is a primary there.
      const topology = connection.clusterId && ownerState ? topologyOf(ownerState, connection.clusterId) : undefined
      if (payload.nodeId !== undefined && !isPrimaryOf(topology, payload.nodeId)) {
        reject(`Node ${payload.nodeId} is not a primary of this cluster`)
        return
      }
      const node = payload.nodeId !== undefined ? topology![payload.nodeId] : undefined
      sendValkeyRunCommand(connection.client, ws, {
        command: payload.command,
        connectionId: payload.connectionId,
        ...(node && { nodeId: payload.nodeId, route: { host: node.host, port: Number(node.port) } }),
      })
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
