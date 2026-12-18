/**
 * The shared vocabulary of the collector access check.
 *
 * The collector (`apps/metrics/src/access/check.js`) computes the states, the
 * server (`apps/server/src/access-sessions.ts`) enforces them, and the
 * frontend and the MCP server show them. All of them read the pages, the
 * features, the states and the nonce format from this file, so the four
 * sides cannot drift.
 *
 * This file has no Node import, so the frontend can use it.
 */

/**
 * The states of one feature, from best to worst for the user.
 * `not-collected`: the collector does not scan the database of the
 * connection (big keys and hot keys from hot slots only).
 */
export const ACCESS_STATES = [
  "allowed", "denied", "not-bound", "not-configured", "not-collected", "not-ready", "check-unavailable", "not-verified",
] as const

export type AccessState = (typeof ACCESS_STATES)[number]

/** The features of each page that shows collector data. The order is the order of the verdict. */
export const PAGE_FEATURES = {
  // A node dashboard shows one node: its cards (`INFO`, `MEMORY STATS`) and its history.
  nodeDashboard: ["nodeDashboard", "dashboard"],
  activity: ["commandLogs", "bigKeys", "hotKeysSlots", "hotKeysMonitor", "monitor"],
  settings: ["settings"],
} as const

export type AccessPage = keyof typeof PAGE_FEATURES
export type Feature = (typeof PAGE_FEATURES)[AccessPage][number]

/** The pages of one node. Only these take a `nodeId`. */
export const NODE_PAGES: ReadonlySet<AccessPage> = new Set<AccessPage>(["nodeDashboard"])

export const isAccessPage = (page: unknown): page is AccessPage =>
  typeof page === "string" && Object.hasOwn(PAGE_FEATURES, page)

/** One feature for a browser or an MCP client: the state, and the reason and the node (`host:port`) when they are known. */
export type FeatureAccess = { state: AccessState; reason?: string; node?: string }

/**
 * The nonce client name that the server gives a user client:
 * `valkey_admin_` and 24 lower-case hex characters (96 random bits).
 */
export const NONCE_PREFIX = "valkey_admin_"
export const NONCE_HEX_LENGTH = 24
const NONCE_BODY = `${NONCE_PREFIX}[0-9a-f]{${NONCE_HEX_LENGTH}}`

/** Matches a whole nonce. */
export const NONCE_PATTERN = new RegExp(`^${NONCE_BODY}$`)

/** Matches every nonce in a text, for masking. Use with `String.replace`. */
export const NONCE_IN_TEXT = new RegExp(NONCE_BODY, "g")

export const isNonce = (value: unknown): value is string => typeof value === "string" && NONCE_PATTERN.test(value)

/** The exit code of a collector whose account failed AUTH on the seed (`EX_CONFIG`). */
export const COLLECTOR_AUTH_FAILED_EXIT_CODE = 78

/** The collection streams of a collector, one name for each kind of data. */
export const EPIC_NAMES = [
  "memory", "cpu", "slowlog_len", "commandlog_slow", "commandlog_large_reply", "commandlog_large_request", "monitor",
  "bigkeys", "hotslots",
] as const

export type EpicName = (typeof EPIC_NAMES)[number]

/** The databases that a collector scans for big keys and hot keys, when its file names none. */
export const DEFAULT_COLLECTED_DATABASES: readonly number[] = [0]

/** The most databases that one collector scans. Each database other than 0 opens one more client. */
export const MAX_COLLECTED_DATABASES = 16

/** A valid `settings.databases` list: 1 to 16 different database numbers. */
export const isDatabaseList = (value: unknown): value is number[] =>
  Array.isArray(value)
  && value.length >= 1
  && value.length <= MAX_COLLECTED_DATABASES
  && value.every((db) => Number.isInteger(db) && db >= 0)
  && new Set(value).size === value.length
