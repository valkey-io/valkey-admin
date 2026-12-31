/**
 * The state key of the dashboard data of one node (info, CPU and memory).
 *
 * A node of a cluster is keyed by `clusterId|nodeId`, so two cluster
 * connections that bind to one cluster show the same node data. A standalone
 * connection keeps its `connectionId`.
 */
export const nodeDataKey = ({ connectionId, clusterId, nodeId }: { connectionId: string; clusterId?: string; nodeId?: string }) =>
  clusterId && nodeId ? `${clusterId}|${nodeId}` : connectionId
