import { VALKEY } from "valkey-common"
import { safeSend } from "./actions/utils"
import type WebSocket from "ws"

/**
 * Tell the page that the server rejected an action before it reached a
 * handler, for example an action on a connection that this socket did not
 * open. Without a reply, the page waits for an answer that never comes.
 *
 * `reason` comes from `resolveAction` and names only ids from the request
 * and the socket binding. It never holds a secret.
 */
export function replyToRejectedAction(
  ws: WebSocket,
  action: { type: string; payload?: { connectionId?: unknown } },
  reason: string,
): void {
  const connectionId = typeof action.payload?.connectionId === "string" ? action.payload.connectionId : undefined
  safeSend(ws, JSON.stringify({
    type: VALKEY.ERROR.actionRejected,
    payload: {
      actionType: action.type,
      ...(connectionId !== undefined && { connectionId }),
      reason,
    },
  }))
}
