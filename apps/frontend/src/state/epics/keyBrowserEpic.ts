import { tap, ignoreElements } from "rxjs/operators"
import { merge } from "rxjs"
import { toast } from "sonner"
import { sendSocketAction } from "./sendSocketAction"
import {
  getKeysRequested,
  getKeyTypeRequested,
  deleteKeyRequested,
  addKeyRequested,
  addKeyFailed,
  updateKeyRequested,
  getKeyElementsRequested,
  getKeyElementsFailed
} from "../valkey-features/keys/keyBrowserSlice"
import { action$, select } from "../middleware/rxjsMiddleware/rxjsMiddleware"

export const keyBrowserEpic = () =>
  merge(
    // for getting all keys (getKeys)
    action$.pipe(
      select(getKeysRequested),
      tap((action) => {
        console.debug("Sending getKeys request to server...")
        sendSocketAction(action)
      }),
    ),

    // for getting a key type and ttl (getKeyInfo)
    action$.pipe(
      select(getKeyTypeRequested),
      tap((action) => {
        console.debug("Sending getKeyType request to server...")
        sendSocketAction(action)
      }),
    ),

    // for deleting a key (deleteKey)
    action$.pipe(
      select(deleteKeyRequested),
      tap((action) => {
        console.debug("Sending deleteKey request to server...")
        sendSocketAction(action)
      }),
    ),

    // add new key (addKey)
    action$.pipe(
      select(addKeyRequested),
      tap((action) => {
        console.debug("Sending addKey request to server...")
        sendSocketAction(action)
      }),
    ),

    // handle addKey failure (addKeyFailed)
    action$.pipe(
      select(addKeyFailed),
      tap(({ payload }) => toast.error(`Failed to add key: ${payload.error}`)),
      ignoreElements(),
    ),

    // update existing key (updateKey)
    action$.pipe(
      select(updateKeyRequested),
      tap((action) => {
        console.debug("Sending updateKey request to server...")
        sendSocketAction(action)
      }),
    ),

    action$.pipe(
      select(getKeyElementsRequested),
      tap((action) => {
        sendSocketAction(action)
      }),
    ),

    action$.pipe(
      select(getKeyElementsFailed),
      tap(({ payload }) => toast.error(`Failed to load more elements: ${payload.error}`)),
      ignoreElements(),
    ),
  )
