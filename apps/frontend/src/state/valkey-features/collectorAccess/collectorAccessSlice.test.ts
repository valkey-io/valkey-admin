import { describe, it, expect } from "vitest"
import { VALKEY } from "@common/src/constants"
import reducer, {
  collectorAccessFulfilled,
  collectorAccessReleased,
  collectorAccessRequested,
  selectFeatureAccess,
  type FeatureAccess
} from "./collectorAccessSlice"

const CONN = "valkey-7001-7001-db0"
const NODE = "valkey-7002-7002"

const reply = (features: Record<string, FeatureAccess>, extra = {}) => collectorAccessFulfilled({
  connectionId: CONN, clusterId: "prod", page: "nodeDashboard", nodeId: NODE, user: "alice", recheckMs: 30000, checkedAt: 1, features,
  ...extra,
})

const stateOf = (state: ReturnType<typeof reducer>) => ({ [VALKEY.COLLECTOR_ACCESS.name]: state })

describe("collectorAccessSlice", () => {
  it("uses the action names of common/src/constants.ts", () => {
    expect(collectorAccessRequested.type).toBe(VALKEY.COLLECTOR_ACCESS.collectorAccessRequested)
    expect(collectorAccessFulfilled.type).toBe(VALKEY.COLLECTOR_ACCESS.collectorAccessFulfilled)
    expect(collectorAccessReleased.type).toBe(VALKEY.COLLECTOR_ACCESS.collectorAccessReleased)
  })

  it("keeps the features of a page by connection, page and node", () => {
    const state = reducer(undefined, reply({ nodeDashboard: { state: "allowed" }, dashboard: { state: "denied", reason: "no" } }))
    const access = selectFeatureAccess({ connectionId: CONN, page: "nodeDashboard", nodeId: NODE, feature: "dashboard" })(stateOf(state))
    expect(access).toMatchObject({ state: "denied", reason: "no", user: "alice", recheckMs: 30000 })
    expect(selectFeatureAccess({ connectionId: CONN, page: "nodeDashboard", nodeId: "other", feature: "dashboard" })(stateOf(state)))
      .toBeUndefined()
  })

  it("keeps a connectionId such as __proto__ as data", () => {
    const state = reducer(undefined, reply({ nodeDashboard: { state: "allowed" } }, { connectionId: "__proto__" }))
    expect(selectFeatureAccess({ connectionId: "__proto__", page: "nodeDashboard", nodeId: NODE, feature: "nodeDashboard" })(stateOf(state)))
      .toMatchObject({ state: "allowed" })
    expect(({} as Record<string, unknown>).nodeDashboard).toBeUndefined()
  })

  it("drops the page on collectorAccessReleased", () => {
    let state = reducer(undefined, reply({ nodeDashboard: { state: "allowed" } }))
    state = reducer(state, collectorAccessReleased({ connectionId: CONN, page: "nodeDashboard", nodeId: NODE }))
    expect(selectFeatureAccess({ connectionId: CONN, page: "nodeDashboard", nodeId: NODE, feature: "nodeDashboard" })(stateOf(state)))
      .toBeUndefined()
  })
})
