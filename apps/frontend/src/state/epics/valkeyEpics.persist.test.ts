import { describe, it, expect, beforeEach, vi } from "vitest"
import { LOCAL_STORAGE } from "@common/src/constants"
import { configureStore } from "@reduxjs/toolkit"
import { merge } from "rxjs"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { connectionEpic, persistConnections, setDataEpic } from "./valkeyEpics"
import { rxjsMiddleware } from "../middleware/rxjsMiddleware/rxjsMiddleware"
import {
  clusterConnectFulfilled,
  standaloneConnectFulfilled
} from "../valkey-features/connection/connectionSlice"
import type { ConnectionState } from "@/state/valkey-features/connection/connectionSlice"

// persistConnections is the single write path to localStorage. Its security job:
// never write a password that could not be encrypted (isPasswordEncrypted === false).
describe("persistConnections", () => {
  beforeEach(() => localStorage.clear())

  const read = () => JSON.parse(localStorage.getItem(LOCAL_STORAGE.VALKEY_CONNECTIONS) ?? "{}")

  const conn = (overrides: Partial<ConnectionState>): ConnectionState => ({
    status: "NOT_CONNECTED" as ConnectionState["status"],
    errorMessage: null,
    searchableText: "",
    connectionDetails: {
      host: "h", port: "6379", tls: false, verifyTlsCertificate: false, endpointType: "node", db: 0,
      password: "secret",
    },
    ...overrides,
  })

  it("strips the password and drops the flag when the password is unencrypted", () => {
    persistConnections({ a: conn({ isPasswordEncrypted: false }) })

    const stored = read().a
    expect(stored.connectionDetails.password).toBeUndefined()
    expect("isPasswordEncrypted" in stored).toBe(false)
  })

  it("preserves an encrypted password (flag true)", () => {
    persistConnections({ a: conn({ isPasswordEncrypted: true, connectionDetails: {
      host: "h", port: "6379", tls: false, verifyTlsCertificate: false, endpointType: "node", db: 0,
      password: "ciphertext",
    } }) })

    expect(read().a.connectionDetails.password).toBe("ciphertext")
  })

  it("preserves a password when the flag is absent (existing/normal connections)", () => {
    persistConnections({ a: conn({}) })
    expect(read().a.connectionDetails.password).toBe("secret")
  })

  it("only strips the flagged connection, leaving others intact", () => {
    persistConnections({
      bad: conn({ isPasswordEncrypted: false }),
      good: conn({ isPasswordEncrypted: true, connectionDetails: {
        host: "g", port: "6379", tls: false, verifyTlsCertificate: false, endpointType: "node", db: 0,
        password: "keepme",
      } }),
    })

    const stored = read()
    expect(stored.bad.connectionDetails.password).toBeUndefined()
    expect(stored.good.connectionDetails.password).toBe("keepme")
  })

  it.each([
    standaloneConnectFulfilled({ connectionId: "deleted", connectionDetails: conn({}).connectionDetails }),
    clusterConnectFulfilled({ connectionId: "deleted", connectionDetails: { clusterId: "cluster-1" } }),
  ])("ignores a late $type after the connection was deleted", (completion) => {
    persistConnections({ kept: conn({}) })
    const store = configureStore({
      reducer: { valkeyConnection: () => ({ connections: {} }) },
      middleware: (getDefaultMiddleware) => getDefaultMiddleware().concat(rxjsMiddleware),
    })
    const error = vi.fn()
    const subscription = merge(connectionEpic(store), setDataEpic(store)).subscribe({ error })
    try {
      store.dispatch(completion)

      expect(Object.keys(read())).toEqual(["kept"])
      expect(error).not.toHaveBeenCalled()
    } finally {
      subscription.unsubscribe()
    }
  })
})

describe("withClusterId", () => {
  const OLD = "1".repeat(40)
  const NEW = "2".repeat(40)

  it("replaces the cluster segment of a restored route with the cluster id from the connect reply", async () => {
    const { withClusterId } = await import("@/history")
    expect(withClusterId(`/${OLD}/conn-db0/dashboard`, "conn-db0", NEW)).toBe(`/${NEW}/conn-db0/dashboard`)
    expect(withClusterId(`/${OLD}/conn-db0/cluster-topology`, "conn-db0", NEW)).toBe(`/${NEW}/conn-db0/cluster-topology`)
  })

  it("keeps a route with no cluster segment, or one for another connection", async () => {
    const { withClusterId } = await import("@/history")
    expect(withClusterId("/conn-db0/dashboard", "conn-db0", NEW)).toBe("/conn-db0/dashboard")
    expect(withClusterId(`/${OLD}/other-db0/dashboard`, "conn-db0", NEW)).toBe(`/${OLD}/other-db0/dashboard`)
  })

  it("keeps the route when the reply has no cluster id", async () => {
    const { withClusterId } = await import("@/history")
    expect(withClusterId(`/${OLD}/conn-db0/dashboard`, "conn-db0", undefined)).toBe(`/${OLD}/conn-db0/dashboard`)
  })
})

describe("setDataEpic restored routes", () => {
  const OLD = "1".repeat(40)
  const NEW = "2".repeat(40)
  const CONN = "h-7001-db0"

  it("navigates /OLD/conn/dashboard to /NEW/conn/dashboard when the connect reply has clusterId NEW", async () => {
    const { configureStore } = await import("@reduxjs/toolkit")
    const { VALKEY } = await import("@common/src/constants")
    const { rxjsMiddleware } = await import("@/state/middleware/rxjsMiddleware/rxjsMiddleware")
    const reducer = (await import("@/state/valkey-features/connection/connectionSlice")).default
    const { connectPending, clusterConnectFulfilled } = await import("@/state/valkey-features/connection/connectionSlice")
    const wsEpics = await import("./wsEpics")
    vi.spyOn(wsEpics, "getSocket").mockReturnValue({ next: () => {} } as never)
    const history = (await import("@/history")).default
    const navigate = vi.fn()
    history.navigate = navigate as never
    history.refreshedFrom = `/${OLD}/${CONN}/dashboard`
    const { setDataEpic } = await import("./valkeyEpics")

    const store = configureStore({
      reducer: { [VALKEY.CONNECTION.name]: reducer, config: (s = {}) => s },
      middleware: (d) => d({ thunk: false, serializableCheck: false }).concat(rxjsMiddleware),
    })
    const sub = setDataEpic(store).subscribe()
    const details = { host: "h", port: "7001", tls: false, verifyTlsCertificate: false, endpointType: "node" as const, db: 0 }
    store.dispatch(connectPending({ connectionId: CONN, connectionDetails: details, autoConnect: true }))
    store.dispatch(clusterConnectFulfilled({ connectionId: CONN, connectionDetails: { clusterId: NEW } }))
    sub.unsubscribe()

    expect(navigate).toHaveBeenCalledWith(`/${NEW}/${CONN}/dashboard`, { replace: true })
    expect(history.refreshedFrom).toBeNull()
  })
})
