import net from "node:net"
import { identityOf, type IdentityDetails } from "./owner"

/**
 * Failed-AUTH limit for user-supplied credentials.
 *
 * Valkey does not limit AUTH attempts, and every connect request becomes one,
 * so without this limit the server could be used to guess passwords. Failures
 * are counted per (node address, port, identity) in a fixed window. An attempt
 * that is still in progress also takes a slot, so a burst of concurrent
 * attempts cannot pass the check before the first failure is counted.
 *
 * The key uses the address that the AUTH probe's socket is connected to
 * (`peerKeyOf`), not the host that the user typed. The OS resolver maps many
 * host texts to one address: `127.1`, `2130706433`, `localhost` and any DNS
 * name that points at the node. Each text used to get its own count, and a
 * wildcard DNS service gives an unlimited number of names.
 */
export const AUTH_FAILURE_LIMIT = 10
export const AUTH_FAILURE_WINDOW_MS = 60_000
export const AUTH_LOCKED_MESSAGE = "Too many failed authentication attempts. Try again later."

/** Failures and attempts in progress for one key, in one fixed window. */
type AuthWindow = { count: number; end: number }

const windows = new Map<string, AuthWindow>()

// Remove ended windows so keys that are not used again do not stay in memory.
setInterval(() => {
  const now = Date.now()
  for (const [key, window] of windows) {
    if (window.end <= now) windows.delete(key)
  }
}, AUTH_FAILURE_WINDOW_MS).unref()

export const _resetAuthLimiter = (): void => {
  windows.clear()
}

/** The address and port that a probe socket is connected to. */
export type PeerAddress = { address: string; port: number }

// A node that listens on loopback answers on every address in 127.0.0.0/8 on
// Linux, and on ::1. Without this rule, one node would have 2^24 keys.
const loopback = new net.BlockList()
loopback.addSubnet("127.0.0.0", 8, "ipv4")
loopback.addAddress("::1", "ipv6")

const IPV4_MAPPED = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/

/**
 * One form for each address of a node: IPv6 in compressed lower case with no
 * zone id, an IPv4-mapped IPv6 address as plain IPv4, and every loopback
 * address as `loopback`. Throws when `address` is not an IP address, because
 * the probe always has the socket's address.
 */
export const peerKeyOf = (address: string): string => {
  const family = net.isIP(address.split("%")[0]) === 6 ? "ipv6" : "ipv4"
  const compressed = new net.SocketAddress({ address, family }).address
  if (loopback.check(compressed, family)) return "loopback"
  return IPV4_MAPPED.exec(compressed)?.[1] ?? compressed
}

export const authLimitKey = (details: IdentityDetails, peer: PeerAddress): string =>
  `${peerKeyOf(peer.address)}:${peer.port}|${identityOf(details)}`

const AUTH_ERROR_PATTERN = /WRONGPASS|NOAUTH|invalid username-password pair|user is disabled/i

export const isAuthError = (err: unknown): boolean =>
  AUTH_ERROR_PATTERN.test(err instanceof Error ? err.message : String(err))

export class AuthLockedError extends Error {
  constructor() {
    super(AUTH_LOCKED_MESSAGE)
    this.name = "AuthLockedError"
  }
}

/**
 * Take a slot for one attempt. Returns the window the slot is in, or
 * `undefined` when the key has no free slot. The check and the increment run
 * with no `await` between them, so concurrent callers cannot take one slot.
 */
const reserve = (key: string): AuthWindow | undefined => {
  const now = Date.now()
  let window = windows.get(key)
  if (!window || window.end <= now) {
    window = { count: 0, end: now + AUTH_FAILURE_WINDOW_MS }
    windows.set(key, window)
  }
  if (window.count >= AUTH_FAILURE_LIMIT) return undefined
  window.count++
  return window
}

/**
 * Give back a slot, but only to the window it was taken from. When that window
 * has ended, the key has a new window that the slot is not part of.
 */
const release = (key: string, window: AuthWindow): void => {
  if (windows.get(key) === window && window.count > 0) window.count--
}

/**
 * Run `fn`, which authenticates with the credentials in `details` on the
 * socket connected to `peer`. Throws `AuthLockedError` without calling `fn`
 * when every slot of the key is taken by failures or by attempts in progress.
 * An attempt that fails with an authentication error keeps its slot until the
 * window ends. Any other result gives the slot back.
 */
export async function withAuthLimit<T>(details: IdentityDetails, peer: PeerAddress, fn: () => Promise<T>): Promise<T> {
  const key = authLimitKey(details, peer)
  const window = reserve(key)
  if (!window) throw new AuthLockedError()
  let authFailed = false
  try {
    return await fn()
  } catch (err) {
    authFailed = isAuthError(err)
    throw err
  } finally {
    if (!authFailed) release(key, window)
  }
}
