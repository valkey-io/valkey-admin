import { afterEach, describe, expect, it } from "vitest"
import { fireEvent, render, screen } from "@testing-library/react"
import { Provider } from "react-redux"
import { MemoryRouter, Route, Routes } from "react-router"
import { configureStore, type Middleware } from "@reduxjs/toolkit"
import { CONNECTED, VALKEY } from "@common/src/constants"
import { SendCommand } from "./SendCommand"
import commandReducer, { sendFulfilled, sendRequested } from "@/state/valkey-features/command/commandSlice"
import valkeyConnectionReducer from "@/state/valkey-features/connection/connectionSlice"
import clusterReducer from "@/state/valkey-features/cluster/clusterSlice"

const CONN_ID = "conn-1"

const makeStore = (dispatchedCommands: string[]) => {
  const fulfillOnSend: Middleware = (api) => (next) => (action) => {
    const result = next(action)
    if (sendRequested.match(action)) {
      dispatchedCommands.push(action.payload.command)
      api.dispatch({
        ...sendFulfilled("ok"),
        meta: {
          command: action.payload.command,
          connectionId: action.payload.connectionId,
          nodeId: action.payload.nodeId,
        },
        payload: `reply:${action.payload.command}`,
      })
    }
    return result
  }

  return configureStore({
    reducer: {
      [VALKEY.COMMAND.name]: commandReducer,
      [VALKEY.CONNECTION.name]: valkeyConnectionReducer,
      [VALKEY.CLUSTER.name]: clusterReducer,
    },
    preloadedState: ({
      [VALKEY.CONNECTION.name]: {
        connections: {
          [CONN_ID]: {
            status: CONNECTED,
            connectionDetails: { host: "localhost", port: "6379", username: "default", db: 0 },
          },
        },
      },
      [VALKEY.COMMAND.name]: {
        limit: 10,
        connections: {
          [CONN_ID]: {
            pending: false,
            commands: [
              { command: "GET b", response: "reply:GET b", error: null, isFulfilled: true, timestamp: 200 },
              { command: "GET a", response: "reply:GET a", error: null, isFulfilled: true, timestamp: 100 },
            ],
          },
        },
      },
    }) as unknown as undefined,
    middleware: (getDefault) => getDefault({ thunk: false, serializableCheck: false }).concat(fulfillOnSend),
  })
}

describe("SendCommand", () => {
  const iframes: HTMLIFrameElement[] = []

  afterEach(() => {
    while (iframes.length > 0) {
      iframes.pop()?.remove()
    }
  })

  it("shows the newest command reply (index 0) after sending even when window contains frames", () => {
    const iframe = document.createElement("iframe")
    document.body.appendChild(iframe)
    iframes.push(iframe)
    expect(window.length).toBeGreaterThan(0)

    const dispatchedCommands: string[] = []
    const store = makeStore(dispatchedCommands)

    render(
      <Provider store={store}>
        <MemoryRouter initialEntries={[`/${CONN_ID}/sendcommand`]}>
          <Routes>
            <Route element={<SendCommand />} path="/:id/sendcommand" />
          </Routes>
        </MemoryRouter>
      </Provider>,
    )

    // Select the older command so commandIndex starts non-zero
    fireEvent.click(screen.getByText("GET a"))
    expect(screen.getByText("reply:GET a")).toBeInTheDocument()

    // Send a new command; must reset commandIndex to 0 rather than window.length
    const input = screen.getByPlaceholderText("Type your Valkey command here")
    fireEvent.change(input, { target: { value: "GET c" } })
    fireEvent.click(screen.getByRole("button", { name: "Send" }))

    expect(dispatchedCommands).toEqual(["GET c"])
    expect(screen.getByText("reply:GET c")).toBeInTheDocument()
    expect(screen.queryByText("reply:GET b")).not.toBeInTheDocument()
  })
})
