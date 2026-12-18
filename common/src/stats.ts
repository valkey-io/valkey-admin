export interface StatsRequestPayload {
  connectionId: string
  /** A primary of the cluster connection. With none, a cluster connection reads its seed node. */
  nodeId?: string
}

/** A cluster reply also names the cluster and the node; a standalone reply has only `connectionId`. */
type StatsReplyId = {
  connectionId: string
  clusterId?: string
  nodeId?: string
}

export interface StatsDataPayload extends StatsReplyId {
  info: Record<string, unknown>
  memory: Record<string, unknown>
}

export interface StatsErrorPayload extends StatsReplyId {
  error: string
  errorKind?: string
}
