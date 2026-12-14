import type { ConnectionState } from "@/state/valkey-features/connection/connectionSlice"

export type ConnectionEntry = { connectionId: string; connection: ConnectionState }

/**
 * Group saved connections by cluster id. The cluster id comes from a Valkey
 * reply, so the groups use an object with no prototype: an id such as
 * `__proto__` or `toString` is an own key and cannot reach `Object.prototype`.
 */
export const groupConnectionsByCluster = (entries: Array<[string, ConnectionState]>) =>
  entries.reduce<{ clusterGroups: Record<string, ConnectionEntry[]>; standaloneConnections: ConnectionEntry[] }>(
    (acc, [connectionId, connection]) => {
      const clusterId = connection.connectionDetails.clusterId
      if (!clusterId) {
        acc.standaloneConnections.push({ connectionId, connection })
        return acc
      }
      if (!Object.hasOwn(acc.clusterGroups, clusterId)) acc.clusterGroups[clusterId] = []
      acc.clusterGroups[clusterId].push({ connectionId, connection })
      return acc
    },
    { clusterGroups: Object.create(null), standaloneConnections: [] },
  )
