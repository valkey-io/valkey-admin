import { createSlice, type PayloadAction } from "@reduxjs/toolkit"
import { VALKEY } from "@common/src/constants.ts"
import { clusterConnectFulfilled, standaloneConnectFulfilled } from "../connection/connectionSlice"

export type ActionRejectedPayload = {
  actionType: string
  connectionId?: string
  reason: string
}

export type RejectedAction = ActionRejectedPayload & { at: number }

type ActionRejectedState = {
  /** The last rejection for each connection, keyed by `connectionId`. */
  byConnection: Record<string, RejectedAction>
}

const initialState: ActionRejectedState = { byConnection: {} }

/**
 * Actions that the server rejected before they reached a handler, for example
 * an action on a connection that this socket did not open. A page that waits
 * for a reply reads its connection's entry here.
 */
const actionRejectedSlice = createSlice({
  name: VALKEY.ERROR.name,
  initialState,
  reducers: {
    actionRejected: (state, action: PayloadAction<ActionRejectedPayload>) => {
      const { connectionId } = action.payload
      // The id comes from the server reply. Never write a key that could
      // change the object's prototype.
      if (typeof connectionId !== "string" || connectionId === "__proto__") return
      state.byConnection[connectionId] = { ...action.payload, at: Date.now() }
    },
    actionRejectedDismissed: (state, action: PayloadAction<{ connectionId: string }>) => {
      delete state.byConnection[action.payload.connectionId]
    },
  },
  // A connect that succeeds shows that the connection works again.
  extraReducers: (builder) => {
    const dropConnection = (state: ActionRejectedState, { payload }: { payload: { connectionId: string } }) => {
      delete state.byConnection[payload.connectionId]
    }
    builder
      .addCase(standaloneConnectFulfilled, dropConnection)
      .addCase(clusterConnectFulfilled, dropConnection)
  },
})

export const { actionRejected, actionRejectedDismissed } = actionRejectedSlice.actions
export default actionRejectedSlice.reducer

type StateWithErrors = { [VALKEY.ERROR.name]?: ActionRejectedState }

export const selectRejectedAction = (connectionId: string | undefined) => (state: StateWithErrors) =>
  connectionId && Object.hasOwn(state[VALKEY.ERROR.name]?.byConnection ?? {}, connectionId)
    ? state[VALKEY.ERROR.name]!.byConnection[connectionId]
    : undefined
