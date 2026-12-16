/**
 * Checks for strings that come from a Valkey server.
 *
 * A Valkey reply is not trusted input. Run these checks before a value
 * becomes a map key, an object key, part of a path or part of a log line.
 */

const HEX40 = /^[0-9a-f]{40}$/
const utf8 = new TextEncoder()

/** The longest Valkey user name that Valkey Admin accepts, in UTF-8 bytes. */
export const MAX_VALKEY_USER_NAME_BYTES = 512

/** A cluster node id, as in `CLUSTER SLOTS` and `CLUSTER SHARDS`: 40 lower-case hex characters. */
export const isValkeyNodeId = (value: unknown): value is string =>
  typeof value === "string" && HEX40.test(value)

/** The `run_id` field of `INFO server`: 40 lower-case hex characters. */
export const isRunId = (value: unknown): value is string =>
  typeof value === "string" && HEX40.test(value)

/**
 * A Valkey user name, as in the `user=` field of `CLIENT LIST`. Not empty,
 * at most 512 bytes, and no whitespace or control character (C0, DEL or C1). `CLIENT LIST`
 * separates its fields with spaces, so a name with a space cannot be read
 * back from it.
 */
export const isValkeyUserName = (value: unknown): value is string =>
  typeof value === "string"
  && value.length > 0
  && utf8.encode(value).length <= MAX_VALKEY_USER_NAME_BYTES
  // eslint-disable-next-line no-control-regex
  && !/[\s\u0000-\u001f\u007f-\u009f]/.test(value)
