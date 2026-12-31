import { describe, it, expect, afterEach, vi } from "vitest"
import { configureStore } from "@reduxjs/toolkit"
import { VALKEY } from "@common/src/constants"
import { actionRejectedEpic, clearRecoveredRejectionsEpic } from "./actionRejectedEpic"
import { rxjsMiddleware } from "@/state/middleware/rxjsMiddleware/rxjsMiddleware"
import errorsReducer, { actionRejected, selectRejectedAction } from "@/state/valkey-features/errors/actionRejectedSlice"
import { setClusterData } from "@/state/valkey-features/cluster/clusterSlice"

const toastError = vi.fn()
vi.mock("sonner", () => ({ toast: { error: (...args: unknown[]) => toastError(...args) } }))

const details = (clusterId?: string) =>
  ({ host: "h", port: "7001", tls: false, verifyTlsCertificate: false, endpointType: "node", db: 0, clusterId })

const makeStore = () => configureStore({
  reducer: {
    [VALKEY.ERROR.name]: errorsReducer,
    [VALKEY.CONNECTION.name]: (state = {
      connections: {
        "a-7001-db0": { status: "Connected", connectionDetails: details("c-1") },
        "b-7001-db0": { status: "Connected", connectionDetails: details("c-2") },
        "s-6379-db0": { status: "Connected", connectionDetails: details() },
      },
    }) => state,
  },
  middleware: (getDefault) => getDefault({ thunk: false, serializableCheck: false }).concat(rxjsMiddleware),
})

describe("clearRecoveredRejectionsEpic", () => {
  let sub: { unsubscribe: () => void } | undefined
  afterEach(() => sub?.unsubscribe())

  it("drops the rejections of the connections of a cluster when that cluster's data arrives", () => {
    const store = makeStore()
    sub = clearRecoveredRejectionsEpic(store).subscribe()
    for (const connectionId of ["a-7001-db0", "b-7001-db0", "s-6379-db0"]) {
      store.dispatch(actionRejected({ actionType: VALKEY.CLUSTER.setClusterData, connectionId, reason: "not part of cluster" }))
    }
    store.dispatch(setClusterData({ clusterId: "c-1", info: {}, utilization: {} }))
    expect(selectRejectedAction("a-7001-db0")(store.getState())).toBeUndefined()
    expect(selectRejectedAction("b-7001-db0")(store.getState())).toMatchObject({ reason: "not part of cluster" })
    expect(selectRejectedAction("s-6379-db0")(store.getState())).toMatchObject({ reason: "not part of cluster" })
  })
})

describe("actionRejectedEpic", () => {
  let sub: { unsubscribe: () => void } | undefined
  afterEach(() => {
    sub?.unsubscribe()
    toastError.mockClear()
  })

  it("gives one toast id to each connection and reason, so a repeat replaces the toast", () => {
    const store = makeStore()
    sub = actionRejectedEpic().subscribe()
    const reject = (connectionId: string, reason: string) =>
      store.dispatch(actionRejected({ actionType: VALKEY.CLUSTER.setClusterData, connectionId, reason }))
    reject("a-7001-db0", "not part of cluster")
    reject("a-7001-db0", "not part of cluster")
    reject("a-7001-db0", "not bound")
    reject("b-7001-db0", "not part of cluster")
    const ids = toastError.mock.calls.map(([, options]) => (options as { id?: string } | undefined)?.id)
    expect(ids).toHaveLength(4)
    expect(ids.every((id) => typeof id === "string")).toBe(true)
    expect(ids[0]).toBe(ids[1])
    expect(new Set(ids).size).toBe(3)
    expect(toastError.mock.calls[0][0]).toBe("The server rejected the request: not part of cluster")
  })
})
