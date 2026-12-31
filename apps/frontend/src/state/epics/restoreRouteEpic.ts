import { createAction, type Store } from "@reduxjs/toolkit"
import { merge, race, timer, of } from "rxjs"
import { filter, ignoreElements, switchMap, take, tap } from "rxjs/operators"
import { CONNECTED, CONNECTING } from "@common/src/constants.ts"
import { action$, select, selectMany } from "../middleware/rxjsMiddleware/rxjsMiddleware.ts"
import {
  clusterConnectFulfilled,
  connectRejected,
  standaloneConnectFulfilled,
  willAutoConnect,
  type ConnectionState
} from "../valkey-features/connection/connectionSlice"
import history, { clusterRouteConnection, withClusterId } from "../../history.ts"

/** How long the reconnect page waits for the connect reply of a restored route. */
export const RESTORE_ROUTE_TIMEOUT_MS = 10_000

/**
 * The reconnect page asks to restore a route with a cluster segment. The
 * cluster id in the route can be old, so the connect reply navigates (see
 * `setDataEpic`, which uses `history.refreshedFrom`).
 */
export const restoreRouteRequested = createAction<{ path: string }>("reconnect/restoreRouteRequested")

/** The key where `useWebSocketNavigation` saves the page before it opens `/reconnect`. */
const PREVIOUS_LOCATION = "previousLocation"

/** The restore is over: drop the saved route, so a later reconnect does not open it again. */
const endRestore = () => {
  history.refreshedFrom = null
  sessionStorage.removeItem(PREVIOUS_LOCATION)
}

/** Open `/connect`, but only from the reconnect page. A user who opened another page keeps it. */
const goToConnect = () => {
  endRestore()
  if (history.location && history.location.pathname !== "/reconnect") return
  history.navigate("/connect", { replace: true })
}

/**
 * Restore a route with a cluster segment after the WebSocket reconnects.
 *
 * - Already connected: navigate at once, with the current cluster id.
 * - Connecting, or will auto-connect: keep the route in
 *   `history.refreshedFrom` for the connect reply. Go to `/connect` on
 *   `connectRejected` or after 10 s, if the reconnect page is still open.
 * - Will not auto-connect (for example no connect history, or closed by
 *   the user): go to `/connect`. A web connection with no stored password
 *   resumes and gets `connectRejected`, which also ends at `/connect`.
 *
 * The saved route stays in session storage until the restore ends. When the
 * WebSocket drops again during the wait, the reconnect page asks again with
 * the same route, and this request replaces the first one.
 */
export const restoreRouteEpic = (store: Store) =>
  action$.pipe(
    select(restoreRouteRequested),
    switchMap(({ payload: { path } }) => {
      const connectionId = clusterRouteConnection(path)
      const connections: Record<string, ConnectionState> = store.getState().valkeyConnection?.connections ?? {}
      const connection = connectionId ? connections[connectionId] : undefined

      if (connection?.status === CONNECTED) {
        endRestore()
        history.navigate(withClusterId(path, connectionId!, connection.connectionDetails.clusterId), { replace: true })
        return of()
      }
      if (!connection || (connection.status !== CONNECTING && !willAutoConnect(connection))) {
        goToConnect()
        return of()
      }

      history.refreshedFrom = path
      const forThisConnection = filter(({ payload }: { payload: { connectionId: string } }) =>
        payload.connectionId === connectionId)
      return race(
        // `setDataEpic` navigates on the reply, with `history.refreshedFrom`.
        action$.pipe(
          selectMany(standaloneConnectFulfilled, clusterConnectFulfilled),
          forThisConnection,
          take(1),
          tap(() => sessionStorage.removeItem(PREVIOUS_LOCATION)),
        ),
        merge(
          action$.pipe(select(connectRejected), forThisConnection, take(1)),
          timer(RESTORE_ROUTE_TIMEOUT_MS),
        ).pipe(take(1), tap(goToConnect)),
      )
    }),
    ignoreElements(),
  )
