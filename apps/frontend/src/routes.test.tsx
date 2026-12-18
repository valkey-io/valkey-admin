import { describe, it, expect, vi } from "vitest"
import { render } from "@testing-library/react"
import { Provider } from "react-redux"
import { MemoryRouter, useLocation } from "react-router"
import { configureStore } from "@reduxjs/toolkit"
import { CONNECTED, VALKEY } from "@common/src/constants"
import { AppRoutes, clusterDashboardPath } from "./routes"
import valkeyConnectionReducer from "@/state/valkey-features/connection/connectionSlice"
import clusterReducer from "@/state/valkey-features/cluster/clusterSlice"

vi.mock("./App.tsx", async () => {
  const { Outlet } = await vi.importActual<typeof import("react-router")>("react-router")
  return { default: () => <Outlet /> }
})
vi.mock("./components/dashboard/Dashboard.tsx", () => ({ Dashboard: () => <div>dashboard page</div> }))
vi.mock("@/components/send-command/SendCommand.tsx", () => ({ SendCommand: () => <div>send command page</div> }))

const CLUSTER_ID = "~k3x9a0bq"

const nodes = {
  "valkey-7002-7002": { host: "valkey-7002", port: 7002, replicas: [] },
  "valkey-7001-7001": { host: "valkey-7001", port: 7001, replicas: [] },
}

let seen = ""
const Where = () => {
  seen = useLocation().pathname
  return null
}

const renderAt = (path: string, conn: string) => render(
  <Provider store={configureStore({
    reducer: { [VALKEY.CONNECTION.name]: valkeyConnectionReducer, [VALKEY.CLUSTER.name]: clusterReducer },
    preloadedState: ({
      [VALKEY.CONNECTION.name]: { connections: { [conn]: { status: CONNECTED, connectionDetails: { clusterId: CLUSTER_ID } } } },
      [VALKEY.CLUSTER.name]: { clusters: { [CLUSTER_ID]: { clusterNodes: nodes } } },
    }) as unknown as undefined,
    middleware: (getDefault) => getDefault({ thunk: false, serializableCheck: false }),
  })}>
    <MemoryRouter initialEntries={[path]}>
      <AppRoutes />
      <Where />
    </MemoryRouter>
  </Provider>,
)

describe("routes", () => {
  it("redirects the cluster dashboard to the node dashboard of the seed", () => {
    renderAt(`/${CLUSTER_ID}/valkey-7001-7001-db0/dashboard`, "valkey-7001-7001-db0")
    expect(seen).toBe(`/${CLUSTER_ID}/valkey-7001-7001-db0/nodes/valkey-7001-7001/dashboard`)
  })

  it("redirects to the first primary when the seed is not a primary", () => {
    expect(clusterDashboardPath(CLUSTER_ID, "lb-6379-db1", nodes)).toBe(`/${CLUSTER_ID}/lb-6379-db1/nodes/valkey-7002-7002/dashboard`)
  })

  it("renders the node pages", () => {
    const { getByText } = renderAt(`/${CLUSTER_ID}/valkey-7001-7001-db0/nodes/valkey-7002-7002/sendcommand`, "valkey-7001-7001-db0")
    expect(getByText("send command page")).toBeInTheDocument()
  })
})
