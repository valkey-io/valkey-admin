import { tap, ignoreElements } from "rxjs/operators"
import { merge } from "rxjs"
import { toast } from "sonner"
import { sendSocketAction } from "./sendSocketAction"
import {
  getKeysRequested,
  getKeysFailed,
  getKeyTypeRequested,
  getKeyTypeFailed,
  deleteKeyRequested,
  deleteKeyFailed,
  addKeyRequested,
  addKeyFailed,
  updateKeyRequested,
  updateKeyFailed,
  getKeyElementsRequested,
  getKeyElementsFailed
} from "../valkey-features/keys/keyBrowserSlice"
import { action$, select } from "../middleware/rxjsMiddleware/rxjsMiddleware"
import type { PayloadAction, Store } from "@reduxjs/toolkit"

const dispatchKeyFailure = (store: Store | undefined, failureAction: PayloadAction<unknown>) => {
  store?.dispatch(failureAction)
}

export const keyBrowserEpic = (store?: Store) =>
  merge(
    // for getting all keys (getKeys)
    action$.pipe(
      select(getKeysRequested),
      tap((action) => {
        console.debug("Sending getKeys request to server...")
        sendSocketAction(action, (error) => {
          dispatchKeyFailure(store, getKeysFailed({ connectionId: action.payload.connectionId, error }))
        })
      }),
    ),

    // for getting a key type and ttl (getKeyInfo)
    action$.pipe(
      select(getKeyTypeRequested),
      tap((action) => {
        console.debug("Sending getKeyType request to server...")
        sendSocketAction(action, (error) => {
          dispatchKeyFailure(store, getKeyTypeFailed({ connectionId: action.payload.connectionId, key: action.payload.key, error }))
        })
      }),
    ),

    // for deleting a key (deleteKey)
    action$.pipe(
      select(deleteKeyRequested),
      tap((action) => {
        console.debug("Sending deleteKey request to server...")
        sendSocketAction(action, (error) => {
          dispatchKeyFailure(store, deleteKeyFailed({ connectionId: action.payload.connectionId, key: action.payload.key, error }))
        })
      }),
    ),

    // add new key (addKey)
    action$.pipe(
      select(addKeyRequested),
      tap((action) => {
        console.debug("Sending addKey request to server...")
        sendSocketAction(action, (error) => {
          dispatchKeyFailure(store, addKeyFailed({ connectionId: action.payload.connectionId, error }))
        })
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
        sendSocketAction(action, (error) => {
          dispatchKeyFailure(store, updateKeyFailed({ connectionId: action.payload.connectionId, error }))
        })
      }),
    ),

    action$.pipe(
      select(getKeyElementsRequested),
      tap((action) => {
        sendSocketAction(action, (error) => {
          dispatchKeyFailure(store, getKeyElementsFailed({ connectionId: action.payload.connectionId, key: action.payload.key, error }))
        })
      }),
    ),

    action$.pipe(
      select(getKeyElementsFailed),
      tap(({ payload }) => toast.error(`Failed to load more elements: ${payload.error}`)),
      ignoreElements(),
    ),
  )
