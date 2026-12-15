import { describe, it, expect, vi, beforeEach } from "vitest"
import { render, screen, fireEvent } from "@testing-library/react"
import { Provider } from "react-redux"
import { MemoryRouter, Route, Routes } from "react-router"
import { configureStore } from "@reduxjs/toolkit"
import { CONNECTED, VALKEY } from "@common/src/constants"
import { AppHeader } from "./app-header"
import valkeyConnectionReducer from "@/state/valkey-features/connection/connectionSlice"
import clusterReducer from "@/state/valkey-features/cluster/clusterSlice"

const mockNavigate = vi.fn()
vi.mock("react-router", async () => {
  const actual = await vi.importActual("react-router")
  return { ...actual, useNavigate: () => mockNavigate }
})

const CLUSTER_ID = "~k3x9a0bq"
const CONN = "valkey-7001-7001-db0"

const makeStore = () => configureStore({
  reducer: { [VALKEY.CONNECTION.name]: valkeyConnectionReducer, [VALKEY.CLUSTER.name]: clusterReducer },
  preloadedState: ({
    [VALKEY.CONNECTION.name]: {
      connections: { [CONN]: { status: CONNECTED, connectionDetails: { host: "valkey-7001", port: "7001", clusterId: CLUSTER_ID, db: 0 } } },
    },
    [VALKEY.CLUSTER.name]: {
      clusters: {
        [CLUSTER_ID]: {
          clusterNodes: {
            "valkey-7001-7001": { host: "valkey-7001", port: 7001, replicas: [] },
            "valkey-7002-7002": { host: "valkey-7002", port: 7002, replicas: [] },
          },
        },
      },
    },
  }) as unknown as undefined,
  middleware: (getDefault) => getDefault({ thunk: false, serializableCheck: false }),
})

const renderAt = (path: string) => render(
  <Provider store={makeStore()}>
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route element={<AppHeader icon={null} title="T" />} path="/:clusterId/:id/nodes/:nodeId/dashboard" />
        <Route element={<AppHeader icon={null} title="T" />} path="/:clusterId/:id/nodes/:nodeId/sendcommand" />
        <Route element={<AppHeader icon={null} title="T" />} path="/:clusterId/:id/browse" />
      </Routes>
    </MemoryRouter>
  </Provider>,
)

describe("AppHeader node switcher", () => {
  beforeEach(() => mockNavigate.mockClear())

  for (const page of ["dashboard", "sendcommand"]) {
    it(`shows on the node ${page} and opens the same page for the chosen node`, () => {
      renderAt(`/${CLUSTER_ID}/${CONN}/nodes/valkey-7001-7001/${page}`)
      fireEvent.click(screen.getByLabelText("Toggle dropdown"))
      fireEvent.click(screen.getByText("valkey-7002:7002"))
      expect(mockNavigate).toHaveBeenCalledWith(`/${CLUSTER_ID}/${CONN}/nodes/valkey-7002-7002/${page}`)
    })
  }

  it("does not show on a page for the whole cluster", () => {
    renderAt(`/${CLUSTER_ID}/${CONN}/browse`)
    expect(screen.queryByLabelText("Toggle dropdown")).toBeNull()
  })
})
