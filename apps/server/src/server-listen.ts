import type { Server } from "node:http"

/**
 * Listen on `port` and `bindHost`. Attach the error listener before `listen`, so a bind
 * failure (for example `EADDRINUSE`) goes to `onError` and is not an unhandled
 * `'error'` event that crashes the process with no clear log.
 */
export const bindHttpServer = (
  server: Server,
  { port, bindHost, onListening, onError }: {
    port: number
    bindHost: string
    onListening: () => void
    onError: (err: NodeJS.ErrnoException) => void
  },
): void => {
  server.once("error", onError)
  server.listen(port, bindHost, () => {
    server.off("error", onError)
    onListening()
  })
}
