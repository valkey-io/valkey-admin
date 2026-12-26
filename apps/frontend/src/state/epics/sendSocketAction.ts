import { getSocket } from "./wsEpics"
import type { PayloadAction } from "@reduxjs/toolkit"

/**
 * Sends an action over the active WebSocket, handling unavailable-socket
 * errors so an unguarded caller cannot terminate the merged root epic stream.
 */
export const sendSocketAction = (
  action: PayloadAction<unknown>,
  onUnavailable?: (errorMessage: string) => void,
): boolean => {
  try {
    getSocket().next(action)
    return true
  } catch (err) {
    const message = err instanceof Error ? err.message : "WebSocket is not connected"
    if (onUnavailable) {
      onUnavailable(message)
    } else {
      console.error("Failed to send WebSocket action:", action.type, message)
    }
    return false
  }
}
