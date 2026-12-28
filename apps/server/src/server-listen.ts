import type http from "node:http"

const DEFAULT_SERVER_PORT = 8080
const MAX_TCP_PORT = 65535
const ELECTRON_MODE = "Electron"

/**
 * Resolves the TCP port the server should bind.
 * Desktop (Electron) defaults to ephemeral port `0` so no local user can pre-squat port 8080,
 * while Web mode defaults to `8080`. Explicit `PORT="0"` is preserved rather than coerced to 8080.
 */
export function resolveServerPort(
  envPort: string | undefined,
  deploymentMode: string | undefined,
): number {
  const trimmed = envPort?.trim()
  if (trimmed !== undefined && trimmed !== "") {
    const parsed = Number(trimmed)
    if (Number.isInteger(parsed) && parsed >= 0 && parsed <= MAX_TCP_PORT) {
      return parsed
    }
  }
  return deploymentMode === ELECTRON_MODE ? 0 : DEFAULT_SERVER_PORT
}

/**
 * Resolves the concrete loopback address a local client should dial to reach a server bound to `bindHost`.
 * Avoids `localhost`, whose DNS resolution can hit `[::1]` while the server listens on `127.0.0.1`.
 */
export function resolveLoopbackConnectHost(bindHost: string): string {
  const normalized = bindHost.trim()
  if (normalized === "::1" || normalized === "[::1]" || normalized === "::") {
    return "[::1]"
  }
  if (normalized === "" || normalized === "0.0.0.0") {
    return "127.0.0.1"
  }
  return normalized
}

/**
 * Attaches an error listener before calling `server.listen` so bind failures (`EADDRINUSE`,
 * `EACCES`) report deterministically instead of crashing with an unhandled `'error'` event.
 */
export function bindHttpServer(
  server: http.Server,
  {
    port,
    bindHost,
    onListening,
    onError,
  }: {
    port: number;
    bindHost: string;
    onListening: (actualPort: number) => void;
    onError: (err: NodeJS.ErrnoException) => void;
  },
): void {
  const handleError = (err: NodeJS.ErrnoException) => {
    onError(err)
  }
  server.once("error", handleError)
  server.listen(port, bindHost, () => {
    server.off("error", handleError)
    const address = server.address()
    const actualPort = typeof address === "object" && address !== null ? address.port : port
    onListening(actualPort)
  })
}
