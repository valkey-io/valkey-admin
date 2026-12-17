import Valkey from "iovalkey"
import { COLLECTOR_AUTH_FAILED_EXIT_CODE } from "valkey-common"

/** The exit code of a collector whose account failed AUTH on the seed. The supervisor reads it. */
export const AUTH_FAILED_EXIT_CODE = COLLECTOR_AUTH_FAILED_EXIT_CODE

const AUTH_ERROR = /WRONGPASS|NOAUTH|invalid username-password pair|user is disabled/i

/** The collector account failed AUTH on the seed. */
export class CollectorAuthError extends Error {}

/**
 * Send AUTH to the seed on one socket, before the Glide client starts.
 *
 * Glide reports a wrong password on a static client only as a timeout, and
 * can keep the failed connection open (valkey-glide#3352). This probe has no
 * reconnect, and the socket always closes. A rejected AUTH throws
 * `CollectorAuthError`. Any other failure (a node that is down) throws the
 * socket error, so the supervisor restarts the collector with a backoff.
 *
 * @param {{ host: string, port: number, username?: string, password?: string, tls?: object }} options
 */
export const checkCollectorAuth = async ({ host, port, username, password, tls }, { createClient = (o) => new Valkey(o) } = {}) => {
  const client = createClient({
    host, port, tls, lazyConnect: true, connectTimeout: 10_000, commandTimeout: 5_000,
    retryStrategy: () => null, maxRetriesPerRequest: 0, enableOfflineQueue: false, enableReadyCheck: false,
  })
  let socketError
  client.on("error", (err) => { socketError ??= err })
  try {
    await client.connect()
    if (password === undefined) await client.call("PING")
    else if (username) await client.call("AUTH", username, password)
    else await client.call("AUTH", password)
  } catch (err) {
    const cause = socketError ?? err
    if (AUTH_ERROR.test(err?.message ?? "")) throw new CollectorAuthError("The collector account failed AUTH on the seed")
    throw cause
  } finally {
    client.disconnect()
  }
}
