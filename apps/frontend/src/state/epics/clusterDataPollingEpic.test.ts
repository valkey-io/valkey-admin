import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { configureStore } from "@reduxjs/toolkit"
import { CLUSTER_DATA_POLL_INTERVAL_MS, VALKEY } from "@common/src/constants"
import { clusterDataPollingEpic } from "./valkeyEpics"
import { rxjsMiddleware } from "@/state/middleware/rxjsMiddleware/rxjsMiddleware"
import { actionRejected } from "@/state/valkey-features/errors/actionRejectedSlice"
import { stopClusterDataPolling, updateClusterData } from "@/state/valkey-features/cluster/clusterSlice"

const sent = vi.fn()
vi.mock("./wsEpics", () => ({ getSocket: () => ({ next: sent }) }))

const makeStore = () => configureStore({
  reducer: { noop: (state = {}) => state },
  middleware: (getDefault) => getDefault({ thunk: false, serializableCheck: false }).concat(rxjsMiddleware),
})

const CLUSTER = "c-1"
const CONN = "h-7001-db0"
const polls = () => sent.mock.calls.filter(([a]) => a.type === VALKEY.CLUSTER.setClusterData).length

describe("clusterDataPollingEpic", () => {
  let sub: { unsubscribe: () => void }

  beforeEach(() => {
    vi.useFakeTimers()
    sent.mockClear()
  })

  afterEach(() => {
    sub?.unsubscribe()
    vi.useRealTimers()
  })

  const start = () => {
    const store = makeStore()
    sub = clusterDataPollingEpic().subscribe()
    store.dispatch(updateClusterData({ connectionId: CONN, clusterId: CLUSTER }))
    return store
  }

  it("asks for the cluster data every 5 s until the page stops it", () => {
    const store = start()
    vi.advanceTimersByTime(CLUSTER_DATA_POLL_INTERVAL_MS * 3)
    expect(polls()).toBe(3)
    store.dispatch(stopClusterDataPolling({ clusterId: CLUSTER }))
    vi.advanceTimersByTime(CLUSTER_DATA_POLL_INTERVAL_MS * 3)
    expect(polls()).toBe(3)
  })

  it("stops when the server rejects the cluster data request of its connection", () => {
    const store = start()
    vi.advanceTimersByTime(CLUSTER_DATA_POLL_INTERVAL_MS)
    store.dispatch(actionRejected({ actionType: VALKEY.CLUSTER.setClusterData, connectionId: CONN, reason: "not part of cluster" }))
    vi.advanceTimersByTime(CLUSTER_DATA_POLL_INTERVAL_MS * 3)
    expect(polls()).toBe(1)
  })

  it("keeps polling when the server rejects another action, or a request of another connection", () => {
    const store = start()
    store.dispatch(actionRejected({ actionType: VALKEY.STATS.setData, connectionId: CONN, reason: "x" }))
    store.dispatch(actionRejected({ actionType: VALKEY.CLUSTER.setClusterData, connectionId: "other-1-db0", reason: "x" }))
    vi.advanceTimersByTime(CLUSTER_DATA_POLL_INTERVAL_MS * 2)
    expect(polls()).toBe(2)
  })

  it("starts again when the page asks again after a stop", () => {
    const store = start()
    store.dispatch(actionRejected({ actionType: VALKEY.CLUSTER.setClusterData, connectionId: CONN, reason: "x" }))
    store.dispatch(updateClusterData({ connectionId: CONN, clusterId: CLUSTER }))
    vi.advanceTimersByTime(CLUSTER_DATA_POLL_INTERVAL_MS)
    expect(polls()).toBe(1)
  })
})
