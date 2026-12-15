import { type Deps, withDeps, collectorFeaturesDisabled, collectorTargetFor, nodeTargetOf, KUBERNETES_METRICS_UNAVAILABLE } from "./utils"
import { sendSetDataError, setDashboardData } from "../set-dashboard-data"

/**
 * The dashboard data of one node. A cluster connection names the node with
 * `nodeId`. With no `nodeId`, it reads the seed node, which the MCP server
 * info tool uses.
 */
export const setData = withDeps<Deps, void>(
  async ({ ws, metricsServerMap, connectionId, action, ownerState }) => {
    const { nodeId, replyId } = nodeTargetOf(connectionId, action.payload.nodeId, ownerState)
    if (collectorFeaturesDisabled()) {
      sendSetDataError(ws, replyId, new Error(KUBERNETES_METRICS_UNAVAILABLE))
      return
    }
    await setDashboardData(replyId, collectorTargetFor(nodeId, metricsServerMap, ownerState), ws)
  },
)
