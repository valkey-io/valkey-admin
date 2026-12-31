import { isAccessPage } from "../access-sessions"
import { accessSessions } from "../user-collectors"
import { Deps, withDeps } from "./utils"

/**
 * `collectorAccessRequested`: a page that shows collector data opens its
 * access session, and gets `collectorAccessFulfilled` with the state of each
 * feature. A node page names the cluster's `nodeId`, which `resolveAction`
 * checked against the cluster's topology.
 */
export const collectorAccessRequested = withDeps<Deps, void>(
  async ({ ws, action, ownerState }) => {
    if (!ownerState) return
    const { connectionId, page, nodeId } = action.payload
    if (!isAccessPage(page)) {
      console.warn("Rejected collectorAccessRequested: unknown page")
      return
    }
    await accessSessions().request(ws, ownerState, {
      connectionId, page, nodeId: typeof nodeId === "string" ? nodeId : undefined,
    })
  },
)

/** `collectorAccessReleased`: the page closed, so its session and timer end. */
export const collectorAccessReleased = withDeps<Deps, void>(
  async ({ ws, action }) => {
    const { connectionId, page, nodeId } = action.payload
    if (typeof page !== "string") return
    accessSessions().release(ws, { connectionId, page, nodeId: typeof nodeId === "string" ? nodeId : undefined })
  },
)
