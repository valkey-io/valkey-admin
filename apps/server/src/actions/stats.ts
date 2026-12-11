import { toNodeId } from "valkey-common"
import { type Deps, withDeps, collectorFeaturesDisabled, collectorTargetFor, KUBERNETES_METRICS_UNAVAILABLE } from "./utils"
import { sendSetDataError, setDashboardData } from "../set-dashboard-data"

export const setData = withDeps<Deps, void>(
  async ({ ws, metricsServerMap, connectionId, ownerState }) => {
    if (collectorFeaturesDisabled()) {
      sendSetDataError(ws, connectionId, new Error(KUBERNETES_METRICS_UNAVAILABLE))
      return
    }
    await setDashboardData(connectionId, collectorTargetFor(toNodeId(connectionId), metricsServerMap, ownerState), ws)
  },
)
