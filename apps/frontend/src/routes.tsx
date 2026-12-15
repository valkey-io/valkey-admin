import { Navigate, Route, Routes, useParams } from "react-router"
import { useSelector } from "react-redux"
import { toNodeId } from "@common/src/connection-id.ts"
import App from "./App.tsx"
import { Dashboard } from "./components/dashboard/Dashboard.tsx"
import RequireConnection from "./components/RequireConnection.tsx"
import Settings from "./components/settings/Settings.tsx"
import LearnMore from "./components/learn-more/LearnMore.tsx"
import NotFound from "./components/not-found/NotFound.tsx"
import { KeyBrowser } from "./components/key-browser/KeyBrowser.tsx"
import { Cluster } from "./components/cluster-topology/Cluster.tsx"
import { WebSocketReconnect } from "./components/WebSocketReconnect.tsx"
import { ValkeyReconnect } from "./components/ValkeyReconnect.tsx"
import { SendCommand } from "@/components/send-command/SendCommand.tsx"
import { ActivityView } from "@/components/activity-view/ActivityView.tsx"
import { Connection } from "@/components/connection/Connection.tsx"
import { selectCluster } from "@/state/valkey-features/cluster/clusterSelectors"

/**
 * The node dashboard of the seed, or of the first primary when the seed is
 * not a primary under that name. The server uses the same rule for a
 * dashboard request with no node.
 */
// eslint-disable-next-line react-refresh/only-export-components
export const clusterDashboardPath = (clusterId: string, connectionId: string, clusterNodes: Record<string, unknown> = {}) => {
  const seed = toNodeId(connectionId)
  const nodeId = Object.hasOwn(clusterNodes, seed) ? seed : Object.keys(clusterNodes)[0]
  return nodeId === undefined ? undefined : `/${clusterId}/${connectionId}/nodes/${nodeId}/dashboard`
}

/** `/:clusterId/:id/dashboard` opens the node dashboard. Until the topology arrives, it shows the page with no node. */
const ClusterDashboardRedirect = () => {
  const { clusterId, id } = useParams<{ clusterId: string; id: string }>()
  const cluster = useSelector(selectCluster(clusterId!))
  const path = clusterDashboardPath(clusterId!, id!, cluster?.clusterNodes)
  return path ? <Navigate replace to={path} /> : <Dashboard />
}

export const AppRoutes = () => (
  <Routes>
    <Route element={<App />}>
      <Route element={<Navigate replace to="/connect" />} path="/" />
      <Route element={<Connection />} path="/connect" />
      <Route element={<WebSocketReconnect />} path="/reconnect" />
      <Route element={<Settings />} path="/settings" />
      <Route element={<LearnMore />} path="/learnmore" />
      <Route element={<ValkeyReconnect />} path="/:id/valkey-reconnect" />

      {/* Routes with clusterId. `:id` is the connectionId of the cluster connection. */}
      <Route element={<RequireConnection />}>
        <Route element={<Connection />} path="/:clusterId/:id/connect" />
        <Route element={<ClusterDashboardRedirect />} path="/:clusterId/:id/dashboard" />
        <Route element={<Dashboard />} path="/:clusterId/:id/nodes/:nodeId/dashboard" />
        <Route element={<SendCommand />} path="/:clusterId/:id/sendcommand" />
        <Route element={<SendCommand />} path="/:clusterId/:id/nodes/:nodeId/sendcommand" />
        <Route element={<KeyBrowser />} path="/:clusterId/:id/browse" />
        <Route element={<Cluster />} path="/:clusterId/:id/cluster-topology" />
        <Route element={<ActivityView />} path="/:clusterId/:id/activity" />
        <Route element={<Settings />} path="/:clusterId/:id/settings" />
        <Route element={<LearnMore />} path="/:clusterId/:id/learnmore" />
      </Route>

      {/* Routes without clusterId */}
      <Route element={<RequireConnection />}>
        <Route element={<Connection />} path="/:id/connect" />
        <Route element={<Dashboard />} path="/:id/dashboard" />
        <Route element={<SendCommand />} path="/:id/sendcommand" />
        <Route element={<KeyBrowser />} path="/:id/browse" />
        <Route element={<ActivityView />} path="/:id/activity" />
        <Route element={<Settings />} path="/:id/settings" />
        <Route element={<LearnMore />} path="/:id/learnmore" />
      </Route>

      <Route element={<NotFound />} path="*" />
    </Route>
  </Routes>
)
