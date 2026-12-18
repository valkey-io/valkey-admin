// WebSocket client for the Valkey Admin server. Asks the server to connect to
// Valkey, as the UI does, then sends read-only requests and awaits the replies.
import WebSocket from "ws"
import { VALKEY, buildNormalizedConnectionId, toNodeId, type AccessPage as Page, type Feature, type FeatureAccess } from "valkey-common"
import { NotReadyError } from "./tools/not-ready"
import type { AdminEndpoint, ConnectionConfig } from "./config"

export type AdminAction = {
  type: string
  payload?: Record<string, unknown>
}

export type ConnectionReplyDetails = {
  clusterId?: string
  keyEvictionPolicy?: string
  clusterSlotStatsEnabled?: boolean
}

/** The page of the access check, and the feature of that page that the tool reads. */
export type AccessPage = { page: Extract<Page, "nodeDashboard" | "activity">; feature: Feature }

type RequestPayload = (details: ConnectionReplyDetails) => Record<string, unknown>

export type AdminClient = {
  connectionId: string
  request: (type: string, payload: RequestPayload, replyTypes: string[]) => Promise<AdminAction>
  /**
   * `request` for collector data: first the access check of the page, as a
   * page of the UI does. The data request goes only when the feature is
   * `allowed`. Any other state throws, and `not-ready` throws NotReadyError.
   */
  requestWithAccess: (access: AccessPage, type: string, payload: RequestPayload, replyTypes: string[]) => Promise<AdminAction>
}

const REPLY_TIMEOUT_MS = 10000
// The connect can wait up to 10 s for a collector that is starting, and the
// access check up to 10 s for a collector call, so these replies get 20 s.
const SLOW_REPLY_TIMEOUT_MS = 20000

/** The error text of an access state that is not `allowed`. A reply with no state counts as not verified. */
export const accessErrorText = ({ state, reason, node }: Partial<FeatureAccess>, user: string | undefined): string => {
  const who = user ? `The Valkey user ${user}` : "The Valkey user of this target"
  const whose = user ? `of the Valkey user ${user}` : "of the Valkey user of this target"
  switch (state) {
    case "denied": {
      const where = node ? ` (node ${node})` : ""
      // The reasons from the collector can end with a period. The sentence adds its own.
      const why = reason ? ` ${reason.replace(/\.$/, "")}${where}.` : where
      return `${who} does not have the privileges for this data.${why}`
    }
    case "not-configured":
      return "Metrics collection is not configured in Valkey Admin. Add this deployment to the collector file of the Valkey Admin server."
    case "not-collected":
      return `${reason ?? "The collector does not scan the database of this connection."} `
        + "An operator can add the database to settings.databases in the collector file of the Valkey Admin server."
    case "not-bound":
      return "No metrics collector of Valkey Admin covers this target. Add this deployment to the collector file of the Valkey Admin server."
    case "not-ready":
      return "Metrics collection is starting. Try again in a few seconds."
    case "check-unavailable":
      return `Valkey Admin cannot check the privileges ${whose} for this data on this service.`
    default:
      return `Valkey Admin could not check the privileges ${whose}${node ? ` on ${node}` : ""}. Try again later.`
  }
}

/** The node of a cluster that a node page uses when it names none: the seed, or the first primary, as on the server. */
const seedNodeOf = (clusterNodes: Record<string, unknown> | undefined, nodeId: string) => {
  if (!clusterNodes) return undefined
  return Object.hasOwn(clusterNodes, nodeId) ? nodeId : Object.keys(clusterNodes)[0]
}

// The only actions request() will send; anything else is refused before it reaches the server.
const READ_ONLY_ACTIONS = new Set<string>([
  VALKEY.STATS.setData,
  VALKEY.BIGKEYS.bigKeysRequested,
  VALKEY.HOTKEYS.hotKeysRequested,
  VALKEY.COMMANDLOGS.commandLogsRequested,
  VALKEY.CLUSTER.setClusterData,
  VALKEY.KEYS.getKeyMetadataRequested,
  VALKEY.COLLECTOR_ACCESS.collectorAccessRequested,
])

const CONNECT_REPLIES = [
  VALKEY.CONNECTION.standaloneConnectFulfilled,
  VALKEY.CONNECTION.clusterConnectFulfilled,
  VALKEY.CONNECTION.connectRejected,
]

// Parses a WebSocket message, or returns undefined if it is not JSON.
const parseAction = (data: WebSocket.RawData): AdminAction | undefined => {
  try {
    return JSON.parse(data.toString()) as AdminAction
  } catch {
    return undefined
  }
}

// Creates a client for one Valkey connection. Each request opens its own
// WebSocket, connects to Valkey and closes the WebSocket after the reply.
export const createAdminClient = (valkey: ConnectionConfig, admin: AdminEndpoint): AdminClient => {
  const connectionId = buildNormalizedConnectionId(valkey.host, valkey.port)
  const nodeId = toNodeId(connectionId)

  // Opens the WebSocket with the MCP origin and, when the server started this process, its token.
  const open = () =>
    new Promise<WebSocket>((resolve, reject) => {
      const url = new URL(admin.url)
      if (admin.token) url.searchParams.set("token", admin.token)
      const ws = new WebSocket(url, {
        headers: { origin: admin.origin },
      })
      ws.once("open", () => resolve(ws))
      ws.once("error", () => reject(new Error(`Cannot reach Valkey Admin at ${admin.url}. Is the server running?`)))
    })

  // True when a reply belongs to this connection, matched by connection, node or cluster ID.
  const isForThisConnection = ({ payload }: AdminAction, { clusterId }: ConnectionReplyDetails) =>
    payload?.connectionId === connectionId ||
    payload?.nodeId === nodeId ||
    (clusterId !== undefined && payload?.clusterId === clusterId)

  // Sends an action and resolves with the first reply of a listed type for this connection.
  // Rejects if the WebSocket closes or no reply arrives within timeoutMs.
  const send = (
    ws: WebSocket,
    action: AdminAction,
    replyTypes: string[],
    details: ConnectionReplyDetails = {},
    timeoutMs = REPLY_TIMEOUT_MS,
  ) =>
    new Promise<AdminAction>((resolve, reject) => {
      const onMessage = (data: WebSocket.RawData) => {
        const reply = parseAction(data)
        if (reply && replyTypes.includes(reply.type) && isForThisConnection(reply, details)) {
          cleanup()
          resolve(reply)
        }
      }
      const onClose = () => {
        cleanup()
        reject(new Error("Valkey Admin closed the connection"))
      }
      const timer = setTimeout(() => {
        cleanup()
        reject(new Error(`No reply from Valkey Admin for ${action.type}`))
      }, timeoutMs)
      const cleanup = () => {
        clearTimeout(timer)
        ws.off("message", onMessage)
        ws.off("close", onClose)
      }
      ws.on("message", onMessage)
      ws.once("close", onClose)
      ws.send(JSON.stringify(action))
    })

  // Asks the server to connect to Valkey, as the UI's connect form does, and
  // returns the connection details from the reply, such as the cluster ID,
  // and the seed node of a cluster from the `addCluster` before the reply.
  const connect = async (ws: WebSocket): Promise<{ details: ConnectionReplyDetails; seedNodeId?: string }> => {
    let clusterNodes: Record<string, unknown> | undefined
    const onAddCluster = (data: WebSocket.RawData) => {
      const action = parseAction(data)
      if (action?.type === VALKEY.CLUSTER.addCluster) clusterNodes = action.payload?.clusterNodes as Record<string, unknown> | undefined
    }
    ws.on("message", onAddCluster)
    const reply = await send(ws, {
      type: VALKEY.CONNECTION.connectPending,
      payload: {
        connectionId,
        connectionDetails: {
          host: valkey.host,
          port: String(valkey.port),
          username: valkey.username,
          password: valkey.password,
          tls: valkey.useTLS,
          verifyTlsCertificate: true,
          endpointType: "node",
          db: 0,
        },
      },
    }, CONNECT_REPLIES, {}, SLOW_REPLY_TIMEOUT_MS).finally(() => ws.off("message", onAddCluster))
    if (reply.type === VALKEY.CONNECTION.connectRejected) {
      throw new Error(String(reply.payload?.errorMessage ?? "Valkey Admin rejected the connection"))
    }
    const details = (reply.payload?.connectionDetails ?? {}) as ConnectionReplyDetails
    return { details, seedNodeId: details.clusterId ? seedNodeOf(clusterNodes, nodeId) : undefined }
  }

  // Runs the access check of one page on the open WebSocket, and throws
  // unless the feature is `allowed`. The session ends when the WebSocket closes.
  const checkAccess = async (ws: WebSocket, { page, feature }: AccessPage, details: ConnectionReplyDetails, pageNodeId?: string) => {
    const reply = await send(ws, {
      type: VALKEY.COLLECTOR_ACCESS.collectorAccessRequested,
      payload: {
        connectionId,
        ...(details.clusterId && { clusterId: details.clusterId }),
        page,
        ...(pageNodeId && { nodeId: pageNodeId }),
      },
    }, [VALKEY.COLLECTOR_ACCESS.collectorAccessFulfilled], details, SLOW_REPLY_TIMEOUT_MS)
    const features = (reply.payload?.features ?? {}) as Record<string, Partial<FeatureAccess>>
    const access = features[feature] ?? { state: "not-verified" }
    if (access.state === "allowed") return
    const user = typeof reply.payload?.user === "string" ? reply.payload.user : valkey.username
    const text = accessErrorText(access, user)
    throw access.state === "not-ready" ? new NotReadyError(text) : new Error(text)
  }

  const assertReadOnly = (type: string) => {
    if (!READ_ONLY_ACTIONS.has(type)) {
      throw new Error(`Action ${type} is not on the read-only allowlist`)
    }
  }

  return {
    connectionId,
    request: async (type, payload, replyTypes) => {
      assertReadOnly(type)
      const ws = await open()
      try {
        const { details } = await connect(ws)
        return await send(ws, { type, payload: payload(details) }, replyTypes, details)
      } finally {
        ws.close()
      }
    },
    requestWithAccess: async (access, type, payload, replyTypes) => {
      assertReadOnly(type)
      const ws = await open()
      try {
        const { details, seedNodeId } = await connect(ws)
        // A node page checks one node: the seed node of a cluster, which the data request names too.
        const pageNodeId = access.page === "nodeDashboard" ? seedNodeId : undefined
        // The payload first, so a tool's own checks (such as hot key settings) fail before the access check.
        const body = { ...payload(details), ...(pageNodeId && { clusterId: details.clusterId, nodeId: pageNodeId }) }
        await checkAccess(ws, access, details, pageNodeId)
        return await send(ws, { type, payload: body }, replyTypes, details)
      } finally {
        ws.close()
      }
    },
  }
}
