import tls from "node:tls"
import Valkey from "iovalkey"
import { readCaCertificate, warnIfTlsUnverified } from "./valkey-client"
import type { Socket } from "node:net"
import type { InfoOptions } from "@valkey/valkey-glide"
import type { PeerAddress } from "./auth-limiter"

/**
 * Short-lived AUTH probe on iovalkey.
 *
 * Every connect and topology discovery first proves the presented credentials
 * on the requested node, and the failed-AUTH limit counts each rejection. The
 * probe used to be a Glide client. When Valkey rejects the credentials, Glide
 * 2.5 and 2.6 reject `createClient` but keep the connection in the native
 * core and retry AUTH with the same credentials about every 3 seconds until
 * the process exits, whenever another Glide client is open in the process (the
 * server always has one). No client object is returned, so the server cannot
 * close it. Each failed connect then leaks a client that sends AUTH forever,
 * which fills Valkey's ACL log and the server's threads and memory. This is
 * valkey-glide issue #3352
 * (https://github.com/valkey-io/valkey-glide/issues/3352).
 * Glide's Static discovery mode does not leak, but it reports WRONGPASS only
 * as a timeout, so the limit could not tell a wrong password from a slow node.
 *
 * So the probe uses iovalkey: one socket, no reconnect, and an explicit AUTH
 * command whose reply decides the result. The socket is always closed, so a
 * rejection leaves nothing behind. Working clients stay on Glide.
 *
 * The probe does TLS in Node, and the working client does TLS in Glide's
 * Rust core. Both verify the certificate and the host name. The probe trusts
 * the same roots as Glide: the operator's CA file when one is set, or else the
 * OS trust store (plus Node's bundled roots). In rare cases the two TLS
 * stacks still disagree, and a connect then fails after the probe passed.
 */

/** Credentials sent in the probe's AUTH command. IAM tokens are already signed or minted. */
export type ProbeCredentials = { username?: string; password: string }

export type AuthProbeOptions = {
  host: string
  port: number
  credentials?: ProbeCredentials
  useTLS: boolean
  verifyTlsCertificate: boolean
  caCertPath?: string
}

/** The commands the server runs on a probe after Valkey accepts the credentials. */
export type AuthProbe = {
  /** The address and port that the probe's socket is connected to, from the socket itself. */
  peer: PeerAddress
  info: (sections: InfoOptions[]) => Promise<string>
  customCommand: (args: string[]) => Promise<unknown>
  close: () => void
}

/**
 * Runs `authenticate` (the AUTH command, or PING without credentials) for a
 * socket that is connected to `peer`. The caller puts the failed-AUTH limit
 * here (`withAuthLimit`), because only the socket knows which node the host
 * resolved to.
 */
export type AuthGate = (peer: PeerAddress, authenticate: () => Promise<unknown>) => Promise<unknown>

// Same limits as the Glide clients (`buildSharedOptions` in valkey-client.ts).
const CONNECT_TIMEOUT_MS = 30_000
const COMMAND_TIMEOUT_MS = 5_000

let defaultRoots: string[] | undefined

// Glide verifies against the OS trust store when no CA file is set. Node uses
// only its bundled roots unless it is told otherwise, so add the OS roots.
const osAndBundledRoots = (): string[] | undefined => {
  if (!defaultRoots) {
    try {
      defaultRoots = [...new Set([...tls.getCACertificates("default"), ...tls.getCACertificates("system")])]
    } catch (err) {
      console.warn("Unable to read the OS trust store for the AUTH probe; using Node's bundled roots:", err)
      return undefined
    }
  }
  return defaultRoots
}

const tlsOptions = ({ useTLS, verifyTlsCertificate, caCertPath }: AuthProbeOptions): tls.ConnectionOptions | undefined => {
  if (!useTLS) return undefined
  warnIfTlsUnverified(useTLS, verifyTlsCertificate)
  if (verifyTlsCertificate === false) return { rejectUnauthorized: false }
  if (caCertPath) return { ca: readCaCertificate(caCertPath) }
  const ca = osAndBundledRoots()
  return ca ? { ca } : {}
}

// `normalizeEndpoint` keeps IPv6 brackets; Node's `net` wants the bare address.
const socketHost = (host: string): string => host.replace(/^\[(.*)\]$/, "$1")

/**
 * Open a socket to the node, then authenticate through `gate`. Resolves with a
 * probe that can run commands, or rejects with Valkey's reply (WRONGPASS,
 * NOAUTH), the gate's error or the socket error. On rejection the socket is
 * already closed.
 *
 * The socket connects before the gate runs, and the probe sends no bytes
 * until the gate calls `authenticate` (no ready check, no SELECT, and no AUTH
 * from the client options). Node tries each address of the host in turn, so a
 * name with an IPv6 and an IPv4 address works as before.
 *
 * Without credentials the probe sends PING, so a node that requires a
 * password rejects the attempt here with NOAUTH, inside the failed-AUTH limit.
 */
async function connect(options: AuthProbeOptions, gate: AuthGate): Promise<AuthProbe> {
  const client = new Valkey({
    host: socketHost(options.host),
    port: options.port,
    family: 0,
    tls: tlsOptions(options),
    lazyConnect: true,
    connectTimeout: CONNECT_TIMEOUT_MS,
    commandTimeout: COMMAND_TIMEOUT_MS,
    retryStrategy: () => null,
    maxRetriesPerRequest: 0,
    enableOfflineQueue: false,
    enableReadyCheck: false,
    autoResubscribe: false,
  })
  // iovalkey reports socket failures (refused, timeout, TLS) as `error`
  // events and then rejects `connect()` with a generic message. Keep the
  // first event, which names the cause.
  let socketError: Error | undefined
  client.on("error", (err: Error) => { socketError ??= err })

  const close = () => client.disconnect()
  let peer: PeerAddress
  try {
    await client.connect()
    peer = peerOf(client.stream)
  } catch (err) {
    close()
    throw socketError ?? err
  }
  try {
    const { credentials } = options
    await gate(peer, () => {
      if (!credentials) return client.call("PING")
      if (credentials.username) return client.call("AUTH", credentials.username, credentials.password)
      return client.call("AUTH", credentials.password)
    })
  } catch (err) {
    close()
    throw socketError ?? err
  }

  return {
    peer,
    info: async (sections) => String(await client.call("INFO", ...sections)),
    customCommand: ([command, ...args]) => client.call(command, ...args),
    close,
  }
}

/** The socket's remote address and port. A connected socket always has both. */
const peerOf = (stream: Socket): PeerAddress => {
  const { remoteAddress, remotePort } = stream
  if (remoteAddress === undefined || remotePort === undefined) {
    throw new Error("The AUTH probe socket has no remote address")
  }
  return { address: remoteAddress, port: remotePort }
}

const internals = { connect }

/**
 * Prove the credentials in `options` on one node, with the AUTH command run
 * through `gate`. See the module comment for why this is not Glide.
 */
export const openAuthProbe = (options: AuthProbeOptions, gate: AuthGate): Promise<AuthProbe> =>
  internals.connect(options, gate)

export { internals as __test__ }
