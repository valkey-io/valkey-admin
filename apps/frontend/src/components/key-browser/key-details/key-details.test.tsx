import { describe, it, expect, vi } from "vitest"
import { fireEvent, render, screen } from "@testing-library/react"
import { Provider } from "react-redux"
import { configureStore } from "@reduxjs/toolkit"
import { CONNECTED, VALKEY } from "@common/src/constants"
import KeyDetails from "./key-details"
import valkeyConnectionReducer from "@/state/valkey-features/connection/connectionSlice"
import keyBrowserReducer, { updateKeyRequested } from "@/state/valkey-features/keys/keyBrowserSlice"

const makeStore = () => {
  const store = configureStore({
    reducer: {
      [VALKEY.CONNECTION.name]: valkeyConnectionReducer,
      [VALKEY.KEYS.name]: keyBrowserReducer,
    },
    preloadedState: ({
      [VALKEY.CONNECTION.name]: {
        connections: {
          "conn-1": {
            status: CONNECTED,
            connectionDetails: { host: "localhost", port: "6379", db: 0, jsonModuleAvailable: true },
          },
          "conn-2": {
            status: CONNECTED,
            connectionDetails: { host: "localhost", port: "6380", db: 0, jsonModuleAvailable: true },
          },
        },
      },
    }) as unknown as undefined,
    middleware: (getDefault) => getDefault({ thunk: false, serializableCheck: false }),
  })
  const dispatchSpy = vi.spyOn(store, "dispatch")
  return { store, dispatchSpy }
}

type KeyInfoParam = NonNullable<React.ComponentProps<typeof KeyDetails>["selectedKeyInfo"]>

const editableKeyCases: Array<{
  label: string
  inputLabel: string
  draftValue: string
  editValueB: string
  keyA: KeyInfoParam
  keyB: KeyInfoParam
  expectedVisibleB: string
}> = [
  {
    label: "string",
    inputLabel: "Edit string value",
    draftValue: "draft-a",
    editValueB: "updated-b",
    keyA: { name: "key:a", type: "string", ttl: -1, size: 7, elements: "value-a" },
    keyB: { name: "key:b", type: "string", ttl: -1, size: 7, elements: "value-b" },
    expectedVisibleB: "value-b",
  },
  {
    label: "ReJSON-RL",
    inputLabel: "Edit JSON value",
    draftValue: "{\"name\":\"edited\"}",
    editValueB: "{\"name\":\"updated-b\"}",
    keyA: { name: "key:a", type: "ReJSON-RL", ttl: -1, size: 12, elements: "{\"name\":\"a\"}" },
    keyB: { name: "key:b", type: "ReJSON-RL", ttl: -1, size: 12, elements: "{\"name\":\"b\"}" },
    expectedVisibleB: "\"b\"",
  },
  {
    label: "hash",
    inputLabel: "Edit hash field value",
    draftValue: "edited-field",
    editValueB: "updated-b",
    keyA: { name: "key:a", type: "hash", ttl: -1, size: 10, elements: [{ key: "f1", value: "v1-a" }] },
    keyB: { name: "key:b", type: "hash", ttl: -1, size: 10, elements: [{ key: "f1", value: "v1-b" }] },
    expectedVisibleB: "v1-b",
  },
  {
    label: "list",
    inputLabel: "Edit value",
    draftValue: "edited-item",
    editValueB: "updated-b",
    keyA: { name: "key:a", type: "list", ttl: -1, size: 10, elements: ["item-a"] },
    keyB: { name: "key:b", type: "list", ttl: -1, size: 10, elements: ["item-b"] },
    expectedVisibleB: "item-b",
  },
  {
    label: "set",
    inputLabel: "Edit set value",
    draftValue: "edited-member",
    editValueB: "updated-b",
    keyA: { name: "key:a", type: "set", ttl: -1, size: 10, elements: ["member-a"] },
    keyB: { name: "key:b", type: "set", ttl: -1, size: 10, elements: ["member-b"] },
    expectedVisibleB: "member-b",
  },
  {
    label: "zset",
    inputLabel: "Edit zset value",
    draftValue: "99",
    editValueB: "77",
    keyA: { name: "key:a", type: "zset", ttl: -1, size: 10, elements: [{ key: "m1", value: 1 }] },
    keyB: { name: "key:b", type: "zset", ttl: -1, size: 10, elements: [{ key: "m1", value: 42 }] },
    expectedVisibleB: "42",
  },
]

describe("KeyDetails", () => {
  for (const testCase of editableKeyCases) {
    it(`resets edit state and discards unsaved ${testCase.label} draft when switching keys`, () => {
      const { store, dispatchSpy } = makeStore()
      const setSelectedKey = vi.fn()

      const { rerender } = render(
        <Provider store={store}>
          <KeyDetails
            connectionId="conn-1"
            readOnly={false}
            selectedKey="key:a"
            selectedKeyInfo={testCase.keyA}
            setSelectedKey={setSelectedKey}
          />
        </Provider>,
      )

      fireEvent.click(screen.getByRole("button", { name: "Edit" }))
      const editorInput = screen.getByLabelText(testCase.inputLabel)
      fireEvent.change(editorInput, { target: { value: testCase.draftValue } })
      expect(screen.getByRole("button", { name: "Save changes" })).toBeInTheDocument()

      rerender(
        <Provider store={store}>
          <KeyDetails
            connectionId="conn-1"
            readOnly={false}
            selectedKey="key:b"
            selectedKeyInfo={testCase.keyB}
            setSelectedKey={setSelectedKey}
          />
        </Provider>,
      )

      expect(screen.queryByRole("button", { name: "Save changes" })).not.toBeInTheDocument()
      expect(screen.getByRole("button", { name: "Edit" })).toBeInTheDocument()
      expect(screen.queryByLabelText(testCase.inputLabel)).not.toBeInTheDocument()
      expect(screen.getByText(new RegExp(testCase.expectedVisibleB))).toBeInTheDocument()

      // Re-entering edit and saving key:b must only target key:b without key:a's draft
      fireEvent.click(screen.getByRole("button", { name: "Edit" }))
      fireEvent.change(screen.getByLabelText(testCase.inputLabel), { target: { value: testCase.editValueB } })
      fireEvent.click(screen.getByRole("button", { name: "Save changes" }))

      expect(dispatchSpy).toHaveBeenCalledTimes(1)
      const action = dispatchSpy.mock.calls[0][0]
      expect(action.type).toBe(updateKeyRequested.type)
      expect((action as ReturnType<typeof updateKeyRequested>).payload.key).toBe("key:b")
      expect(JSON.stringify(action)).not.toContain(testCase.draftValue)
    })
  }

  it("resets edit state when switching connectionId even with the same key name", () => {
    const { store } = makeStore()
    const setSelectedKey = vi.fn()

    const { rerender } = render(
      <Provider store={store}>
        <KeyDetails
          connectionId="conn-1"
          readOnly={false}
          selectedKey="shared:key"
          selectedKeyInfo={{ name: "shared:key", type: "string", ttl: -1, size: 5, elements: "val-1" }}
          setSelectedKey={setSelectedKey}
        />
      </Provider>,
    )

    fireEvent.click(screen.getByRole("button", { name: "Edit" }))
    fireEvent.change(screen.getByLabelText("Edit string value"), { target: { value: "unsaved-conn-1" } })

    rerender(
      <Provider store={store}>
        <KeyDetails
          connectionId="conn-2"
          readOnly={false}
          selectedKey="shared:key"
          selectedKeyInfo={{ name: "shared:key", type: "string", ttl: -1, size: 5, elements: "val-2" }}
          setSelectedKey={setSelectedKey}
        />
      </Provider>,
    )

    expect(screen.queryByRole("button", { name: "Save changes" })).not.toBeInTheDocument()
    expect(screen.getByText("val-2")).toBeInTheDocument()
    expect(screen.queryByText("unsaved-conn-1")).not.toBeInTheDocument()
  })
})
