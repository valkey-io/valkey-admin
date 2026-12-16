import { toast } from "sonner"
import { ignoreElements, tap } from "rxjs/operators"
import { CONNECTED } from "@common/src/constants.ts"
import { action$, select } from "../middleware/rxjsMiddleware/rxjsMiddleware.ts"
import { actionRejected, actionRejectedDismissed, selectRejectedAction } from "../valkey-features/errors/actionRejectedSlice"
import { setClusterData } from "../valkey-features/cluster/clusterSlice"
import type { ConnectionState } from "../valkey-features/connection/connectionSlice"
import type { Store } from "@reduxjs/toolkit"

/**
 * Show each action that the server rejected, so a page does not wait in
 * silence. The toast id is the connection and the reason, so a repeat
 * replaces the open toast in place of a new one.
 */
export const actionRejectedEpic = () =>
  action$.pipe(
    select(actionRejected),
    tap(({ payload: { connectionId, reason } }) => {
      toast.error(`The server rejected the request: ${reason}`, {
        id: `action-rejected:${connectionId ?? ""}:${reason}`,
      })
    }),
    ignoreElements(),
  )

/**
 * Cluster data from the server shows that the cluster's connections work, so
 * drop their rejections. The reply names the cluster only, so the connected
 * connections with that cluster id get their rejection dropped.
 */
export const clearRecoveredRejectionsEpic = (store: Store) =>
  action$.pipe(
    select(setClusterData),
    tap(({ payload: { clusterId } }) => {
      const state = store.getState()
      const connections: Record<string, ConnectionState> = state.valkeyConnection?.connections ?? {}
      Object.entries(connections)
        .filter(([connectionId, connection]) =>
          connection.status === CONNECTED
          && connection.connectionDetails.clusterId === clusterId
          && selectRejectedAction(connectionId)(state) !== undefined)
        .forEach(([connectionId]) => store.dispatch(actionRejectedDismissed({ connectionId })))
    }),
    ignoreElements(),
  )
