import { describe, it, expect } from "vitest"
import { render, screen, fireEvent } from "@testing-library/react"
import { Provider } from "react-redux"
import { configureStore, type PayloadAction } from "@reduxjs/toolkit"
import { MONITOR_ACTION, VALKEY } from "@common/src/constants"
import { HotKeysParamsModal } from "./hot-keys-params-modal"
import monitorReducer from "@/state/valkey-features/monitor/monitorSlice"
import configReducer, { collectorSettingsFulfilled } from "@/state/valkey-features/config/configSlice"

const setup = () => {
  const store = configureStore({
    reducer: { [VALKEY.MONITOR.name]: monitorReducer, [VALKEY.CONFIG.name]: configReducer },
    middleware: (getDefault) => getDefault({ thunk: false, serializableCheck: false }),
  })
  store.dispatch(collectorSettingsFulfilled({
    connectionId: "c-7001-db0", clusterId: "prod",
    settings: { monitoringDuration: 12000, monitoringInterval: 34000, maxCommandsPerRun: 5600, cutoffFrequency: 78, maxRunMs: 900000 },
  }))
  const dispatched: PayloadAction<Record<string, unknown>>[] = []
  const original = store.dispatch
  store.dispatch = ((a: PayloadAction<Record<string, unknown>>) => { dispatched.push(a); return original(a as never) }) as typeof store.dispatch
  render(<Provider store={store}><HotKeysParamsModal clusterId="prod" connectionId="c-7001-db0" onClose={() => {}} open /></Provider>)
  return { dispatched }
}

describe("HotKeysParamsModal", () => {
  it("shows the MONITOR settings as read-only text, with no inputs", () => {
    setup()
    expect(screen.queryAllByRole("spinbutton")).toHaveLength(0)
    expect(screen.queryAllByRole("textbox")).toHaveLength(0)
    for (const value of ["12", "34", "5,600", "78"]) expect(screen.getByText(new RegExp(`\\b${value}\\b`))).toBeTruthy()
    expect(screen.getByText("Max Run Time")).toBeTruthy()
    expect(screen.getByText("15m 00s")).toBeTruthy()
    expect(screen.getByText(/Set in the collector file by the operator/)).toBeTruthy()
  })

  it("asks for the settings when it opens", () => {
    const { dispatched } = setup()
    expect(dispatched.some((a) => a.type === VALKEY.CONFIG.collectorSettingsRequested)).toBe(true)
  })

  it("starts only the shared MONITOR run", () => {
    const { dispatched } = setup()
    fireEvent.click(screen.getByRole("button", { name: "Start" }))
    const sent = dispatched.filter((a) => a.type !== VALKEY.CONFIG.collectorSettingsRequested)
    expect(sent.map((a) => a.type)).toEqual([VALKEY.MONITOR.monitorRequested])
    expect(sent[0].payload).toEqual({ connectionId: "c-7001-db0", clusterId: "prod", monitorAction: MONITOR_ACTION.START })
  })
})
