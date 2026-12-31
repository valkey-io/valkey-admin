/**
 * The collected nodes of a collector, and the map from a record node to a
 * collector node. The access sessions and the data actions both use them.
 *
 * A cluster node maps by Valkey node id, so the address spelling of the
 * record does not matter. A standalone collector has one collected node.
 */
import { topologyOf } from "./cluster-records"
import type { CollectorHandle, CollectorNode } from "./collector-supervisor"
import type { OwnerState } from "./owner"

/** The nodes that the collector polls now. */
export const collectedNodes = (handle: CollectorHandle): CollectorNode[] =>
  (handle.topology?.nodes ?? []).filter((n) => n.collected)

/**
 * The collected node of a page node: by Valkey node id for a cluster
 * (`recordNodeId` is the key of the record topology), or the one node of a
 * standalone collector. Undefined when the collector does not collect it now.
 */
export const collectorNodeOf = (
  handle: CollectorHandle,
  owner: OwnerState,
  connectionId: string,
  recordNodeId: string | undefined,
): CollectorNode | undefined => {
  if (handle.topology?.mode === "standalone") return collectedNodes(handle)[0]
  const clusterId = owner.clients.get(connectionId)?.clusterId
  if (!clusterId || !recordNodeId) return undefined
  const valkeyNodeId = topologyOf(owner, clusterId)?.[recordNodeId]?.id
  return valkeyNodeId ? collectedNodes(handle).find((n) => n.valkeyNodeId === valkeyNodeId) : undefined
}
