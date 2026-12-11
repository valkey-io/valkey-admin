import { toast } from "sonner"
import { ignoreElements, tap } from "rxjs/operators"
import { action$, select } from "../middleware/rxjsMiddleware/rxjsMiddleware.ts"
import { actionRejected } from "../valkey-features/errors/actionRejectedSlice"

/** Show each action that the server rejected, so a page does not wait in silence. */
export const actionRejectedEpic = () =>
  action$.pipe(
    select(actionRejected),
    tap(({ payload: { reason } }) => {
      toast.error(`The server rejected the request: ${reason}`)
    }),
    ignoreElements(),
  )
