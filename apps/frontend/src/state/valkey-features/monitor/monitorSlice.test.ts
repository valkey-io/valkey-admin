import { describe, it, expect } from "vitest"
import monitorReducer, {
  monitorRequested,
  monitorFulfilled,
  monitorError,
  selectMonitorRunning,
  selectMonitorLoading,
  selectClusterMonitorRunning,
  selectClusterMonitorLoading,
  selectClusterMonitorNodeErrors,
  selectRunningMonitorConnections
} from "./monitorSlice"

describe("monitorSlice", () => {
  const initialState = Object.create(null)
  const running = (extra = {}) => ({
    monitorRunning: true, checkAt: 5, startedAt: 10, startedBy: "alice", stoppedAt: null, stoppedBy: null, nodes: [], ...extra,
  })

  describe("monitorRequested", () => {
    it("keys a standalone request by the db-less nodeId and sets loading", () => {
      const state = monitorReducer(initialState, monitorRequested({ connectionId: "host-6379-db0" }))
      expect(state["host-6379"].loading).toBe(true)
      expect(state["host-6379-db0"]).toBeUndefined()
    })

    it("collapses two connections to the same node on different dbs into one entry", () => {
      const a = monitorReducer(initialState, monitorRequested({ connectionId: "host-6379-db0" }))
      const b = monitorReducer(a, monitorRequested({ connectionId: "host-6379-db1" }))
      expect(Object.keys(b)).toEqual(["host-6379"])
    })

    it("keys a cluster request by clusterId", () => {
      const state = monitorReducer(initialState, monitorRequested({ connectionId: "node-1-db0", clusterId: "cluster-1" }))
      expect(state["cluster-1"].loading).toBe(true)
      expect(state["node-1-db0"]).toBeUndefined()
    })
  })

  describe("monitorFulfilled and monitorError", () => {
    it("sets the run, clears loading and the error", () => {
      let state = monitorReducer(initialState, monitorRequested({ connectionId: "c-db0", clusterId: "cluster-1" }))
      state = monitorReducer(state, monitorError({ connectionId: "c-db0", clusterId: "cluster-1", error: "boom" }))
      state = monitorReducer(state, monitorFulfilled({ connectionId: "c-db0", clusterId: "cluster-1", parsedResponse: running() }))
      expect(state["cluster-1"]).toMatchObject({ monitorRunning: true, checkAt: 5, loading: false, error: null, startedBy: "alice" })
    })

    it("sets monitorRunning false for a stopped run", () => {
      const state = monitorReducer(initialState, monitorFulfilled({
        connectionId: "c-db0", clusterId: "cluster-1", parsedResponse: running({ monitorRunning: false, stoppedBy: "bob", stoppedAt: 20 }),
      }))
      expect(state["cluster-1"]).toMatchObject({ monitorRunning: false, stoppedBy: "bob", stoppedAt: 20, stopReason: null })
    })

    it("keeps the stop reason and the time when the run stops by itself", () => {
      let state = monitorReducer(initialState, monitorFulfilled({
        connectionId: "c-db0", clusterId: "cluster-1", parsedResponse: running({ willStopAt: 900 }),
      }))
      expect(state["cluster-1"]).toMatchObject({ willStopAt: 900, stopReason: null })
      state = monitorReducer(state, monitorFulfilled({
        connectionId: "c-db0", clusterId: "cluster-1",
        parsedResponse: running({ monitorRunning: false, stoppedBy: null, stoppedAt: 900, stopReason: "maxRunMs", willStopAt: null }),
      }))
      expect(state["cluster-1"]).toMatchObject({ monitorRunning: false, stopReason: "maxRunMs", willStopAt: null })
    })

    it("keeps an error and the connection of the reply", () => {
      const state = monitorReducer(initialState, monitorError({ connectionId: "c-db0", clusterId: "cluster-1", error: "denied" }))
      expect(state["cluster-1"]).toMatchObject({ error: "denied", loading: false, connectionId: "c-db0", clusterId: "cluster-1" })
    })
  })

  describe("selectors", () => {
    it("default to not running and not loading for an unknown key", () => {
      const root = { monitor: initialState } as never
      expect(selectMonitorRunning("x")(root)).toBe(false)
      expect(selectMonitorLoading("x")(root)).toBe(false)
      expect(selectClusterMonitorRunning("x")(root)).toBe(false)
      expect(selectClusterMonitorLoading("x")(root)).toBe(false)
      expect(selectClusterMonitorNodeErrors("x")(root)).toEqual([])
    })

    it("return the same array for the same state", () => {
      const state = monitorReducer(initialState, monitorFulfilled({ connectionId: "c-db0", clusterId: "cluster-1", parsedResponse: running() }))
      const root = { monitor: state } as never
      expect(selectRunningMonitorConnections(root)).toBe(selectRunningMonitorConnections(root))
    })
  })
})

describe("monitorSlice: one shared run for each collector", () => {
  const shared = {
    monitorRunning: true, checkAt: 5, startedAt: 10, startedBy: "alice", stoppedAt: 3, stoppedBy: "bob",
    nodes: [{ nodeId: "10.0.0.1-7001", lastRunAt: 9, error: null }, { nodeId: "10.0.0.2-7002", lastRunAt: null, error: "timed out" }],
  }

  it("keeps one entry for each cluster, with who started and who stopped it", () => {
    const state = monitorReducer(undefined, monitorFulfilled({ connectionId: "c-7001-db0", clusterId: "prod", parsedResponse: shared }))
    expect(Object.keys(state)).toEqual(["prod"])
    expect(state.prod).toMatchObject({
      monitorRunning: true, startedAt: 10, startedBy: "alice", stoppedAt: 3, stoppedBy: "bob", connectionId: "c-7001-db0", clusterId: "prod",
    })
    const root = { monitor: state } as never
    expect(selectClusterMonitorRunning("prod")(root)).toBe(true)
    expect(selectClusterMonitorNodeErrors("prod")(root)).toEqual([{ nodeId: "10.0.0.2-7002", error: "timed out" }])
    expect(selectRunningMonitorConnections(root)).toEqual([
      expect.objectContaining({ clusterId: "prod", connectionId: "c-7001-db0", startedBy: "alice" }),
    ])
  })

  it("keeps a standalone run under the db-less nodeId", () => {
    const state = monitorReducer(undefined, monitorFulfilled({ connectionId: "h-6379-db2", nodeId: "h-6379", parsedResponse: shared }))
    expect(Object.keys(state)).toEqual(["h-6379"])
    expect(selectMonitorRunning("h-6379")({ monitor: state } as never)).toBe(true)
  })

  it("does not change Object.prototype for a clusterId of __proto__", () => {
    const state = monitorReducer(undefined, monitorFulfilled({ connectionId: "c", clusterId: "__proto__", parsedResponse: shared }))
    expect(Object.hasOwn(state, "__proto__")).toBe(true)
    expect(({} as Record<string, unknown>).monitorRunning).toBeUndefined()
  })
})
