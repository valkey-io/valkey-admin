import { describe, it, expect, vi, beforeEach } from "vitest"
import { render, screen, fireEvent } from "@testing-library/react"
import { Provider } from "react-redux"
import { MemoryRouter } from "react-router"
import { configureStore } from "@reduxjs/toolkit"
import { CONNECTED, CONNECTING, VALKEY } from "@common/src/constants"
import { ClusterNodeRow } from "./cluster-node-row"
import valkeyConnectionReducer from "@/state/valkey-features/connection/connectionSlice"

const mockNavigate = vi.fn()
vi.mock("react-router", async () => {
  const actual = await vi.importActual("react-router")
  return { ...actual, useNavigate: () => mockNavigate, useParams: () => ({ id: "valkey-7001-7001-db0", clusterId: "~k3x9a0bq" }) }
})

const CLUSTER_ID = "~k3x9a0bq"
const CONN = "valkey-7001-7001-db0"

const makeStore = (status: string) => configureStore({
  reducer: { [VALKEY.CONNECTION.name]: valkeyConnectionReducer },
  preloadedState: ({
    [VALKEY.CONNECTION.name]: {
      connections: {
        [CONN]: { status, connectionDetails: { host: "valkey-7001", port: "7001", clusterId: CLUSTER_ID, db: 0 } },
      },
    },
  }) as unknown as undefined,
  middleware: (getDefault) => getDefault({ thunk: false, serializableCheck: false }),
})

const renderRow = (status: string, role: "primary" | "replica" = "primary") => {
  const store = makeStore(status)
  const dispatched: unknown[] = []
  const original = store.dispatch
  store.dispatch = ((a: unknown) => { dispatched.push(a); return original(a as never) }) as typeof store.dispatch
  render(
    <Provider store={store}>
      <MemoryRouter>
        <table><tbody>
          <ClusterNodeRow
            clusterId={CLUSTER_ID} dataKey="valkey-7002-7002" host="valkey-7002" port={7002} role={role}
          />
        </tbody></table>
      </MemoryRouter>
    </Provider>,
  )
  return { dispatched }
}

describe("ClusterNodeRow", () => {
  beforeEach(() => mockNavigate.mockClear())

  it("renders a read-only health indicator with no Connect button and no password prompt", () => {
    const { dispatched } = renderRow(CONNECTED)
    expect(screen.queryByText("Not Connected")).toBeNull()
    const powerIcon = document.querySelector("svg.lucide-power")
    expect(powerIcon).not.toBeNull()
    fireEvent.click(powerIcon!)
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(dispatched).toEqual([])
  })

  it("opens the node pages of the cluster connection", () => {
    renderRow(CONNECTED)
    fireEvent.click(screen.getByRole("button", { name: "Dashboard" }))
    expect(mockNavigate).toHaveBeenLastCalledWith(`/${CLUSTER_ID}/${CONN}/nodes/valkey-7002-7002/dashboard`)
    fireEvent.click(screen.getByRole("button", { name: "Command" }))
    expect(mockNavigate).toHaveBeenLastCalledWith(`/${CLUSTER_ID}/${CONN}/nodes/valkey-7002-7002/sendcommand`)
  })

  it("turns both buttons off when the cluster connection is not connected", () => {
    renderRow(CONNECTING)
    expect(screen.getByRole("button", { name: "Dashboard" })).toBeDisabled()
    expect(screen.getByRole("button", { name: "Command" })).toBeDisabled()
  })
})
