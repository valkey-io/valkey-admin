import { EPIC_FIELD_BOUNDS } from "./constants"
import type { NodeError } from "./node-results"
import type { AggregateReplyId } from "./reply-id"

export const isLfuPolicy = (policy?: string): boolean => policy?.includes("lfu") ?? false

/** The `count` of a hot keys request when the request and `HOT_KEYS_COUNT` name none. */
export const DEFAULT_HOT_KEYS_COUNT = 50

/** The largest `count` of a hot keys request: the largest `topN` that a collector stores. */
export const MAX_HOT_KEYS_COUNT: number = EPIC_FIELD_BOUNDS.topN.max

/**
 * The number of hot keys to read: an integer from 1 to `MAX_HOT_KEYS_COUNT`.
 * A value that is missing or not a positive number gives `fallback`. The
 * server and the collector both use it, so a request that does not come from
 * the UI cannot make the collector read more keys.
 */
export const hotKeysCount = (value: unknown, fallback: number = DEFAULT_HOT_KEYS_COUNT): number => {
  const pick = (raw: unknown) => {
    const n = Math.floor(Number(raw))
    return Number.isFinite(n) && n >= 1 ? n : undefined
  }
  return Math.min(pick(value) ?? pick(fallback) ?? DEFAULT_HOT_KEYS_COUNT, MAX_HOT_KEYS_COUNT)
}

export interface HotKeysRequestPayload {
  connectionId: string
  clusterId?: string
  count?: number
}

/**
 * Where hot keys come from. The server picks it from the collector: hot
 * slots when a collected node has them, else MONITOR.
 */
export type HotKeysSource = "hotSlots" | "monitor"

export type HotKeyEntry = [
  key: string,
  accessFrequency: number,
  sizeBytes: number | null,
  /** `null` when the collector does not read the TTL (`sizeUnavailable`). */
  ttl: number | null,
  nodeId?: string,
  slotId?: number,
]

export interface HotKeysResponse {
  hotKeys: HotKeyEntry[]
  nodeId?: string
  lastCollectedAt?: number | null
  monitorRunning?: boolean
  checkAt?: number | null
  source?: HotKeysSource
  /** Hot slots only: the keys that the collector stores for each node, the largest `count` that a request gets. */
  maxTopN?: number
  /** Hot slots only: the `poll_ms` of the hot slots scan. */
  intervalMs?: number
  /**
   * MONITOR only: why the keys have no size and no TTL. The collector does
   * not scan the database of the connection (`settings.databases`), so it has
   * no client of that database.
   */
  sizeUnavailable?: string
}

export type HotKeysFulfilledPayload = AggregateReplyId & {
  parsedResponse: HotKeysResponse
  nodeErrors?: NodeError[]
}

export interface HotKeysErrorPayload {
  nodeId: string
  clusterId?: string
  error: string
  /** The source that the server picked, so the page shows the matching access notice. */
  source?: HotKeysSource
}
