import { merge, timer, EMPTY } from "rxjs"
import { ignoreElements, tap, delay, switchMap, mergeMap, exhaustMap, groupBy, takeUntil, 
  catchError, filter, take, finalize } from "rxjs/operators"
import * as R from "ramda"
import { DISCONNECTED, LOCAL_STORAGE, NOT_CONNECTED, RETRY_CONFIG, retryDelay,
  METRICS_SERVER_NOT_READY, METRICS_MAX_RETRIES, METRICS_RETRY_INTERVAL_MS, SESSION_STORAGE,
  CLUSTER_DATA_POLL_INTERVAL_MS, MILLISECONDS_IN_AN_HOUR, VALKEY } from "@common/src/constants.ts"
import { toast } from "sonner"
import { buildNormalizedConnectionId } from "@common/src/connection-id"
import { getSocket } from "./wsEpics"
import {
  standaloneConnectFulfilled,
  clusterConnectFulfilled,
  connectPending,
  deleteConnection,
  connectRejected,
  startRetry,
  stopRetry,
  updateConnectionDetails,
  isAutoResumeEligible,
  type ConnectionState,
  closeConnectionFulfilled,
  closeConnectionFailed,
  closeConnection
} from "../valkey-features/connection/connectionSlice"
import {
  discoveryEndpointPending,
  discoveryEndpointFulfilled,
  discoveryEndpointRejected,
  discoveryNodeConnecting
} from "../valkey-features/topology/topologySlice"
import { sendRequested, sendFulfilled, sendFailed, setCommandHistoryLimit, type CommandState } from "../valkey-features/command/commandSlice"
import { setData, setError, updateData } from "../valkey-features/info/infoSlice"
import { nodeDataKey } from "../valkey-features/node-data-key"
import { selectMetricsStarting, selectError } from "../valkey-features/info/infoSelectors.ts"
import { action$, select, selectMany } from "../middleware/rxjsMiddleware/rxjsMiddleware.ts"
import { connectFulfilled as wsConnectFulfilled } from "../wsconnection/wsConnectionSlice"
import { hotKeysRequested } from "../valkey-features/hotkeys/hotKeysSlice.ts"
import { bigKeysRequested } from "../valkey-features/bigkeys/bigKeysSlice.ts"
import { commandLogsRequested } from "../valkey-features/commandlogs/commandLogsSlice.ts"
import history, { wasRefreshedFrom, withClusterId } from "../../history.ts"
import { setClusterData, updateClusterData, stopClusterDataPolling } from "../valkey-features/cluster/clusterSlice.ts"
import { actionRejected } from "../valkey-features/errors/actionRejectedSlice"
import { setConfig, collectorSettingsRequested } from "../valkey-features/config/configSlice.ts"
import { collectorAccessReleased, collectorAccessRequested } from "../valkey-features/collectorAccess/collectorAccessSlice.ts"
import { cpuUsageRequested } from "../valkey-features/cpu/cpuSlice.ts"
import { memoryUsageRequested } from "../valkey-features/memory/memorySlice.ts"
import { monitorRequested } from "../valkey-features/monitor/monitorSlice.ts"
import { secureStorage } from "../../utils/secureStorage.ts"
import { selectIsAtConnectionLimit } from "../valkey-features/connection/connectionSelectors.ts"
import { persistConnections } from "../persistConnections"
import type { HotKeysRequestPayload } from "@common/src/hotkeys.ts"
import type { PayloadAction, Store } from "@reduxjs/toolkit"

const getCurrentConnections = () => R.pipe(
  (v: string) => localStorage.getItem(v),
  (s) => (s === null ? {} : JSON.parse(s)),
)(LOCAL_STORAGE.VALKEY_CONNECTIONS)

// The single write path to localStorage lives in `../persistConnections`.
export { persistConnections }

const sendActionThroughSocket = (
  action: PayloadAction<unknown>,
  onUnavailable: (errorMessage: string) => void,
) => {
  try {
    const socket = getSocket()
    socket.next(action)
  } catch (err) {
    onUnavailable(err instanceof Error ? err.message : "WebSocket is not connected")
  }
}

export const connectionEpic = (store: Store) =>
  merge(
    action$.pipe(
      select(connectPending),
      filter(() => !selectIsAtConnectionLimit(store.getState())),
      mergeMap(async (action) => {
        const { password, authType } = action.payload.connectionDetails
        if (R.isNil(password) || authType === "iam" || authType === "gcp-iam") return action
        
        // Password is dispatched as plaintext if secureStorage is unavailable
        const decryptedPassword = password.length > 0 && secureStorage.isElectron() ? await secureStorage.decrypt(password) : password
        
        return R.assocPath(
          ["payload", "connectionDetails", "password"],
          decryptedPassword,
          action,
        )
      }),
      tap((action) => {
        sendActionThroughSocket(action, (errorMessage) => {
          store.dispatch(connectRejected({ connectionId: action.payload.connectionId, errorMessage }))
        })
      }),
      ignoreElements(),
    ),

    action$.pipe(
      filter(
        ({ type }) =>
          type === standaloneConnectFulfilled.type ||
          type === clusterConnectFulfilled.type,
      ),
      tap(({ payload }) => {
        try {
          const connection = store.getState().valkeyConnection?.connections?.[payload.connectionId]
          if (!connection) return

          const currentConnections = getCurrentConnections()
          currentConnections[payload.connectionId] = {
            connectionDetails: connection.connectionDetails,
            status: NOT_CONNECTED,
            connectionHistory: connection.connectionHistory ?? [],
            searchableText: connection.searchableText ?? "",
            isPasswordEncrypted: connection.isPasswordEncrypted,
          }
          persistConnections(currentConnections)

          if (connection.connectionDetails.host.includes(".serverless.")) {
            toast.warning(
              `Connected to an ElastiCache Serverless cache. 
              Some features like Dashboard metrics, Command Logs, and Monitor are not available. 
              Key Browser and Send Command work as expected.`,
              { duration: 10000 },
            )
          } else {
            toast.success("Connected to server successfully!")
          }
        } catch (e) {
          toast.error("Connection to server failed!")
          console.error(e)
        }
      }),
    ),

    action$.pipe(
      select(connectRejected),
      filter(({ payload }) => !payload.requiresAuth),
      tap(({ payload: { connectionId, errorMessage } }) => {
        console.error("Connection rejected for", connectionId, ":", errorMessage)
        toast.error(`Connection rejected for ${connectionId}: ${errorMessage}`)
      }),
      ignoreElements(),
    ),

    // send discovery action to server
    action$.pipe(
      select(discoveryEndpointPending),
      tap((action) => {
        sendActionThroughSocket(action, (errorMessage) => {
          store.dispatch(discoveryEndpointRejected({ discoveryId: action.payload.discoveryId, errorMessage }))
        })
      }),
      ignoreElements(),
    ),

    // when discovery results succeed - connect to the first node
    action$.pipe(
      select(discoveryEndpointFulfilled),
      tap(({ payload: { discoveryId, clusterNodes } }) => {
        const state = store.getState()
        const discovery = state.valkeyTopology?.discoveries?.[discoveryId]
        if (!discovery) return

        const firstNode = Object.values(clusterNodes)[0]
        if (!firstNode) return

        const connectionId = buildNormalizedConnectionId(firstNode.host, firstNode.port, discovery.connectionDetails.db)
        store.dispatch(connectPending({
          connectionId,
          connectionDetails: {
            ...discovery.connectionDetails,
            host: firstNode.host,
            port: String(firstNode.port),
            endpointType: "node",
          },
          isPasswordEncrypted: discovery.isPasswordEncrypted,
        }))
        // store the connectionId in the discovery state so we can show the correct connection status
        store.dispatch(discoveryNodeConnecting({ discoveryId, connectionId }))
      }),
      ignoreElements(),
    ),

    action$.pipe(
      select(wsConnectFulfilled),
      take(1),
      tap(() => {
        const host = import.meta.env.VITE_LOCAL_VALKEY_HOST
        const port = import.meta.env.VITE_LOCAL_VALKEY_PORT
        const alias = import.meta.env.VITE_LOCAL_VALKEY_NAME

        if (host && port) {
          const connectionId = buildNormalizedConnectionId(host, port, 0)

          store.dispatch(connectPending({
            connectionDetails: {
              host,
              port: String(port),
              username: "",
              password: "",
              tls: false,
              verifyTlsCertificate: false,
              alias: alias || "Valkey Cluster",
              endpointType: "node",
              db: 0,
            },
            connectionId,

          }))
        }
      }),
      ignoreElements(),
    ),
  )

// Valkey connection retry epic
export const valkeyRetryEpic = (store: Store) =>
  action$.pipe(
    select(connectRejected),
    switchMap(({ payload }) => {
      const state = store.getState()
      const { connectionId, shouldRetry } = payload
      // TODO: remove extra defensivenesss
      const connection = state.valkeyConnection?.connections?.[connectionId]

      if (!connection) {
        console.warn(`No connection found for ${connectionId}, skipping retry`)
        return EMPTY
      }

      // Check if this was a previously successful connection (exists in localStorage)
      const savedConnections = R.pipe(
        (v: string) => localStorage.getItem(v),
        (s) => (s === null ? {} : JSON.parse(s)),
      )(LOCAL_STORAGE.VALKEY_CONNECTIONS)

      const wasPreviouslyConnected = savedConnections[connectionId] !== undefined
      const isRetrying = connection.reconnect?.isRetrying
      if (!wasPreviouslyConnected || (!shouldRetry && !isRetrying)) {
        console.debug(`Manual connection failed for ${connectionId}, not retrying`)
        return EMPTY
      }

      if (R.isNil(connection.connectionDetails.password)) {
        console.debug(`Password unavailable for ${connectionId}, skipping auto-retry`)
        store.dispatch(stopRetry({ connectionId }))
        return EMPTY
      }

      const currentAttempt = (connection.reconnect?.currentAttempt || 0) + 1

      // to see if we should retry
      if (currentAttempt > RETRY_CONFIG.MAX_RETRIES) {
        console.warn(`Max retries reached for ${connectionId}`)
        store.dispatch(stopRetry({ connectionId }))
        toast.error("Unable to reconnect to Valkey instance")
        return EMPTY
      }

      const nextDelay = retryDelay(currentAttempt - 1)

      store.dispatch(startRetry({
        connectionId,
        attempt: currentAttempt,
        maxRetries: RETRY_CONFIG.MAX_RETRIES,
        nextRetryDelay: nextDelay,
      }))

      console.debug(`Retrying connection ${connectionId} (attempt ${currentAttempt}/${RETRY_CONFIG.MAX_RETRIES}) in ${nextDelay}ms`)

      return timer(nextDelay).pipe(
        tap(() => {
          console.log(`Attempting retry ${currentAttempt} for ${connectionId}`)

          store.dispatch(connectPending({
            connectionId,
            connectionDetails: connection.connectionDetails,
            isRetry: true,
          }))
        }),
        catchError((err) => {
          console.error(`Error during retry for ${connectionId}:`, err)
          return EMPTY
        }),
        ignoreElements(),
      )
    }),
  )

// reconnect epic
export const autoReconnectEpic = (store: Store) =>
  action$.pipe(
    select(wsConnectFulfilled),
    delay(500), // Small delay to ensure WebSocket is fully connected
    tap(() => {
      const state = store.getState()
      const connections: Record<string, ConnectionState> = state.valkeyConnection?.connections || {}

      // since IAM and non-password connection has no secret, they can be reconnected automatically
      const disconnectedConnections = Object.entries(connections)
        .filter(([, connection]) => connection.status === DISCONNECTED)
        .filter(([, connection]) =>
          R.isNotNil(connection.connectionDetails.password) ||
          connection.connectionDetails.authType === "iam" ||
          connection.connectionDetails.authType === "gcp-iam")

      if (disconnectedConnections.length > 0) {
        console.log(`Auto-reconnecting ${disconnectedConnections.length} connection(s)`)
        toast.info(`Reconnecting ${disconnectedConnections.length} connection(s)...`)

        // reconnect each disconnected connection
        disconnectedConnections.forEach(([connectionId, connection]) => {
          console.log(`Attempting to reconnect ${connectionId}`)
          store.dispatch(connectPending({
            connectionId,
            connectionDetails: connection.connectionDetails,
            autoConnect: true,
          }))
        })
      }
    }),
    ignoreElements(),
  )

// resume epic
export const autoResumeEpic = (store: Store) =>
  action$.pipe(
    select(wsConnectFulfilled),
    delay(500),
    tap(() => {
      const state = store.getState()
      const connections: Record<string, ConnectionState> = state.valkeyConnection?.connections || {}

      Object.entries(connections)
        .filter(([, connection]) => isAutoResumeEligible(connection))
        .forEach(([connectionId, connection]) => {
          const { password, authType } = connection.connectionDetails
          if (authType === "iam" || authType === "gcp-iam" || (R.isNotNil(password) && R.isEmpty(password))) {
            if (connection.status !== DISCONNECTED) {
              store.dispatch(connectPending({
                connectionId,
                connectionDetails: connection.connectionDetails,
                autoConnect: true,
                preservedHistory: connection.connectionHistory,
              }))
            }
          } 
          else if (R.isNil(password)) {
            store.dispatch(connectPending({
              connectionId,
              connectionDetails: connection.connectionDetails,
              isResume: true,
              autoConnect: true,
              preservedHistory: connection.connectionHistory,
            }))
          }
        })
    }),
    ignoreElements(),
  )

export const deleteConnectionEpic = () =>
  merge (
    action$.pipe(
      select(deleteConnection),
      tap((action) => {
        const { connectionId, silent } = action.payload
        try {
          const currentConnections = getCurrentConnections()
          R.pipe(
            R.dissoc(connectionId),
            JSON.stringify,
            (updated) => localStorage.setItem(LOCAL_STORAGE.VALKEY_CONNECTIONS, updated),
          )(currentConnections)
        } catch (e) {
          if (!silent) {
            toast.error("Failed to remove connection!")
          }
          console.error(e)
        }
        const socket = getSocket()
        socket.next({ type: closeConnection.type, payload: action.payload })
      }),
    ),
    action$.pipe(
      select(closeConnection),
      tap((action) => {
        // a manual disconnect should set the userDisconnected flag to true so that autoResumeEpic doesn't try to reconnect
        try {
          const { connectionId } = action.payload
          const currentConnections = getCurrentConnections()
          if (currentConnections[connectionId]) {
            currentConnections[connectionId].userDisconnected = true
            persistConnections(currentConnections)
          }
        } catch (e) {
          console.error(e)
        }
        const socket = getSocket()
        socket.next(action)
      }),
    ),
    action$.pipe(
      select(closeConnectionFulfilled),
      tap((action) => {
        const { silent } = action.payload!
        if (!silent) {
          toast.success("Connection closed successfully!")
        }

      }),
    ),
    action$.pipe(
      select(closeConnectionFailed),
      tap((action) => {
        toast.error("Failed to close connection: ", action.payload.errorMessage)
      }),
    ),
  )

// for updating connection details: this will persist the edits
export const updateConnectionDetailsEpic = (store: Store) =>
  action$.pipe(
    select(updateConnectionDetails),
    tap(({ payload: { connectionId } }) => {
      try {
        const currentConnections = getCurrentConnections()

        const state = store.getState()
        // TODO: remove extra defensivenesss
        const connection = state.valkeyConnection?.connections?.[connectionId]

        if (connection && currentConnections[connectionId]) {
          currentConnections[connectionId].connectionDetails = connection.connectionDetails
          currentConnections[connectionId].connectionHistory = connection.connectionHistory || []
          currentConnections[connectionId].searchableText = connection.searchableText ?? ""
          currentConnections[connectionId].isPasswordEncrypted = connection.isPasswordEncrypted
          persistConnections(currentConnections)
        }
      } catch (e) {
        console.error(e)
      }
    }),
    ignoreElements(),
  )

export const sendRequestEpic = () =>
  action$.pipe(
    select(sendRequested),
    tap((action) => {
      const socket = getSocket()
      socket.next(action)
    }),
  )

export const persistCommandsEpic = (store: Store) =>
  action$.pipe(
    selectMany(sendFulfilled, sendFailed, setCommandHistoryLimit, deleteConnection),
    tap(() => {
      const state: CommandState = store.getState()[VALKEY.COMMAND.name]
      try {
        const persisted = {
          limit: state.limit,
          connections: R.map(
            (entry) => ({ commands: entry.commands.slice(0, state.limit) }),
            state.connections,
          ),
        }
        sessionStorage.setItem(SESSION_STORAGE.VALKEY_COMMANDS, JSON.stringify(persisted))
      } catch (e) {
        console.error("Could not persist command history:", e)
      }
    }),
    ignoreElements(),
  )

export const setDataEpic = (store: Store) =>
  action$.pipe(
    filter(
      ({ type }) =>
        type === standaloneConnectFulfilled.type ||
          type === clusterConnectFulfilled.type ||
          type === updateData.type || // Temporary fix until we refactor this to metrics server
          type === updateClusterData.type, // Temporary fix until we refactor this to metrics server
    ),
    tap((action) => {
      if (action.type === updateClusterData.type) {
        const { connectionId, clusterId } = action.payload as unknown as {connectionId: string, clusterId: string}
        getSocket().next({ type: setClusterData.type, payload: { clusterId, connectionId } })
        return
      }

      if (action.type === updateData.type) {
        getSocket().next({ type: setData.type, payload: action.payload })
        return
      }

      const { 
        connectionId, 
        connectionDetails: { clusterId },
      } = action.payload as unknown as { connectionId:string, connectionDetails: { clusterId?: string } }

      const connection = store.getState().valkeyConnection?.connections?.[connectionId]
      if (!connection) return
      const socket = getSocket()

      store.dispatch(setConfig(action.payload))

      // A cluster connect asks for the topology data. Its node dashboards ask for their own node data.
      if (action.type === clusterConnectFulfilled.type) {
        socket.next({ type: setClusterData.type, payload: { clusterId, connectionId } })
      } else {
        socket.next({ type: setData.type, payload: action.payload })
      }

      if (connection.autoConnect) {
        if (wasRefreshedFrom(connectionId)) {
          const refreshedFrom = withClusterId(history.refreshedFrom!, connectionId, clusterId)
          history.refreshedFrom = null
          history.navigate(refreshedFrom, { replace: true })
        }
        return
      }

      // for a manual connection
      history.refreshedFrom = null

      const redirectPath = clusterId
        ? `/${clusterId}/${connectionId}/cluster-topology`
        : `/${connectionId}/dashboard`

      history.navigate(redirectPath)
    }),
  )

export const getHotKeysEpic = () =>
  action$.pipe(
    select(hotKeysRequested),
    tap((action) => {
      const { connectionId, clusterId, count } = action.payload
      const socket = getSocket()
      // The server picks hot slots or MONITOR from the collector.
      const payload: HotKeysRequestPayload = { connectionId, clusterId, count }
      socket.next({
        type: action.type,
        payload,
      })

    }),
  )

export const getCommandLogsEpic = () =>
  action$.pipe(
    select(commandLogsRequested),
    tap((action) => {
      try {
        const { commandLogType, connectionId, clusterId, count } = action.payload
        const socket = getSocket()
        socket.next({
          type: action.type,
          payload: { connectionId, clusterId, commandLogType, count },
        })
      } catch (error) {
        console.error("[getCommandLogsEpic] Error sending action:", error)
      }
    }),
    ignoreElements(),
  )

export const getBigKeysEpic = () =>
  action$.pipe(
    select(bigKeysRequested),
    tap((action) => {
      try {
        const { connectionId, clusterId, topN } = action.payload
        const socket = getSocket()
        socket.next({
          type: action.type,
          payload: { connectionId, clusterId, topN },
        })
      } catch (error) {
        console.error("[getBigKeysEpic] Error sending action:", error)
      }
    }),
    ignoreElements(),
  )

/** Send one action with a payload. The socket subject is typed with no payload. */
const sendToServer = (type: string, payload: Record<string, unknown>) =>
  getSocket().next({ type, payload } as unknown as PayloadAction)

/** The access check of a page that shows collector data: the request when the page opens, and the release when it closes. */
export const collectorAccessEpic = () =>
  action$.pipe(
    selectMany(collectorAccessRequested, collectorAccessReleased),
    tap((action) => {
      try {
        const { connectionId, clusterId, page, nodeId } = action.payload as {
          connectionId: string; clusterId?: string; page: string; nodeId?: string
        }
        sendToServer(action.type, { connectionId, ...(clusterId && { clusterId }), page, ...(nodeId && { nodeId }) })
      } catch (error) {
        console.error("[collectorAccessEpic] Error sending action:", error)
      }
    }),
    ignoreElements(),
  )

/** The read-only MONITOR settings of the collector, for the Monitoring dialog. */
export const collectorSettingsEpic = () =>
  action$.pipe(
    select(collectorSettingsRequested),
    tap((action) => {
      try {
        const { connectionId, clusterId } = action.payload
        sendToServer(action.type, { connectionId, ...(clusterId && { clusterId }) })
      } catch (error) {
        console.error("[collectorSettingsEpic] Error sending action:", error)
      }
    }),
    ignoreElements(),
  )

export const getCpuUsageEpic = () =>
  action$.pipe(
    select(cpuUsageRequested),
    tap((action) => {
      try {
        const { timeRange, connectionId, clusterId, nodeId, requestId } = action.payload
        const socket = getSocket()

        socket.next({
          type: action.type,
          payload: { connectionId, ...(nodeId && { clusterId, nodeId }), timeRange, requestId },
        })
      } catch (error) {
        console.error("[getCpuUsageEpic] Error sending action:", error)
      }
    }),
    ignoreElements(),
  )

export const getMemoryUsageEpic = () =>
  action$.pipe(
    select(memoryUsageRequested),
    tap((action) => {
      try {
        const { timeRange, connectionId, clusterId, nodeId, requestId } = action.payload
        const socket = getSocket()

        socket.next({
          type: action.type,
          payload: { connectionId, ...(nodeId && { clusterId, nodeId }), timeRange, requestId },
        })
      } catch (error) {
        console.error("[getMemoryUsageEpic] Error sending action:", error)
      }
    }),
    ignoreElements(),
  )

export const monitorEpic = () =>
  action$.pipe(
    select(monitorRequested),
    tap((action) => {
      try {
        const { connectionId, clusterId, monitorAction } = action.payload
        const socket = getSocket()

        socket.next({
          type: action.type,
          payload: { connectionId, ...(clusterId && { clusterId }), monitorAction },
        })
      } catch (error) {
        console.error("[getMonitorStatusEpic] Error sending action:", error)
      }
    }),
    ignoreElements(),
  )

/**
 * Poll the cluster data every 5 s for a cluster page. Stop when the page
 * stops it, or when the server rejects the request of this connection, for
 * example for a cluster id in the address that is not the connection's own.
 * The same request can only get the same rejection. The next page visit
 * starts the polling again.
 */
export const clusterDataPollingEpic = () =>
  action$.pipe(
    select(updateClusterData),
    groupBy((action) => action.payload.clusterId),
    mergeMap((group$) =>
      group$.pipe(
        exhaustMap(({ payload: { connectionId, clusterId } }) =>
          timer(CLUSTER_DATA_POLL_INTERVAL_MS, CLUSTER_DATA_POLL_INTERVAL_MS).pipe(
            tap(() => {
              getSocket().next({ type: setClusterData.type, payload: { clusterId, connectionId } })
            }),
            takeUntil(
              merge(
                action$.pipe(
                  select(stopClusterDataPolling),
                  filter((a) => a.payload.clusterId === clusterId),
                ),
                action$.pipe(
                  select(actionRejected),
                  filter((a) => a.payload.actionType === setClusterData.type && a.payload.connectionId === connectionId),
                ),
              ),
            ),
            ignoreElements(),
          ),
        ),
      ),
    ),
  )

// Retry the dashboard data while the collector of the node starts, for each connection and node.
export const metricsReadinessRetryEpic = (store: Store) =>
  action$.pipe(
    select(setError),
    filter((action) =>
      action.payload.errorKind === METRICS_SERVER_NOT_READY &&
      // Don't start retries if there's already an error for this node
      !selectError(nodeDataKey(action.payload))(store.getState()),
    ),
    groupBy((action) => `${action.payload.connectionId}|${action.payload.nodeId ?? ""}`),
    // Already retrying this node? Ignore repeat errors so the count doesn't reset.
    mergeMap((group$) =>
      group$.pipe(
        exhaustMap(({ payload }) => {
          const { connectionId, clusterId, nodeId } = payload
          const node = clusterId && nodeId ? { clusterId, nodeId } : {}
          const dataKey = nodeDataKey(payload)
          return timer(METRICS_RETRY_INTERVAL_MS, METRICS_RETRY_INTERVAL_MS).pipe(
            take(METRICS_MAX_RETRIES),
            tap(() => store.dispatch(updateData({ connectionId, ...node }))),
            // Stop once data loads, and re-fetch CPU/memory usage
            takeUntil(
              action$.pipe(
                select(setData),
                filter((a) => nodeDataKey(a.payload) === dataKey),
                tap(() => {
                  store.dispatch(cpuUsageRequested({ connectionId, ...node, timeRange: MILLISECONDS_IN_AN_HOUR }))
                  store.dispatch(memoryUsageRequested({ connectionId, ...node, timeRange: MILLISECONDS_IN_AN_HOUR }))
                }),
              ),
            ),
            // After max retries, if metrics still isn't ready, show an error
            finalize(() => {
              if (selectMetricsStarting(dataKey)(store.getState())) {
                store.dispatch(setError({
                  connectionId,
                  ...node,
                  error: "Could not register metrics server. Please try reconnecting.",
                }))
              }
            }),
            ignoreElements(),
          )
        }),
      ),
    ),
  )

