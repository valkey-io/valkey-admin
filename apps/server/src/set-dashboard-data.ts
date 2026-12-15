import * as R from "ramda"
import { GlideClusterClient, ConnectionError, ClosingError, TimeoutError } from "@valkey/valkey-glide"
import WebSocket from "ws"
import { VALKEY, METRICS_SERVER_NOT_READY, type ClusterDataPayload } from "valkey-common"
import { type ParsedClusterInfo, parseClusterInfo } from "./utils"
import { computeClusterUtilization, type NodeUtilization } from "./node-utilization"
import { collectorFetch, type CollectorTarget, type NodeTarget } from "./actions/utils"
import { discoverCluster } from "./connection"
import { clusterRecordOf, setTopology } from "./cluster-records"
import { type ConnectionDetails } from "./actions/connection"
import {
  isWebMode,
  reconcileClusterMetricsServers,
  type ClusterNodeMap
} from "./metrics-orchestrator"
import type { OwnerState } from "./owner"

type DashboardInfo = {
  info: Record<string, string>
  memory: Record<string, string>
}

/** `{ connectionId }` for a standalone node, `{ connectionId, clusterId, nodeId }` for a node of a cluster. */
type DashboardReplyId = NodeTarget["replyId"]

const sendSetDataFulfilled = (
  ws: WebSocket,
  replyId: DashboardReplyId,
  { info, memory }: DashboardInfo,
) => {
  ws.send(
    JSON.stringify({
      type: VALKEY.STATS.setData,
      payload: {
        ...replyId,
        info,
        memory,
      },
    }),
  )
}

export const sendSetDataError = (
  ws: WebSocket,
  replyId: DashboardReplyId,
  error: unknown,
  errorKind?: string, // distinguish "not ready yet" from "real error" for better UI handling
) => {
  // The metrics server registers a moment after connect, so an early stats request
  // expectedly finds no URI. The frontend retries up to METRICS_MAX_RETRIES and surfaces
  // the error itself, so logging a stack trace here is just noise. Real failures still log.
  if (errorKind !== METRICS_SERVER_NOT_READY) console.error(error)
  ws.send(
    JSON.stringify({
      type: VALKEY.STATS.setError,
      payload: {
        ...replyId,
        error: error instanceof Error ? error.message : String(error),
        errorKind,
      },
    }),
  )
}

export async function setDashboardData(
  replyId: DashboardReplyId,
  target: CollectorTarget,
  ws: WebSocket,
) {
  if (!target.uri) {
    sendSetDataError(ws, replyId, new Error("Metrics server URI not found"), METRICS_SERVER_NOT_READY)
    return
  }

  try {
    const response = await collectorFetch(target, "GET", "/info")
    if (!response.ok) {
      throw new Error(`Metrics server responded with ${response.status}`)
    }
    const parsedResponse = (await response.json()) as DashboardInfo

    sendSetDataFulfilled(ws, replyId, parsedResponse)
  } catch (error) {
    sendSetDataError(ws, replyId, error)
  }
}

// Never let utilization math break the dashboard payload.
const safeComputeClusterUtilization = (
  clusterInfo: ParsedClusterInfo,
  scope: string,
): Record<string, NodeUtilization> => {
  try {
    return computeClusterUtilization(clusterInfo, Date.now(), scope)
  } catch (error) {
    console.error("Unable to compute cluster utilization:", error)
    return {}
  }
}

// discoverCluster only reads the auth and TLS fields, copying them onto every rediscovered node;
// host, port, endpointType and db are placeholders required by ConnectionDetails.
const toDiscoveryDetails = (node: ClusterNodeMap[string]): ConnectionDetails => ({
  host: node.host,
  port: String(node.port),
  username: node.username,
  tls: node.tls,
  verifyTlsCertificate: node.verifyTlsCertificate,
  authType: node.authType,
  awsRegion: node.awsRegion,
  awsReplicationGroupId: node.awsReplicationGroupId,
  endpointType: "cluster-endpoint",
  db: 0,
})

type ClusterNodesRefresh = {
  clusterNodes: ClusterNodeMap | undefined
  topologyError?: string
}

const refreshClusterNodes = async (
  clusterId: string,
  client: GlideClusterClient,
  state: OwnerState,
): Promise<ClusterNodesRefresh> => {
  const { clusterNodesRegistry } = state
  const current = clusterNodesRegistry.get(clusterId)
  const template = current && Object.values(current)[0]
  if (!template) return { clusterNodes: undefined, topologyError: "No stored topology for this cluster" }

  try {
    const { discoveredClusterNodes } = await discoverCluster(client, {
      connectionDetails: toDiscoveryDetails(template),
    })
    if (!R.equals<ClusterNodeMap | undefined>(discoveredClusterNodes, current)) {
      // The record holds the topology for every member owner. Without one
      // (the env owner's preconfigured cluster), the owner's view is the store.
      const record = clusterRecordOf(state.identity, clusterId)
      if (record) setTopology(record, discoveredClusterNodes)
      else clusterNodesRegistry.set(clusterId, discoveredClusterNodes)
      if (isWebMode) {
        reconcileClusterMetricsServers(state).catch((err) =>
          console.error(`Metrics server reconcile failed for cluster ${clusterId}:`, err),
        )
      }
    }
    return { clusterNodes: discoveredClusterNodes }
  } catch (err) {
    console.error(`Cluster topology refresh failed for cluster ${clusterId} (discoverCluster):`, err)
    return {
      clusterNodes: current,
      topologyError: "Unable to refresh cluster topology. Showing the last known nodes.",
    }
  }
}

export async function setClusterDashboardData(
  clusterId: string,
  client: GlideClusterClient,
  ws: WebSocket,
  connectionId: string,
  state: OwnerState,
) {
  try {
    const [rawInfo, { clusterNodes, topologyError }] = await Promise.all([
      // GLIDE-2.7: use infoWithPartialResults, so one slow node does not fail the cluster dashboard.
      client.info(),
      refreshClusterNodes(clusterId, client, state),
    ])
    const clusterInfo = parseClusterInfo(rawInfo)
    const payload: ClusterDataPayload = {
      clusterId,
      info: clusterInfo,
      utilization: safeComputeClusterUtilization(clusterInfo, state.ownerKey),
      clusterNodes,
      topologyError,
    }

    ws.send(JSON.stringify({ type: VALKEY.CLUSTER.setClusterData, payload }))
  } catch (err) {
    if (
      err instanceof ConnectionError || err instanceof TimeoutError || err instanceof ClosingError
    ) {
      console.error(`Valkey connection error for ${connectionId}:`, err)
      ws.send(
        JSON.stringify({
          type: VALKEY.CONNECTION.connectRejected,
          payload: {
            connectionId,
            errorMessage: `Failed to fetch dashboard data: ${err.message}`,
            shouldRetry: true,
          },
        }),
      )
    } else {
      console.error(`Failed to fetch cluster data for ${connectionId}:`, err)
      const payload: ClusterDataPayload = {
        clusterId,
        info: {},
        utilization: {},
        topologyError: `Failed to fetch cluster data: ${err instanceof Error ? err.message : String(err)}`,
      }
      ws.send(JSON.stringify({ type: VALKEY.CLUSTER.setClusterData, payload }))
    }

  }

}
