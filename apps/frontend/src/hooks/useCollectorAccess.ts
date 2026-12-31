import { useEffect } from "react"
import { useAppDispatch } from "./hooks"
import {
  collectorAccessReleased,
  collectorAccessRequested,
  type CollectorAccessPage
} from "@/state/valkey-features/collectorAccess/collectorAccessSlice"

/**
 * Open the access session of a page while the page is mounted: one
 * `collectorAccessRequested` on mount, and `collectorAccessReleased` on
 * unmount. The server rechecks on its own timer and sends each change.
 */
export const useCollectorAccess = (
  { connectionId, clusterId, page, nodeId }: { connectionId?: string; clusterId?: string; page: CollectorAccessPage; nodeId?: string },
) => {
  const dispatch = useAppDispatch()
  useEffect(() => {
    if (!connectionId) return
    dispatch(collectorAccessRequested({ connectionId, ...(clusterId && { clusterId }), page, ...(nodeId && { nodeId }) }))
    return () => {
      dispatch(collectorAccessReleased({ connectionId, page, ...(nodeId && { nodeId }) }))
    }
  }, [connectionId, clusterId, page, nodeId, dispatch])
}
