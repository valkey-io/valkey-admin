import { METRICS_SERVER_NOT_READY } from "valkey-common"
import { type Deps, withDeps, nodeTargetOf } from "./utils"
import { sendSetDataError, setDashboardData } from "../set-dashboard-data"
import { collectorNodeIdOf, denialText, featureGate, targetOf } from "../user-collectors"

/**
 * The dashboard data of one node, from the collector that bound the
 * connection. A cluster connection names the node with `nodeId`. With no
 * `nodeId`, it reads the seed node, which the MCP server info tool uses.
 */
export const setData = withDeps<Deps, void>(
  async ({ ws, connectionId, action, ownerState }) => {
    const { nodeId, replyId } = nodeTargetOf(connectionId, action.payload.nodeId, ownerState)
    const recordNodeId = "nodeId" in replyId ? nodeId : undefined
    const gate = await featureGate(ws, ownerState, connectionId, "nodeDashboard", recordNodeId)
    if ("denied" in gate) {
      const errorKind = gate.denied.state === "not-ready" ? METRICS_SERVER_NOT_READY : "collector-access"
      sendSetDataError(ws, replyId, new Error(denialText(gate.denied)), errorKind, gate.denied.state)
      return
    }
    const collectorNodeId = collectorNodeIdOf(gate.handle, ownerState!, connectionId, recordNodeId)
    if (!collectorNodeId) {
      sendSetDataError(ws, replyId, new Error("The node is not collected now"), "collector-access", "not-verified")
      return
    }
    await setDashboardData(replyId, targetOf(gate.handle), collectorNodeId, ws)
  },
)
