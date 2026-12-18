import type { NodeError } from "./node-results"
import type { AggregateReplyId } from "./reply-id"

export const isLfuPolicy = (policy?: string): boolean => policy?.includes("lfu") ?? false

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
  ttl: number,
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
