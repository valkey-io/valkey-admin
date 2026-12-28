import { webSocket, WebSocketSubject } from "rxjs/webSocket"
import { defer, EMPTY, merge, throwError, timer } from "rxjs"
import {
  catchError,
  mergeMap,
  exhaustMap,
  tap,
  ignoreElements,
  filter,
  switchMap,
  retry,
  take,
  finalize
} from "rxjs/operators"
import { CONNECTED, CONNECTING, VALKEY, RETRY_CONFIG, retryDelay } from "@common/src/constants.ts"
import { action$ } from "../middleware/rxjsMiddleware/rxjsMiddleware"
import type { PayloadAction, Store } from "@reduxjs/toolkit"
import {
  connectPending as valkeyConnectPending,
  connectRejected as valkeyConnectRejected,
  connectionBroken
} from "@/state/valkey-features/connection/connectionSlice"
import {
  discoveryEndpointPending,
  discoveryEndpointRejected
} from "@/state/valkey-features/topology/topologySlice"
import { sendFailed, sendRequested } from "@/state/valkey-features/command/commandSlice"
import {
  connectFulfilled,
  connectPending,
  connectRejected,
  reconnectAttempt,
  reconnectExhausted,
  resumeRetries,
  selectRetriesPaused
} from "@/state/wsconnection/wsConnectionSlice"

interface QueuedSocketAction {
  action: PayloadAction<unknown>;
  onUnavailable?: (errorMessage: string) => void;
}

let socket$: WebSocketSubject<PayloadAction> | null = null
let isConnectingSocket = false
let socketOpened = false
const pendingSocketActions: QueuedSocketAction[] = []
let currentUnopenedActions: QueuedSocketAction[] | null = null

const createSocketProxy = (
  enqueue: (entry: QueuedSocketAction) => void,
): WebSocketSubject<PayloadAction> => ({
  next: (action: PayloadAction<unknown>) => {
    enqueue({ action })
  },
  enqueueWithFallback: (action: PayloadAction<unknown>, onUnavailable?: (errorMessage: string) => void) => {
    enqueue({ action, onUnavailable })
  },
} as unknown as WebSocketSubject<PayloadAction>)

const rejectQueuedEntries = (entries: QueuedSocketAction[], store: Store, errorMessage: string) => {
  for (const { action, onUnavailable } of entries.splice(0)) {
    if (onUnavailable) {
      onUnavailable(errorMessage)
    } else if (valkeyConnectPending.match(action)) {
      store.dispatch(valkeyConnectRejected({ connectionId: action.payload.connectionId, errorMessage }))
    } else if (discoveryEndpointPending.match(action)) {
      store.dispatch(discoveryEndpointRejected({ discoveryId: action.payload.discoveryId, errorMessage }))
    } else if (sendRequested.match(action)) {
      store.dispatch({
        type: sendFailed.type,
        payload: errorMessage,
        meta: {
          command: action.payload.command,
          connectionId: action.payload.connectionId,
          nodeId: action.payload.nodeId,
        },
      } as unknown as PayloadAction)
    }
  }
}

export const getWebsocketURL = async (): Promise<string> => {
  if (import.meta.env.VITE_VALKEY_ADMIN_WS_URL) {
    return import.meta.env.VITE_VALKEY_ADMIN_WS_URL
  }

  // If it's an Electron deployment
  if (window.location.protocol === "file:") {
    const token = await window.valkeyAdminRuntime?.getWsToken?.()
    return token ? `ws://localhost:8080?token=${encodeURIComponent(token)}` : "ws://localhost:8080"
  }

  const protocol = window.location.protocol === "https:" ? "wss" : "ws"
  return `${protocol}://${window.location.host}${window.location.pathname}`
}

const connect = (store: Store) =>
  action$.pipe(
    filter((action) => action.type === connectPending.type),
    // Exhaust map so only one websocket is created
    exhaustMap(() => {
      if (socket$) {
        return EMPTY
      }
      isConnectingSocket = true
      socketOpened = false
      const unopenedQueuedActions: QueuedSocketAction[] = []
      currentUnopenedActions = unopenedQueuedActions
      const createSocket = (url: string) => {
        socketOpened = false
        currentUnopenedActions = unopenedQueuedActions
        socket$ = webSocket({
          url,
          deserializer: (message) => JSON.parse(message.data),
          serializer: (message) => JSON.stringify(message),
          openObserver: {
            next: () => {
              console.log("Socket Connection opened")
              socketOpened = true
              unopenedQueuedActions.length = 0
              currentUnopenedActions = null
              store.dispatch(connectFulfilled())
            },
          },
          closeObserver: {
            next: (event) => {
              console.log("Socket Connection closed", event)
              if (!socketOpened) {
                rejectQueuedEntries(
                  unopenedQueuedActions,
                  store,
                  "WebSocket connection closed before opening",
                )
              }
              const state = store.getState()
              const connections = state[VALKEY.CONNECTION.name]?.connections || {}

              // Reset both CONNECTED and CONNECTING states on socket close.
              // CONNECTING entries can get stuck if the socket dies mid-handshake
              // (e.g., laptop sleep/wake), leaving the UI unable to retry.
              Object.keys(connections).forEach((connectionId) => {
                if (connections[connectionId].status === CONNECTED || connections[connectionId].status === CONNECTING) {
                  console.log(`Dispatching connectionBroken for ${connectionId}`)
                  store.dispatch(connectionBroken({ connectionId }))
                }
              })
              socket$ = null
              socketOpened = false
              currentUnopenedActions = null
            },
          },
        })
        isConnectingSocket = false
        const batch = pendingSocketActions.splice(0)
        unopenedQueuedActions.push(...batch)
        for (const { action: queuedAction } of batch) {
          socket$.next(queuedAction as PayloadAction)
        }
        return socket$
      }

      return defer(() => getWebsocketURL()).pipe(
        mergeMap((url) => {
          const socket = createSocket(url)
          return socket.pipe(
            catchError((err) => {
              if (!socketOpened) {
                const msg = err instanceof Error && err.message ? err.message : "WebSocket connection failed"
                rejectQueuedEntries(unopenedQueuedActions, store, msg)
                socket$ = null
                currentUnopenedActions = null
              }
              return throwError(() => err)
            }),
            ignoreElements(),
          )
        }),
        retry({
          count: RETRY_CONFIG.MAX_RETRIES,
          delay: (error, retryCount) => {
            console.error(`WebSocket error (attempt ${retryCount}):`, error)
            const delay = retryDelay(retryCount - 1)
            store.dispatch(reconnectAttempt({
              attempt: retryCount,
              maxRetries: RETRY_CONFIG.MAX_RETRIES,
              nextRetryDelay: delay,
            }))
            if (!selectRetriesPaused()(store.getState())) {
              return timer(delay)
            }
            return action$.pipe(
              filter((action) => resumeRetries.match(action) || action.type === "websocket/resumeRetries"),
              take(1),
              switchMap(() => timer(delay)),
            )
          },
          resetOnSuccess: true,
        }),
        catchError((err) => {
          console.error("WebSocket connection error:", err)
          isConnectingSocket = false
          socketOpened = false
          currentUnopenedActions = null
          socket$ = null
          const errorMessage = err instanceof Error && err.message ? err.message : "WebSocket connection failed"
          rejectQueuedEntries(pendingSocketActions, store, errorMessage)
          rejectQueuedEntries(unopenedQueuedActions, store, errorMessage)
          store.dispatch(reconnectExhausted())
          store.dispatch(connectRejected(err))
          return EMPTY
        }),
        finalize(() => {
          isConnectingSocket = false
          socketOpened = false
          currentUnopenedActions = null
          const closeMessage = "WebSocket connection closed before sending queued request"
          rejectQueuedEntries(pendingSocketActions, store, closeMessage)
          rejectQueuedEntries(unopenedQueuedActions, store, closeMessage)
        }),
      )
    }),
  )

const emitActions = (store: Store) =>
  action$.pipe(
    filter((action) => action.type === connectFulfilled.type),
    switchMap(() => {
      if (!socket$) {
        console.warn("Tried to subscribe to socket messages, but socket is null")
        return EMPTY
      }

      return socket$.pipe(
        tap((message) => {
          console.log("[WebSocket] Incoming message:", message)
          store.dispatch(message)
        }),
        catchError((err) => {
          console.error("WebSocket error in message stream:", err)
          const state = store.getState()
          const connections = state[VALKEY.CONNECTION.name]?.connections || {}

          Object.keys(connections).forEach((connectionId) => {
            if (connections[connectionId].status === CONNECTED) {
              store.dispatch(connectionBroken({ connectionId }))
            }
          })

          // trigger reconnection
          store.dispatch(connectPending())
          return EMPTY
        }),
        ignoreElements(),
      )
    }),
  )

export function getSocket(): WebSocketSubject<PayloadAction> {
  if (socket$) {
    if (!socketOpened) {
      return createSocketProxy((entry) => {
        if (!socketOpened) {
          currentUnopenedActions?.push(entry)
        }
        socket$?.next(entry.action as PayloadAction)
      })
    }
    return socket$
  }
  if (isConnectingSocket) {
    return createSocketProxy((entry) => {
      pendingSocketActions.push(entry)
    })
  }
  throw new Error("WebSocket is not connected")
}

export const wsConnectionEpic = (store: Store) => merge(
  connect(store),
  emitActions(store),
)
