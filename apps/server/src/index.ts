import { WebSocket, WebSocketServer } from "ws"
import express from "express"
import helmet from "helmet"
import path from "path"
import http from "http"
import {
  VALKEY,
  EndpointError,
  IamTransportError,
  ORCHESTRATOR_RATE_LIMIT_MAX_ENV,
  resolveOrchestratorRateLimitMax
} from "valkey-common"
import { fileURLToPath } from "url"
import rateLimit from "express-rate-limit"
import { connectPending, resetConnection, closeConnection } from "./actions/connection"
import { topologyDiscoveryEndpointPending } from "./actions/topology"
import { sendRequested } from "./actions/command"
import { setData } from "./actions/stats"
import { setClusterData } from "./actions/cluster"
import {
  addKeyRequested,
  deleteKeyRequested,
  getKeysRequested,
  getKeyTypeRequested,
  getKeyElementsRequested,
  getKeyMetadataRequested,
  updateKeyRequested
} from "./actions/keys"
import { hotKeysRequested } from "./actions/hotkeys"
import { bigKeysRequested } from "./actions/bigkeys"
import { commandLogsRequested } from "./actions/commandLogs"
import { updateConfig, enableClusterSlotStats, abortConfigSessionsForSocket } from "./actions/config"
import { cpuUsageRequested } from "./actions/cpuUsage"
import { memoryUsageRequested } from "./actions/memoryUsage"
import { monitorRequested } from "./actions/monitorAction"
import { unsubscribeAll } from "./node-watchers"
import { replyToRejectedAction } from "./action-rejected"
import { Handler, ReduxAction, safeSend, unknownHandler, type WsActionMessage } from "./actions/utils"
import {
  createMetricsOrchestratorRouter,
  startPreconfiguredMetricsServers,
  initialConnectionDetails,
  cleanupOrchestratorResources,
  isKubernetes,
  preConfiguredConnection,
  getInitialClient,
  updateClusterNodeRegistry,
  resolveClusterRefreshTarget,
  setPreconfiguredClusterId,
  type ClusterNodeMap
} from "./metrics-orchestrator"
import { ALLOW_ANY_HOST_ENV, isAllowAnyHost, isAllowedWebSocketOrigin } from "./websocket-origin"
import { MCP_PATHS, proxyMcpRequest, startMcpServer, stopMcpServer } from "./mcp-process"
import { CollectorFileError, startConfiguredCollectors, stopConfiguredCollectors } from "./collectors"
import { allOwnerStates, findOwnerState, getEnvOwnerState } from "./owner"
import { allClusterRecords, clusterRecordOf, setTopology } from "./cluster-records"
import { discoverCluster } from "./connection"
import {
  connectedNodesFor,
  createSocketBinding,
  resolveAction,
  scheduleRelease,
  type SocketBinding
} from "./socket-binding"
import type { Request, Response } from "express"

interface AliveWebSocket extends WebSocket {
  isAlive: boolean
  binding: SocketBinding
}

interface MetricsServerMessage {
  type: string
  payload: {
    metricsHost: string
    metricsPort: number
    serverConnectionId: string
    pid: number | undefined
  }
}

const limiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 100,             // limit each IP to 100 requests per window
  standardHeaders: true,
  legacyHeaders: false,
})

/**
 * Dedicated limit for the collector control plane.
 *
 * `/orchestrator/*` gets its own bucket rather than sharing the UI limiter 
 * because the UI limit is per browser, while this one is effectively per server.
 *
 * Spawned collectors all call back to `SERVER_HOST` from the same host, so
 * express-rate-limit's per-address keying puts every collector (one per node
 * per connected Valkey identity) into a single loopback bucket. At a 10s ping interval that is 6 requests per
 * minute per node, so the UI's 100/min ceiling would begin throttling
 * legitimate collectors at around 16 nodes. Sizing this separately keeps the
 * two tunable independently.
 */
const orchestratorLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: resolveOrchestratorRateLimitMax(process.env[ORCHESTRATOR_RATE_LIMIT_MAX_ENV]),
  standardHeaders: true,
  legacyHeaders: false,
})
const app = express()
const port = Number(process.env.PORT) || 8080
const server = http.createServer(app)
// --- Serve frontend static files ---

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const frontendDist = path.join(__dirname, "../../frontend/dist")

app.use((req, res, next) => {
  if (req.path.startsWith("/orchestrator")) return orchestratorLimiter(req, res, next)
  return limiter(req, res, next)
})

app.all(MCP_PATHS, proxyMcpRequest)

// Content Security Policy via helmet
app.use(helmet({
  contentSecurityPolicy: {
    useDefaults: false,
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      connectSrc: ["'self'"],
      imgSrc: ["'self'", "data:"],
      fontSrc: ["'self'"],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
    },
  },
}))

app.use(express.static(frontendDist))
app.use(express.json())
const metricsRouter = createMetricsOrchestratorRouter()
app.use("/orchestrator", metricsRouter)

// Fallback to index.html for SPA routing
app.get("*", (_req: Request, res: Response) => {
  res.sendFile(path.join(frontendDist, "index.html"))
})

const wss = new WebSocketServer({ noServer: true })

const delay = (ms: number) => new Promise((res) => setTimeout(res, ms))

// Upper bound on a single cluster's topology re-discovery. Without it, one hung
// CLUSTER SLOTS would leave the awaited refresh unsettled and stall the broadcast
// for every cluster, not just the unresponsive one.
const TOPOLOGY_REDISCOVERY_TIMEOUT_MS = 10_000

/** Race a refresh against the rediscovery timeout, so one hung cluster cannot stall the others. */
const withRediscoveryTimeout = async (clusterId: string, work: Promise<unknown>) => {
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    work,
    new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        console.warn(`Topology re-discovery for cluster ${clusterId} timed out; broadcasting last known nodes.`)
        resolve()
      }, TOPOLOGY_REDISCOVERY_TIMEOUT_MS)
    }),
  ]).finally(() => clearTimeout(timer))
}

/** Send `updateClusterInfo` to every socket that has one of these connections of these owners bound. */
const broadcastClusterInfo = (clusterId: string, clusterNodes: ClusterNodeMap, members: Array<{ ownerKey: string; connectionId: string }>) => {
  const message = JSON.stringify({ type: VALKEY.CLUSTER.updateClusterInfo, payload: { clusterId, clusterNodes } })
  for (const ws of wss.clients) {
    const { binding } = ws as AliveWebSocket
    if (!members.some(({ ownerKey, connectionId }) => binding?.connections.get(connectionId) === ownerKey)) continue
    safeSend(ws, message)
  }
}

async function refreshAllClusterRegistries() {
  // Each cluster record is refreshed once, with the client of one member, and
  // its topology goes to every socket with a member bound.
  await Promise.all(allClusterRecords().map(async (record) => {
    const member = [...record.members.values()].find((m) => m.owner.clients.get(m.connectionId)?.clusterId === record.clusterId)
    const client = member?.owner.clients.get(member.connectionId)?.client
    if (!client) return
    const nodeInfo = Object.values(record.topology)[0]
    if (nodeInfo) {
      await withRediscoveryTimeout(record.clusterId, (async () => {
        try {
          const { discoveredClusterNodes } = await discoverCluster(client, { connectionDetails: nodeInfo })
          setTopology(record, discoveredClusterNodes)
        } catch (err) {
          console.warn(`Unable to refresh the topology of cluster ${record.clusterId}:`, (err as Error).message)
        }
      })())
    }
    broadcastClusterInfo(record.clusterId, record.topology,
      [...record.members.values()].map((m) => ({ ownerKey: m.owner.ownerKey, connectionId: m.connectionId })))
  }))

  // The env owner's preconfigured cluster (K8s / headless Web) has no record
  // and no user client. It is refreshed with the initial client.
  const env = getEnvOwnerState()
  await Promise.all([...env.clusterNodesRegistry.entries()].map(async ([clusterId, clusterNodes]) => {
    if (clusterRecordOf(env.identity, clusterId)) return
    const target = await resolveClusterRefreshTarget(clusterId, clusterNodes, undefined, env.clusterNodesRegistry)
    if (!target) return
    await withRediscoveryTimeout(clusterId, updateClusterNodeRegistry(target.client, target.nodeInfo, clusterId, env.clusterNodesRegistry))
  }))
}

async function refreshAllClusterRegistriesLoop() {
  while (true) {
    try {
      await refreshAllClusterRegistries()
    } catch (err) {
      console.warn("Unable to refresh cluster topologies. ", err)
    } finally {
      const configured = Number(process.env.TOPOLOGY_REFRESH_INTERVAL)
      await delay(Number.isFinite(configured) && configured > 0 ? configured : 30000)
    }
  }
}

async function updateRegistryforK8() {
  const client = await getInitialClient()
  const clusterId = await updateClusterNodeRegistry(client, initialConnectionDetails)
  setPreconfiguredClusterId(clusterId)
}

// Default to loopback so an unauthenticated Web server isn't reachable off-host;
// containers (Docker/K8s) set SERVER_BIND_HOST=0.0.0.0 explicitly.
const bindHost =
  process.env.SERVER_BIND_HOST ?? (isKubernetes ? "0.0.0.0" : "127.0.0.1")
server.listen(port, bindHost, () => {
  console.log(`Server running at http://${bindHost}:${port}`)
  if (isAllowAnyHost()) {
    console.warn(
      `WARNING: ${ALLOW_ANY_HOST_ENV} is set. The server accepts WebSocket upgrades from any Host header, `
        + "which leaves it open to DNS rebinding. Use VALKEY_ADMIN_ALLOWED_WS_ORIGINS instead where possible.",
    )
  }
  if (process.send) { // Check if process.send is available (i.e., if forked)
    process.send({ type: "websocket-ready" }) // Send a ready message to the parent process
  }
  try {
    startConfiguredCollectors(port)
  } catch (err) {
    if (err instanceof CollectorFileError) {
      console.error(err.message)
      process.exit(1)
    }
    throw err
  }
  refreshAllClusterRegistriesLoop()
  startMcpServer(bindHost, port)

  if (preConfiguredConnection) {
    startPreconfiguredMetricsServers().catch(exitOnMisconfiguration("preconfigured connection"))
  }
  if (isKubernetes) {
    updateRegistryforK8().catch(exitOnMisconfiguration("Kubernetes cluster registry"))
  }
})

/**
 * A startup task that fails because the `VALKEY_*` configuration is unsafe
 * (an IAM credential over an unverified channel) cannot be fixed by waiting,
 * so the server exits with the message. Any other failure, for example Valkey
 * not reachable yet, is logged and the server stays up, as before.
 */
export const isFatalStartupError = (err: unknown): boolean =>
  err instanceof IamTransportError || err instanceof EndpointError

function exitOnMisconfiguration(task: string) {
  return (err: unknown) => {
    if (isFatalStartupError(err)) {
      console.error(`Cannot start the ${task}: ${(err as Error).message}`)
      process.exit(1)
    }
    console.error(`Error starting the ${task}:`, err)
  }
}

const interval = setInterval(() => {
  wss.clients.forEach((ws) => {
    const aliveSocket = ws as AliveWebSocket
    if (aliveSocket.isAlive === false) return ws.terminate()
    aliveSocket.isAlive = false
    ws.ping()
  })
}, 30000)

server.on("upgrade", (req, socket, head) => {
  if (!isAllowedWebSocketOrigin(req)) {
    socket.write("HTTP/1.1 403 Forbidden\r\n\r\n")
    socket.destroy()
    return
  }

  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit("connection", ws, req)
  })
})

wss.on("connection", (ws: AliveWebSocket) => {
  console.log("Client connected.")
  ws.isAlive = true
  ws.on("pong", () => {ws.isAlive = true})
  // The Valkey connections this socket opened, each with the owner identity it
  // authenticated as. It also holds the per-owner cluster bookkeeping.
  ws.binding = createSocketBinding()

  const handlers: Record<string, Handler> = {
    [VALKEY.CONNECTION.connectPending]: connectPending,
    [VALKEY.CONNECTION.resetConnection]: resetConnection,
    [VALKEY.CONNECTION.closeConnection]: closeConnection,
    [VALKEY.TOPOLOGY.discoveryEndpointPending]: topologyDiscoveryEndpointPending,
    [VALKEY.CONFIG.updateConfig]: updateConfig,
    [VALKEY.CLUSTER.setClusterData]: setClusterData,
    [VALKEY.COMMAND.sendRequested]: sendRequested,
    [VALKEY.STATS.setData]: setData,
    [VALKEY.KEYS.getKeysRequested]: getKeysRequested,
    [VALKEY.KEYS.getKeyTypeRequested]: getKeyTypeRequested,
    [VALKEY.KEYS.getKeyElementsRequested]: getKeyElementsRequested,
    [VALKEY.KEYS.getKeyMetadataRequested]: getKeyMetadataRequested,
    [VALKEY.KEYS.deleteKeyRequested]: deleteKeyRequested,
    [VALKEY.KEYS.addKeyRequested]: addKeyRequested,
    [VALKEY.KEYS.updateKeyRequested]: updateKeyRequested,
    [VALKEY.HOTKEYS.hotKeysRequested]: hotKeysRequested,
    [VALKEY.BIGKEYS.bigKeysRequested]: bigKeysRequested,
    [VALKEY.COMMANDLOGS.commandLogsRequested]: commandLogsRequested,
    [VALKEY.CONFIG.enableClusterSlotStats]: enableClusterSlotStats,
    [VALKEY.CPU.cpuUsageRequested]: cpuUsageRequested,
    [VALKEY.MEMORY.memoryUsageRequested]: memoryUsageRequested,
    [VALKEY.MONITOR.monitorRequested]: monitorRequested,
  }

  process.on("message", (message: MetricsServerMessage) => {
    if (message?.type === "system-suspended") {
      ws.send(
        JSON.stringify({
          type: "websocket/pauseRetries",
          payload: { pauseRetries: true },
        }),
      )
    }
    if (message?.type === "system-resumed") {
      ws.send(
        JSON.stringify({
          type: "websocket/resumeRetries",
          payload: { pauseRetries: false },
        }),
      )
    }
  })

  ws.on("message", async (message) => {
    ws.isAlive = true // Reset heartbeat on any incoming message
    let action: WsActionMessage | undefined
    let connectionId: string | undefined

    try {
      action = JSON.parse(message.toString())
      connectionId = action?.payload?.connectionId
    } catch (e) {
      console.error("Failed to parse the message", message.toString(), e)
      return
    }

    // validate action or type before processing
    if (!action || !action.type) {
      console.error("Invalid action received", action)
      return
    }

    try {
      const handler = handlers[action.type] ?? unknownHandler

      // A socket may act only on connections it opened with credentials that
      // Valkey accepted. Connects resolve to the owner named by their details.
      const resolved = resolveAction(ws.binding, action)
      if (!resolved.ok) {
        console.warn(`Rejected ${action.type}: ${resolved.reason}`)
        replyToRejectedAction(ws, action, resolved.reason)
        return
      }
      const { ownerKey, state } = resolved

      // `state` is undefined for a connect or a discovery: the owner is known
      // only after the AUTH probe, and `connectPending` picks it. Those
      // handlers do not read the maps below.
      await handler(
        { ws,
          clients: state?.clients ?? new Map(),
          connectionId: connectionId!,
          metricsServerMap: state?.metricsServerMap ?? new Map(),
          connectedNodesByCluster: ownerKey === undefined ? new Map() : connectedNodesFor(ws.binding, ownerKey),
          clusterNodesRegistry: state?.clusterNodesRegistry ?? new Map(),
          ownerKey,
          ownerState: state,
          binding: ws.binding })(action as ReduxAction)
    } catch (error) {
      console.error(`Error handling action ${action.type}:`, error)
    }
  })
  ws.on("error", (err) => {
    console.error("WebSocket error:", err)
  })
  ws.on("close", (code, reason) => {
    abortConfigSessionsForSocket(ws)
    unsubscribeAll(ws)
    console.log("Client disconnected. Reason:", code, reason.toString())

    // Release every connection this socket bound. Each one is torn down after
    // the teardown delay unless another socket of the same owner watches it.
    for (const [connectionId, ownerKey] of ws.binding.connections) {
      const state = findOwnerState(ownerKey)
      if (state) scheduleRelease(state, connectionId)
    }
    ws.binding = createSocketBinding()
  })
})

function shutdown() {
  console.log("Shutdown signal received")
  clearInterval(interval)
  stopMcpServer()
  stopConfiguredCollectors()

  const forceExitTimeout = setTimeout(() => {
    console.error("Graceful shutdown timed out, forcing exit")
    process.exit(1)
  }, 10000)
  forceExitTimeout.unref()

  // Step 1: Stop accepting new connections (non-blocking, sets up drain callback)
  server.close(async () => {
    // Step 4: All connections drained — kill metrics servers and exit
    console.log("HTTP server closed")
    try {
      await cleanupOrchestratorResources()
    } catch (err) {
      console.error("Error during orchestrator resource cleanup", err)
    }
    process.exit(0)
  })

  // Step 2: Close all WebSocket clients (triggers drain so server.close callback can fire)
  wss.clients.forEach((ws) => {
    try {
      ws.close()
    } catch (err) {
      console.error("Error closing WebSocket client:", err)
    }
  })

  // Step 3: Close every owner's Valkey clients (releases connections on the Valkey side)
  for (const state of allOwnerStates()) {
    for (const [, { client }] of state.clients) {
      try {
        client.close()
      } catch (err) {
        console.error("Error closing Valkey client:", err)
      }
    }
  }
}
// Not sure if this will impact kubernetes use case
process.on("SIGINT", shutdown)
process.on("SIGTERM", shutdown)
