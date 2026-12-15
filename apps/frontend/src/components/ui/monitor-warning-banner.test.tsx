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
  const running = { monitorRunning: true, checkAt: null, startedAt: Date.now() }
  store.dispatch(monitorFulfilled({ connectionId: CLUSTER_CONN, clusterId: CLUSTER_ID, nodeId: "valkey-7002-7002", parsedResponse: running }))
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
