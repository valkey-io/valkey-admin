import type { NodeError } from "./node-results"
import type { AggregateReplyId } from "./reply-id"

export interface BigKeysRequestPayload {
  connectionId: string
  clusterId?: string
  /** At most `maxTopN` of the reply. A larger value gets `maxTopN` keys. */
  topN?: number
}

export interface BigKey {
  key: string
  sizeBytes: number
  type: string
  ttl: number
  freq: number | null
  nodeId?: string
}

export interface BigKeysResponse {
  nodeId: string
  keys: BigKey[]
  scanned: number
  totalKeys: number
  /** The time of the oldest stored scan in the reply, or null before the first scan. */
  scannedAt: number | null
  /** The database of the scan: the database of the connection. */
  db?: number
  /** The keys that the collector stores for each node: the largest `topN` that a request gets. */
  maxTopN?: number
  /** The `poll_ms` of the big keys scan. */
  intervalMs?: number
}

export type BigKeysFulfilledPayload = AggregateReplyId & {
  parsedResponse: BigKeysResponse
  nodeErrors?: NodeError[]
}

export interface BigKeysErrorPayload {
  nodeId: string
  clusterId?: string
  error: string
}
