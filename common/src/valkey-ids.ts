/**
 * Checks for strings that come from a Valkey server.
 *
 * A Valkey reply is not trusted input. Run these checks before a value
 * becomes a map key, an object key, part of a path or part of a log line.
 */

const HEX40 = /^[0-9a-f]{40}$/

/** A cluster node id, as in `CLUSTER SLOTS` and `CLUSTER SHARDS`: 40 lower-case hex characters. */
export const isValkeyNodeId = (value: unknown): value is string =>
  typeof value === "string" && HEX40.test(value)
