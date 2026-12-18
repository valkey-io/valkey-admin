// TODO: merge with common/src/constants.ts
import { EPIC_NAMES } from "valkey-common"

export const MONITOR = "monitor"
export const MEMORY = "memory"
export const CPU = "cpu"
export const SLOWLOG_LEN = "slowlog_len"
export const COMMANDLOG_SLOW = "commandlog_slow"
export const COMMANDLOG_LARGE_REPLY = "commandlog_large_reply"
export const COMMANDLOG_LARGE_REQUEST = "commandlog_large_request"
export const BIGKEYS = "bigkeys"
export const HOTSLOTS = "hotslots"

/** The epics that scan keys. They store one row for each node and database. */
export const KEY_SCAN_EPICS = [BIGKEYS, HOTSLOTS]

/** The number of keys that a key scan epic stores, when its settings name none. */
export const DEFAULT_TOP_N = 50

/** The memory metric of the key count of database N is this prefix and N. */
export const KEYS_COUNT_PREFIX = "keys_count_db"

export const EPIC_NAME_PATTERN = /^[a-z0-9_]+$/

/**
 * The collection streams ("epics"), one identifier per data kind. The list
 * is `EPIC_NAMES` from `valkey-common`, which the server's collector file
 * schema uses too.
 */
export const EPIC_KINDS = EPIC_NAMES

export const ALLKEYS_LFU = "allkeys-lfu"
export const VOLATILE_LFU = "volatile-lfu"

export const MODE = {
  CONTINUOUS: "continuous",
}

export const ACTION = {
  START: "start",
  STOP: "stop",
  STATUS: "status",
}

export const COMMANDLOG_TYPE = {
  SLOW: "slow",
  LARGE_REQUEST: "large-request",
  LARGE_REPLY: "large-reply",
}
