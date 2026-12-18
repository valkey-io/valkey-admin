import { describe, it, expect } from "vitest"
import { render, screen, fireEvent } from "@testing-library/react"
import { Provider } from "react-redux"
import { MemoryRouter } from "react-router"
import { configureStore, type PayloadAction } from "@reduxjs/toolkit"
import { CONNECTED, MONITOR_ACTION, VALKEY } from "@common/src/constants"
import { MonitorWarningBanner } from "./monitor-warning-banner"
import valkeyConnectionReducer from "@/state/valkey-features/connection/connectionSlice"
import monitorReducer, { monitorFulfilled } from "@/state/valkey-features/monitor/monitorSlice"
import configReducer from "@/state/valkey-features/config/configSlice"

const CLUSTER_ID = "~k3x9a0bq"
const CLUSTER_CONN = "valkey-7001-7001-db1"
const STANDALONE_CONN = "valkey-standalone-6379-db2"

const setup = () => {
  const store = configureStore({
    reducer: {
      [VALKEY.CONNECTION.name]: valkeyConnectionReducer,
      [VALKEY.MONITOR.name]: monitorReducer,
      [VALKEY.CONFIG.name]: configReducer,
    },
    preloadedState: ({
      [VALKEY.CONNECTION.name]: {
        connections: {
          [CLUSTER_CONN]: { status: CONNECTED, connectionDetails: { clusterId: CLUSTER_ID } },
          [STANDALONE_CONN]: { status: CONNECTED, connectionDetails: {} },
        },
      },
    }) as unknown as undefined,
    middleware: (getDefault) => getDefault({ thunk: false, serializableCheck: false }),
  })
  const running = { monitorRunning: true, checkAt: null, startedAt: Date.now(), startedBy: "alice", stoppedAt: null, stoppedBy: null }
  store.dispatch(monitorFulfilled({ connectionId: CLUSTER_CONN, clusterId: CLUSTER_ID, parsedResponse: running }))
  store.dispatch(monitorFulfilled({ connectionId: STANDALONE_CONN, nodeId: "valkey-standalone-6379", parsedResponse: running }))
  const dispatched: PayloadAction<Record<string, unknown>>[] = []
  const original = store.dispatch
  store.dispatch = ((a: PayloadAction<Record<string, unknown>>) => { dispatched.push(a); return original(a as never) }) as typeof store.dispatch
  render(<Provider store={store}><MemoryRouter><MonitorWarningBanner /></MemoryRouter></Provider>)
  return { dispatched }
}

const stops = (dispatched: PayloadAction<Record<string, unknown>>[]) =>
  dispatched.filter((a) => a.type === VALKEY.MONITOR.monitorRequested && a.payload.monitorAction === MONITOR_ACTION.STOP)

describe("MonitorWarningBanner", () => {
  it("stops a cluster row and a standalone row with the connectionId from the monitor reply", () => {
    const { dispatched } = setup()
    const [clusterStop, standaloneStop] = screen.getAllByRole("button", { name: "Stop" })
    fireEvent.click(clusterStop)
    fireEvent.click(standaloneStop)
    expect(stops(dispatched).map((a) => a.payload)).toEqual([
      { connectionId: CLUSTER_CONN, clusterId: CLUSTER_ID, monitorAction: MONITOR_ACTION.STOP },
      { connectionId: STANDALONE_CONN, monitorAction: MONITOR_ACTION.STOP },
    ])
  })

  it("opens the settings with the connectionId from the monitor reply, and the modal sends it", () => {
    const { dispatched } = setup()
    fireEvent.click(screen.getAllByRole("button", { name: "Monitor settings" })[0])
    fireEvent.click(screen.getByRole("button", { name: /stop|cancel/i }))
    const sent = stops(dispatched).map((a) => a.payload.connectionId)
    expect(sent).toEqual([CLUSTER_CONN])
  })
})

describe("MonitorWarningBanner shared run", () => {
  it("shows who started the run", () => {
    setup()
    expect(screen.getAllByText(/Started by alice/).length).toBe(2)
  })

  it("shows the last stop of a stopped run", () => {
    const store = configureStore({
      reducer: { [VALKEY.CONNECTION.name]: valkeyConnectionReducer, [VALKEY.MONITOR.name]: monitorReducer, [VALKEY.CONFIG.name]: configReducer },
      middleware: (getDefault) => getDefault({ thunk: false, serializableCheck: false }),
    })
    const at = Date.UTC(2026, 0, 2, 3, 4, 5)
    store.dispatch(monitorFulfilled({
      connectionId: CLUSTER_CONN, clusterId: CLUSTER_ID,
      parsedResponse: { monitorRunning: true, checkAt: null, startedAt: at, startedBy: "alice", stoppedAt: at - 1000, stoppedBy: "bob" },
    }))
    render(<Provider store={store}><MemoryRouter><MonitorWarningBanner /></MemoryRouter></Provider>)
    expect(screen.getByText(/Last stopped by bob/)).toBeTruthy()
  })

  it("shows when the run stops by itself, and a stop at the maximum run time", () => {
    const store = configureStore({
      reducer: { [VALKEY.CONNECTION.name]: valkeyConnectionReducer, [VALKEY.MONITOR.name]: monitorReducer, [VALKEY.CONFIG.name]: configReducer },
      middleware: (getDefault) => getDefault({ thunk: false, serializableCheck: false }),
    })
    const at = Date.UTC(2026, 0, 2, 3, 4, 5)
    store.dispatch(monitorFulfilled({
      connectionId: CLUSTER_CONN, clusterId: CLUSTER_ID,
      parsedResponse: {
        monitorRunning: true, checkAt: null, startedAt: at, startedBy: "alice", willStopAt: at + 900_000,
        stoppedAt: at - 1000, stoppedBy: null, stopReason: "maxRunMs",
      },
    }))
    render(<Provider store={store}><MemoryRouter><MonitorWarningBanner /></MemoryRouter></Provider>)
    expect(screen.getByText(/Stops by itself at/)).toBeTruthy()
    expect(screen.getByText(/stopped at its maximum run time/)).toBeTruthy()
    expect(screen.queryByText(/Last stopped by/)).toBeNull()
  })
})
