import { createAction, createSlice, type PayloadAction } from "@reduxjs/toolkit"
import { VALKEY } from "@common/src/constants.ts"

export type AccessState =
  | "allowed" | "denied" | "not-bound" | "not-configured" | "not-ready" | "check-unavailable" | "not-verified"

/** One feature of a page: the state, and the reason and the node (`host:port`) when they are known. */
export type FeatureAccess = { state: AccessState; reason?: string; node?: string }

export type CollectorAccessPage = "nodeDashboard" | "activity" | "settings"

export type CollectorAccessRequest = { connectionId: string; clusterId?: string; page: CollectorAccessPage; nodeId?: string }

export type CollectorAccessReply = {
  connectionId: string
  clusterId?: string
  page: CollectorAccessPage
  nodeId?: string
  user?: string
  recheckMs: number
  checkedAt: number
  features: Record<string, FeatureAccess>
}

export type FeatureAccessView = FeatureAccess & { user?: string; recheckMs: number }

type PageAccess = { features: Record<string, FeatureAccessView> }

/**
 * The access check of each open page that shows collector data. Keyed by
 * `connectionId`, then `page|nodeId`. Both keys come from server replies, so
 * every record is made with `Object.create(null)`.
 */
type CollectorAccessState = Record<string, Record<string, PageAccess>>

const pageKey = (page: string, nodeId?: string) => `${page}|${nodeId ?? ""}`

const initialState: CollectorAccessState = Object.create(null)

/** A page opens: the epic sends it to the server. The state changes with the reply. */
export const collectorAccessRequested = createAction<CollectorAccessRequest>(VALKEY.COLLECTOR_ACCESS.collectorAccessRequested)

const collectorAccessSlice = createSlice({
  name: VALKEY.COLLECTOR_ACCESS.name,
  initialState,
  reducers: {
    collectorAccessFulfilled: (state, action: PayloadAction<CollectorAccessReply>) => {
      const { connectionId, page, nodeId, user, recheckMs } = action.payload
      if (typeof connectionId !== "string" || typeof page !== "string") return
      if (!Object.hasOwn(state, connectionId)) state[connectionId] = Object.create(null)
      // The user and the interval go in each feature, so a selector returns a stored object.
      const features: Record<string, FeatureAccessView> = Object.create(null)
      for (const [name, feature] of Object.entries(action.payload.features ?? {})) {
        features[name] = { ...feature, ...(user !== undefined && { user }), recheckMs }
      }
      state[connectionId][pageKey(page, nodeId)] = { features }
    },
    /** A page closes: the epic tells the server, and the page's entry goes. */
    collectorAccessReleased: (state, action: PayloadAction<{ connectionId: string; page: CollectorAccessPage; nodeId?: string }>) => {
      const { connectionId, page, nodeId } = action.payload
      if (Object.hasOwn(state, connectionId)) delete state[connectionId][pageKey(page, nodeId)]
    },
  },
})

export const { collectorAccessFulfilled, collectorAccessReleased } = collectorAccessSlice.actions
export default collectorAccessSlice.reducer

type StateWithAccess = { [VALKEY.COLLECTOR_ACCESS.name]?: CollectorAccessState }

/** The access of one feature of a page, with the user and the recheck interval, or undefined before the reply. */
export const selectFeatureAccess = (
  { connectionId, page, nodeId, feature }: { connectionId: string | undefined; page: CollectorAccessPage; nodeId?: string; feature: string },
) => (state: StateWithAccess): FeatureAccessView | undefined => {
  const byConnection = state[VALKEY.COLLECTOR_ACCESS.name]
  if (!connectionId || !byConnection || !Object.hasOwn(byConnection, connectionId)) return undefined
  const pages = byConnection[connectionId]
  const key = pageKey(page, nodeId)
  if (!Object.hasOwn(pages, key)) return undefined
  const { features } = pages[key]
  return Object.hasOwn(features, feature) ? features[feature] : undefined
}
