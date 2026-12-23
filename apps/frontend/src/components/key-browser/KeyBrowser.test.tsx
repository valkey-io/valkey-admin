import { describe, it, expect } from "vitest"
import { fireEvent, render, screen } from "@testing-library/react"
import { Provider } from "react-redux"
import { MemoryRouter, Route, Routes } from "react-router"
import { configureStore, type Middleware } from "@reduxjs/toolkit"
import { CONNECTED, VALKEY } from "@common/src/constants"
import { KeyBrowser } from "./KeyBrowser"
import valkeyConnectionReducer from "@/state/valkey-features/connection/connectionSlice"
import clusterReducer from "@/state/valkey-features/cluster/clusterSlice"
import keyBrowserReducer, { getKeysRequested } from "@/state/valkey-features/keys/keyBrowserSlice"

const CONN_ID = "conn-1"

const skipInitialFetch: Middleware = () => (next) => (action) => {
  if (getKeysRequested.match(action)) return action
  return next(action)
}

const makeStore = () => configureStore({
  reducer: {
    [VALKEY.CONNECTION.name]: valkeyConnectionReducer,
    [VALKEY.CLUSTER.name]: clusterReducer,
    [VALKEY.KEYS.name]: keyBrowserReducer,
  },
  preloadedState: ({
    [VALKEY.CONNECTION.name]: {
      connections: {
        [CONN_ID]: {
          status: CONNECTED,
          connectionDetails: { host: "localhost", port: "6379", db: 0, jsonModuleAvailable: true },
        },
      },
    },
    [VALKEY.KEYS.name]: {
      [CONN_ID]: {
        keys: [
          { name: "key-a", type: "string", ttl: -1, size: 7, elements: "value-a" },
          { name: "key-b", type: "string", ttl: -1, size: 7, elements: "value-b" },
          { name: "json-a", type: "ReJSON-RL", ttl: -1, size: 12, elements: "{\"n\":1}" },
          { name: "json-b", type: "ReJSON-RL", ttl: -1, size: 12, elements: "{\"n\":2}" },
        ],
        cursor: "0",
        totalKeys: 4,
        loading: false,
        error: null,
      },
    },
  }) as unknown as undefined,
  middleware: (getDefault) => getDefault({ thunk: false, serializableCheck: false }).concat(skipInitialFetch),
})

const renderKeyBrowser = () => render(
  <Provider store={makeStore()}>
    <MemoryRouter initialEntries={[`/${CONN_ID}/browse`]}>
      <Routes>
        <Route element={<KeyBrowser />} path="/:id/browse" />
      </Routes>
    </MemoryRouter>
  </Provider>,
)

describe("KeyBrowser unsaved changes prompt (#652)", () => {
  it("switches immediately when edit mode has no changes", () => {
    renderKeyBrowser()

    fireEvent.click(screen.getByText("key-a"))
    fireEvent.click(screen.getByRole("button", { name: "Edit" }))
    fireEvent.click(screen.getByText("key-b"))

    expect(screen.queryByText(/Discard unsaved changes/i)).not.toBeInTheDocument()
    expect(screen.getByText("value-b")).toBeInTheDocument()
  })

  it("prompts before discarding unsaved string changes, preserves draft on Keep editing, and switches on Discard", () => {
    renderKeyBrowser()

    fireEvent.click(screen.getByText("key-a"))
    fireEvent.click(screen.getByRole("button", { name: "Edit" }))
    fireEvent.change(screen.getByLabelText("Edit string value"), { target: { value: "unsaved-draft" } })

    fireEvent.click(screen.getByText("key-b"))
    expect(screen.getByText("Unsaved changes")).toBeInTheDocument()
    expect(screen.getByText(/Discard unsaved changes to/i)).toBeInTheDocument()

    // Keep editing leaves the user on key-a with draft intact
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }))
    expect(screen.queryByText("Unsaved changes")).not.toBeInTheDocument()
    expect(screen.getByLabelText("Edit string value")).toHaveValue("unsaved-draft")

    // Clicking another key again and choosing Discard switches to key-b
    fireEvent.click(screen.getByText("key-b"))
    fireEvent.click(screen.getByRole("button", { name: "Discard" }))
    expect(screen.queryByText("Unsaved changes")).not.toBeInTheDocument()
    expect(screen.getByText("value-b")).toBeInTheDocument()
    expect(screen.queryByLabelText("Edit string value")).not.toBeInTheDocument()
  })

  it("prompts for unsaved JSON edits and discards them on confirm", () => {
    renderKeyBrowser()

    fireEvent.click(screen.getByText("json-a"))
    fireEvent.click(screen.getByRole("button", { name: "Edit" }))
    fireEvent.change(screen.getByLabelText("Edit JSON value"), { target: { value: "{\"n\":99}" } })

    fireEvent.click(screen.getByText("json-b"))
    expect(screen.getByText("Unsaved changes")).toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "Discard" }))
    expect(screen.getByText(/"n": 2/)).toBeInTheDocument()
    expect(screen.queryByLabelText("Edit JSON value")).not.toBeInTheDocument()
  })

  it("prevents beforeunload only while there are unsaved changes", () => {
    renderKeyBrowser()

    const cleanEvent = new Event("beforeunload", { cancelable: true })
    window.dispatchEvent(cleanEvent)
    expect(cleanEvent.defaultPrevented).toBe(false)

    fireEvent.click(screen.getByText("key-a"))
    fireEvent.click(screen.getByRole("button", { name: "Edit" }))
    fireEvent.change(screen.getByLabelText("Edit string value"), { target: { value: "dirty" } })

    const dirtyEvent = new Event("beforeunload", { cancelable: true })
    window.dispatchEvent(dirtyEvent)
    expect(dirtyEvent.defaultPrevented).toBe(true)

    fireEvent.click(screen.getByRole("button", { name: "Cancel editing" }))
    const afterCancelEvent = new Event("beforeunload", { cancelable: true })
    window.dispatchEvent(afterCancelEvent)
    expect(afterCancelEvent.defaultPrevented).toBe(false)
  })
})
