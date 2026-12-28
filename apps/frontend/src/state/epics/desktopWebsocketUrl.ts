import type { ValkeyAdminRuntime } from "@/types/electron"

const DEFAULT_DESKTOP_WS_HOST = "127.0.0.1"
const DEFAULT_DESKTOP_WS_PORT = 8080

/**
 * Builds the Electron renderer WebSocket URL using the explicit loopback IP literal and bound port
 * so Chromium never resolves `localhost` to `[::1]` while the backend listens on `127.0.0.1`.
 */
export function buildDesktopWebsocketURL(runtime?: Partial<ValkeyAdminRuntime>): string {
  const host = runtime?.wsHost?.trim() || DEFAULT_DESKTOP_WS_HOST
  const port = Number.isInteger(runtime?.wsPort) && (runtime?.wsPort as number) > 0 && (runtime?.wsPort as number) <= 65535
    ? (runtime?.wsPort as number)
    : DEFAULT_DESKTOP_WS_PORT
  const baseUrl = `ws://${host}:${port}`
  const token = runtime?.wsToken
  return token ? `${baseUrl}?token=${encodeURIComponent(token)}` : baseUrl
}
