import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { render } from "@testing-library/react"
import { Provider } from "react-redux"
import { MemoryRouter } from "react-router"
import { configureStore, type PayloadAction } from "@reduxjs/toolkit"
import { CONNECTED, CONNECTING, DISCONNECTED, NOT_CONNECTED, RECONNECTING, VALKEY } from "@common/src/constants"
import { WebSocketReconnect } from "./WebSocketReconnect"
import { mockWebSocketState } from "@/test/utils/mocks"
import history from "@/history"
import { rxjsMiddleware, action$ } from "@/state/middleware/rxjsMiddleware/rxjsMiddleware"
import { restoreRouteEpic, restoreRouteRequested } from "@/state/epics/restoreRouteEpic"
import wsConnectionReducer from "@/state/wsconnection/wsConnectionSlice"
import valkeyConnectionReducer, {
  clusterConnectFulfilled,
  connectPending,
  connectRejected
} from "@/state/valkey-features/connection/connectionSlice"

const mockNavigate = vi.fn()
vi.mock("react-router", async () => {
  const actual = await vi.importActual("react-router")
  return { ...actual, useNavigate: () => mockNavigate }
})

const OLD = "1".repeat(40)
const NEW = "2".repeat(40)
const CONN = "h-7001-db0"
const PATH = `/${OLD}/${CONN}/dashboard`

const details = { host: "h", port: "7001", tls: false, verifyTlsCertificate: false, endpointType: "node" as const, db: 0 }

const makeStore = (connections: Record<string, unknown> = {}) => configureStore({
  reducer: { websocket: wsConnectionReducer, [VALKEY.CONNECTION.name]: valkeyConnectionReducer },
  preloadedState: ({
    websocket: mockWebSocketState({ status: CONNECTED }),
    [VALKEY.CONNECTION.name]: { connections },
  }) as unknown as undefined,
  middleware: (getDefault) => getDefault({ thunk: false, serializableCheck: false }).concat(rxjsMiddleware),
})

describe("WebSocketReconnect", () => {
  const dispatched: PayloadAction[] = []
  let sub: { unsubscribe: () => void }

  beforeEach(() => {
    mockNavigate.mockClear()
    sessionStorage.clear()
    dispatched.length = 0
    sub = action$.subscribe((a) => dispatched.push(a))
  })

  afterEach(() => sub.unsubscribe())

  const renderReconnect = (store = makeStore()) => render(
    <Provider store={store}>
      <MemoryRouter><WebSocketReconnect /></MemoryRouter>
    </Provider>,
  )

  it("navigates at once to a stored path with no cluster segment", () => {
    sessionStorage.setItem("previousLocation", "/h-6379-db0/dashboard")
    renderReconnect()
    expect(mockNavigate).toHaveBeenCalledWith("/h-6379-db0/dashboard", { replace: true })
    expect(sessionStorage.getItem("previousLocation")).toBeNull()
  })

  it("goes to /connect when no path is stored", () => {
    renderReconnect()
    expect(mockNavigate).toHaveBeenCalledWith("/connect", { replace: true })
  })

  it("does not navigate to a stored path with a cluster segment, and asks the epic to restore it", () => {
    sessionStorage.setItem("previousLocation", PATH)
    renderReconnect()
    expect(mockNavigate).not.toHaveBeenCalled()
    expect(dispatched.filter((a) => a.type === restoreRouteRequested.type).map((a) => a.payload))
      .toEqual([{ path: PATH }])
    // The epic removes the saved route when the restore ends, so a second drop of the WebSocket keeps it.
    expect(sessionStorage.getItem("previousLocation")).toBe(PATH)
  })
})

describe("restoreRouteEpic", () => {
  let sub: { unsubscribe: () => void }
  const navigate = vi.fn()

  beforeEach(() => {
    vi.useFakeTimers()
    navigate.mockClear()
    history.navigate = navigate as never
    history.location = { pathname: "/reconnect" } as never
    history.refreshedFrom = null
    sessionStorage.setItem("previousLocation", PATH)
  })

  afterEach(() => {
    sub?.unsubscribe()
    vi.useRealTimers()
    history.refreshedFrom = null
    sessionStorage.clear()
  })

  const start = (connections: Record<string, unknown>) => {
    const store = makeStore(connections)
    sub = restoreRouteEpic(store).subscribe()
    return store
  }

  const resumable = {
    status: RECONNECTING,
    connectionDetails: { ...details, password: "" },
    connectionHistory: [{ timestamp: 1, event: CONNECTED }],
  }

  it("keeps the path for the connect reply, and goes nowhere while it waits", () => {
    const store = start({ [CONN]: resumable })
    store.dispatch(restoreRouteRequested({ path: PATH }))
    expect(history.refreshedFrom).toBe(PATH)
    vi.advanceTimersByTime(9_999)
    expect(navigate).not.toHaveBeenCalled()
    expect(sessionStorage.getItem("previousLocation")).toBe(PATH)
  })

  it("stops waiting when the connect reply arrives", () => {
    const store = start({ [CONN]: resumable })
    store.dispatch(restoreRouteRequested({ path: PATH }))
    store.dispatch(connectPending({ connectionId: CONN, connectionDetails: details, autoConnect: true }))
    store.dispatch(clusterConnectFulfilled({ connectionId: CONN, connectionDetails: { clusterId: NEW } }))
    vi.advanceTimersByTime(10_000)
    expect(navigate).not.toHaveBeenCalledWith("/connect", { replace: true })
    expect(sessionStorage.getItem("previousLocation")).toBeNull()
  })

  it("goes to /connect when no connect reply comes in 10 s", () => {
    const store = start({ [CONN]: resumable })
    store.dispatch(restoreRouteRequested({ path: PATH }))
    vi.advanceTimersByTime(10_000)
    expect(navigate).toHaveBeenCalledWith("/connect", { replace: true })
    expect(history.refreshedFrom).toBeNull()
    expect(sessionStorage.getItem("previousLocation")).toBeNull()
  })

  it("does not leave a page that the user opened while it waits, and stops the restore at the timeout", () => {
    const store = start({ [CONN]: resumable })
    store.dispatch(restoreRouteRequested({ path: PATH }))
    history.location = { pathname: "/settings" } as never
    vi.advanceTimersByTime(10_000)
    expect(navigate).not.toHaveBeenCalled()
    expect(history.refreshedFrom).toBeNull()
    expect(sessionStorage.getItem("previousLocation")).toBeNull()
  })

  it("keeps waiting when the WebSocket drops again, and restores the route on the next request", () => {
    const store = start({ [CONN]: resumable })
    store.dispatch(restoreRouteRequested({ path: PATH }))
    vi.advanceTimersByTime(6_000)
    store.dispatch(restoreRouteRequested({ path: PATH }))
    vi.advanceTimersByTime(6_000)
    expect(navigate).not.toHaveBeenCalled()
    expect(history.refreshedFrom).toBe(PATH)
    expect(sessionStorage.getItem("previousLocation")).toBe(PATH)
  })

  it("waits for a connection that is connecting, for example after the auto-reconnect timer", () => {
    const store = start({ [CONN]: { ...resumable, status: CONNECTING } })
    store.dispatch(restoreRouteRequested({ path: PATH }))
    expect(navigate).not.toHaveBeenCalled()
    expect(history.refreshedFrom).toBe(PATH)
    store.dispatch(clusterConnectFulfilled({ connectionId: CONN, connectionDetails: { clusterId: NEW } }))
    vi.advanceTimersByTime(10_000)
    expect(navigate).not.toHaveBeenCalledWith("/connect", { replace: true })
  })

  it("goes to /connect when the connection gets connectRejected", () => {
    const store = start({ [CONN]: resumable })
    store.dispatch(restoreRouteRequested({ path: PATH }))
    store.dispatch(connectRejected({ connectionId: CONN, errorMessage: "Enter the password to reconnect.", requiresAuth: true }))
    expect(navigate).toHaveBeenCalledWith("/connect", { replace: true })
    expect(history.refreshedFrom).toBeNull()
  })

  it("goes to /connect at once when the connection does not auto-connect", () => {
    const store = start({
      [CONN]: { status: NOT_CONNECTED, connectionDetails: { ...details }, connectionHistory: [], userDisconnected: true },
    })
    store.dispatch(restoreRouteRequested({ path: PATH }))
    expect(navigate).toHaveBeenCalledWith("/connect", { replace: true })
    expect(sessionStorage.getItem("previousLocation")).toBeNull()
  })

  it("waits for a broken passwordless connection, which autoReconnectEpic reconnects", () => {
    const store = start({
      [CONN]: {
        status: DISCONNECTED,
        connectionDetails: { ...details, password: "" },
        connectionHistory: [{ timestamp: 1, event: CONNECTED }],
      },
    })
    store.dispatch(restoreRouteRequested({ path: PATH }))
    expect(navigate).not.toHaveBeenCalled()
    expect(history.refreshedFrom).toBe(PATH)
  })

  it("goes to /connect at once for a broken web connection with no stored password, which does not reconnect", () => {
    const store = start({
      [CONN]: { status: DISCONNECTED, connectionDetails: { ...details }, connectionHistory: [{ timestamp: 1, event: CONNECTED }] },
    })
    store.dispatch(restoreRouteRequested({ path: PATH }))
    expect(navigate).toHaveBeenCalledWith("/connect", { replace: true })
  })

  it("waits for a web connection with no stored password, which resumes and gets connectRejected", () => {
    const store = start({
      [CONN]: { status: RECONNECTING, connectionDetails: { ...details }, connectionHistory: [{ timestamp: 1, event: CONNECTED }] },
    })
    store.dispatch(restoreRouteRequested({ path: PATH }))
    expect(navigate).not.toHaveBeenCalled()
    store.dispatch(connectRejected({ connectionId: CONN, errorMessage: "Enter the password to reconnect.", requiresAuth: true }))
    expect(navigate).toHaveBeenCalledWith("/connect", { replace: true })
  })

  it("goes to /connect at once when the connection is unknown", () => {
    const store = start({})
    store.dispatch(restoreRouteRequested({ path: PATH }))
    expect(navigate).toHaveBeenCalledWith("/connect", { replace: true })
  })

  it("navigates to the current cluster id when the connection is already connected", () => {
    const store = start({ [CONN]: { status: CONNECTED, connectionDetails: { ...details, clusterId: NEW } } })
    store.dispatch(restoreRouteRequested({ path: PATH }))
    expect(navigate).toHaveBeenCalledWith(`/${NEW}/${CONN}/dashboard`, { replace: true })
    expect(sessionStorage.getItem("previousLocation")).toBeNull()
  })

  it("ignores a connectRejected for another connection", () => {
    const store = start({ [CONN]: resumable })
    store.dispatch(restoreRouteRequested({ path: PATH }))
    store.dispatch(connectRejected({ connectionId: "other-1-db0", errorMessage: "x" }))
    expect(navigate).not.toHaveBeenCalled()
  })
})
