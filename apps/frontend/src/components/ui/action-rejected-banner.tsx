import { useDispatch, useSelector } from "react-redux"
import { useParams } from "react-router"
import { AlertCircle, X } from "lucide-react"
import { Alert, AlertDescription } from "./alert"
import { actionRejectedDismissed, selectRejectedAction } from "@/state/valkey-features/errors/actionRejectedSlice"

/**
 * Shows the last action that the server rejected for the connection of the
 * current page, with the reason.
 */
export function ActionRejectedBanner() {
  const dispatch = useDispatch()
  const { id } = useParams()
  const rejected = useSelector(selectRejectedAction(id))
  if (!rejected || !id) return null

  return (
    <Alert className="m-3 w-auto" role="alert" variant="destructive">
      <AlertCircle className="h-4 w-4" />
      <AlertDescription className="flex items-center gap-2">
        <span>The server rejected the request: {rejected.reason}</span>
        <button
          aria-label="Dismiss"
          className="ml-auto cursor-pointer rounded focus-visible:outline-2 focus-visible:outline-ring"
          onClick={() => dispatch(actionRejectedDismissed({ connectionId: id }))}
          type="button"
        >
          <X className="h-4 w-4" />
        </button>
      </AlertDescription>
    </Alert>
  )
}
