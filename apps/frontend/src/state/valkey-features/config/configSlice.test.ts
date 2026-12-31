import { describe, it, expect } from "vitest"
import configReducer, {
  setConfig,
  collectorSettingsFulfilled,
  collectorSettingsError,
  selectConfig
} from "./configSlice"

describe("configSlice", () => {
  const initialState = Object.create(null)

  describe("setConfig (seed on connect)", () => {
    it("keys standalone config by the db-less nodeId", () => {
      const state = configReducer(
        initialState,
        setConfig({
          connectionId: "host-6379-db0",
          connectionDetails: {},
        }),
      )

      // Seeded under the db-less nodeId, not the db-suffixed connectionId.
      expect(state["host-6379"]).toBeDefined()
      expect(state["host-6379-db0"]).toBeUndefined()
    })

    it("collapses two connections to the same node on different dbs into one entry", () => {
      const afterDb0 = configReducer(
        initialState,
        setConfig({ connectionId: "host-6379-db0", connectionDetails: {} }),
      )
      const afterDb1 = configReducer(
        afterDb0,
        setConfig({ connectionId: "host-6379-db1", connectionDetails: {} }),
      )

      expect(Object.keys(afterDb1)).toEqual(["host-6379"])
    })

    it("keys cluster config by clusterId (nested in connectionDetails)", () => {
      const state = configReducer(
        initialState,
        setConfig({
          connectionId: "node-1-db0",
          connectionDetails: { clusterId: "cluster-1" },
        }),
      )

      // Seeded under clusterId, NOT the db-suffixed connectionId.
      expect(state["cluster-1"]).toBeDefined()
      expect(state["node-1-db0"]).toBeUndefined()
    })

    it("seeds an empty entry, with no settings before the collector replies", () => {
      const state = configReducer(
        initialState,
        setConfig({ connectionId: "host-6379-db0", connectionDetails: {} }),
      )
      expect(state["host-6379"]).toEqual({})
    })

    it("does not copy connection details into config state", () => {
      const state = configReducer(
        initialState,
        setConfig({
          connectionId: "host-6379-db0",
          connectionDetails: { keyEvictionPolicy: "allkeys-lfu", clusterSlotStatsEnabled: true },
        }),
      )

      const entry = state["host-6379"]
      expect(entry).not.toHaveProperty("keyEvictionPolicy")
      expect(entry).not.toHaveProperty("clusterSlotStatsEnabled")
    })
  })

  describe("collectorSettingsFulfilled (read-only settings)", () => {
    it("keeps the MONITOR settings of a cluster under its clusterId, and drops other fields", () => {
      const state = configReducer(initialState, collectorSettingsFulfilled({
        connectionId: "node-1-db0", clusterId: "cluster-1",
        settings: {
          monitoringDuration: 1, monitoringInterval: 2, maxCommandsPerRun: 3, cutoffFrequency: 4, maxRunMs: 60000, data_retention_mb: 5,
        } as never,
      }))
      expect(state["cluster-1"].monitoring).toEqual({
        monitoringDuration: 1, monitoringInterval: 2, maxCommandsPerRun: 3, cutoffFrequency: 4, maxRunMs: 60000,
      })
    })

    it("keeps standalone settings under the db-less nodeId", () => {
      const state = configReducer(initialState, collectorSettingsFulfilled({
        connectionId: "host-6379-db2", nodeId: "host-6379", settings: { monitoringDuration: 9 },
      }))
      expect(state["host-6379"].monitoring).toEqual({ monitoringDuration: 9 })
    })

    it("keeps the error of a failed read", () => {
      const state = configReducer(initialState, collectorSettingsError({ connectionId: "c-db0", clusterId: "cluster-1", error: "denied" }))
      expect(state["cluster-1"].errorMessage).toBe("denied")
    })

    it("keeps a clusterId such as __proto__ as data", () => {
      const state = configReducer(initialState, collectorSettingsFulfilled({
        connectionId: "c-db0", clusterId: "__proto__", settings: { monitoringDuration: 1 },
      }))
      expect(Object.hasOwn(state, "__proto__")).toBe(true)
      expect(({} as Record<string, unknown>).monitoring).toBeUndefined()
    })
  })

  describe("selectConfig", () => {
    it("reads the cluster entry via clusterId", () => {
      const seeded = configReducer(
        initialState,
        setConfig({ connectionId: "node-1-db0", connectionDetails: { clusterId: "cluster-1" } }),
      )
      const rootState = { config: seeded } as never
      expect(selectConfig("cluster-1")(rootState)).toBeDefined()
    })

    it("reads the standalone entry via nodeId", () => {
      const seeded = configReducer(
        initialState,
        setConfig({ connectionId: "host-6379-db0", connectionDetails: {} }),
      )
      const rootState = { config: seeded } as never
      expect(selectConfig("host-6379")(rootState)).toBeDefined()
    })
  })
})
