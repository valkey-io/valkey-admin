import { describe, it, expect, afterEach } from "vitest"
import { configureStore } from "@reduxjs/toolkit"
import reducer, { addCluster, updateClusterInfo, removeCluster, setClusterData } from "./clusterSlice"
import { groupConnectionsByCluster } from "./groupConnectionsByCluster"
import type { ConnectionState } from "@/state/valkey-features/connection/connectionSlice"

const node = { host: "h", port: 7001, tls: false, verifyTlsCertificate: false, replicas: [] }
const makeStore = () => configureStore({ reducer: { valkeyCluster: reducer } })

// Keys that a hostile node could report as a cluster id.
const PROTOTYPE_KEYS = ["__proto__", "constructor", "prototype", "toString", "hasOwnProperty"]

describe("clusterSlice with cluster ids from the server", () => {
  afterEach(() => {
    // A failed test must not leave a polluted prototype for the next test.
    for (const key of ["clusterNodes", "data", "utilization", "searchableText", "topologyError"]) {
      delete (Object.prototype as Record<string, unknown>)[key]
    }
  })

  for (const clusterId of PROTOTYPE_KEYS) {
    it(`addCluster with ${clusterId} keeps the cluster as an own entry and does not change Object.prototype`, () => {
      const store = makeStore()
      store.dispatch(addCluster({ clusterId, clusterNodes: { "h-7001": node } }))

      const clusters = store.getState().valkeyCluster.clusters
      expect(Object.hasOwn(clusters, clusterId)).toBe(true)
      expect(clusters[clusterId].clusterNodes).toEqual({ "h-7001": node })
      expect(Object.hasOwn(Object.prototype, "clusterNodes")).toBe(false)
      expect(({} as Record<string, unknown>).clusterNodes).toBeUndefined()
    })

    it(`setClusterData, updateClusterInfo and removeCluster with ${clusterId} do not throw`, () => {
      const store = makeStore()
      store.dispatch(addCluster({ clusterId, clusterNodes: { "h-7001": node } }))
      expect(() => store.dispatch(setClusterData({
        clusterId,
        info: { "h:7001": { Server: { uptime_in_days: "1" } } },
        utilization: {},
      }))).not.toThrow()
      expect(store.getState().valkeyCluster.clusters[clusterId].data["h:7001"].uptime_in_days).toBe("1")
      store.dispatch(updateClusterInfo({ clusterId, clusterNodes: {} }))
      expect(store.getState().valkeyCluster.clusters[clusterId].clusterNodes).toEqual({})
      store.dispatch(removeCluster({ clusterId }))
      expect(Object.hasOwn(store.getState().valkeyCluster.clusters, clusterId)).toBe(false)
      expect(Object.hasOwn(Object.prototype, "data")).toBe(false)
    })
  }

  it("setClusterData for a cluster that was never added does nothing", () => {
    const store = makeStore()
    store.dispatch(setClusterData({ clusterId: "toString", info: {}, utilization: {} }))
    expect(Object.keys(store.getState().valkeyCluster.clusters)).toEqual([])
  })
})

describe("groupConnectionsByCluster", () => {
  const conn = (clusterId?: string): ConnectionState => ({
    status: "NOT_CONNECTED",
    errorMessage: null,
    connectionDetails: {
      host: "h", port: "7001", tls: false, verifyTlsCertificate: false, endpointType: "node", db: 0,
      ...(clusterId && { clusterId }),
    },
    connectionHistory: [{ timestamp: 1, event: "Connected" }],
  } as unknown as ConnectionState)

  for (const clusterId of PROTOTYPE_KEYS) {
    it(`groups a saved connection with the cluster id ${clusterId} with no error`, () => {
      const { clusterGroups, standaloneConnections } = groupConnectionsByCluster([
        ["a-db0", conn(clusterId)],
        ["b-db0", conn(clusterId)],
        ["s-db0", conn()],
      ])
      expect(Object.hasOwn(clusterGroups, clusterId)).toBe(true)
      expect(clusterGroups[clusterId].map(({ connectionId }) => connectionId)).toEqual(["a-db0", "b-db0"])
      expect(Object.entries(clusterGroups).map(([id]) => id)).toEqual([clusterId])
      expect(standaloneConnections.map(({ connectionId }) => connectionId)).toEqual(["s-db0"])
      expect(Object.hasOwn(Object.prototype, "0")).toBe(false)
    })
  }

  it("keeps the order of the input in each group", () => {
    const { clusterGroups } = groupConnectionsByCluster([
      ["x-db0", conn("c1")],
      ["y-db0", conn("c2")],
      ["z-db0", conn("c1")],
    ])
    expect(Object.keys(clusterGroups)).toEqual(["c1", "c2"])
    expect(clusterGroups.c1.map(({ connectionId }) => connectionId)).toEqual(["x-db0", "z-db0"])
  })
})
