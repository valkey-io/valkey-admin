import { describe, it, expect } from "vitest"
import { configureStore } from "@reduxjs/toolkit"
import { VALKEY } from "@common/src/constants"
import reducer, { actionRejected, actionRejectedDismissed, selectRejectedAction } from "./actionRejectedSlice"
import { clusterConnectFulfilled, standaloneConnectFulfilled } from "../connection/connectionSlice"

const makeStore = () => configureStore({ reducer: { [VALKEY.ERROR.name]: reducer } })
const details = { host: "h", port: "6379", tls: false, verifyTlsCertificate: false, endpointType: "node" as const, db: 0 }

describe("actionRejectedSlice", () => {
  it("keeps the server reply type error/actionRejected", () => {
    expect(actionRejected.type).toBe("error/actionRejected")
  })

  it("stores the last rejection for each connection, and drops it on dismiss", () => {
    const store = makeStore()
    store.dispatch(actionRejected({ actionType: "a/b", connectionId: "c-1", reason: "not bound" }))
    expect(selectRejectedAction("c-1")(store.getState())).toMatchObject({ actionType: "a/b", reason: "not bound" })
    store.dispatch(actionRejectedDismissed({ connectionId: "c-1" }))
    expect(selectRejectedAction("c-1")(store.getState())).toBeUndefined()
  })

  it("ignores a rejection with no connectionId, or with __proto__", () => {
    const store = makeStore()
    store.dispatch(actionRejected({ actionType: "a/b", reason: "missing connectionId" }))
    store.dispatch(actionRejected({ actionType: "a/b", connectionId: "__proto__", reason: "x" }))
    expect(store.getState()[VALKEY.ERROR.name].byConnection).toEqual({})
    expect(selectRejectedAction("toString")(store.getState())).toBeUndefined()
  })

  it("drops the rejection of a connection when that connection connects again", () => {
    const store = makeStore()
    store.dispatch(actionRejected({ actionType: "a/b", connectionId: "c-1", reason: "not bound" }))
    store.dispatch(actionRejected({ actionType: "a/b", connectionId: "c-2", reason: "not bound" }))
    store.dispatch(standaloneConnectFulfilled({ connectionId: "c-1", connectionDetails: details }))
    expect(selectRejectedAction("c-1")(store.getState())).toBeUndefined()
    store.dispatch(clusterConnectFulfilled({ connectionId: "c-2", connectionDetails: { ...details, clusterId: "x" } }))
    expect(selectRejectedAction("c-2")(store.getState())).toBeUndefined()
  })

  it("keeps the rejection of another connection when one connection connects", () => {
    const store = makeStore()
    store.dispatch(actionRejected({ actionType: "a/b", connectionId: "c-1", reason: "not bound" }))
    store.dispatch(standaloneConnectFulfilled({ connectionId: "c-2", connectionDetails: details }))
    expect(selectRejectedAction("c-1")(store.getState())).toMatchObject({ reason: "not bound" })
  })
})
