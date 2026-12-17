import { describe, expect, it } from "vitest"
import { fireEvent, screen } from "@testing-library/react"
import KeyDetailsString from "./key-details-string"
import { render, setupTestStore } from "@/test/utils/test-utils"
import { TooltipProvider } from "@/components/ui/tooltip"
import { updateKeyRequested } from "@/state/valkey-features/keys/keyBrowserSlice"

describe("KeyDetailsString", () => {
  it("disables editing and shows a load error when elements is missing", () => {
    render(
      <TooltipProvider>
        <KeyDetailsString
          connectionId="localhost:6379:0"
          readOnly={false}
          selectedKey="mykey"
          selectedKeyInfo={{
            name: "mykey",
            type: "string",
            ttl: -1,
            size: 10,
          }}
        />
      </TooltipProvider>,
    )

    expect(screen.getByText("Value could not be loaded.")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Edit" })).toBeDisabled()
  })

  it("restores original CR/CRLF line endings when saving", () => {
    const store = setupTestStore()
    const dispatched: unknown[] = []
    const originalDispatch = store.dispatch
    store.dispatch = ((action: unknown) => {
      dispatched.push(action)
      return originalDispatch(action as never)
    }) as typeof store.dispatch

    render(
      <TooltipProvider>
        <KeyDetailsString
          connectionId="localhost:6379:0"
          readOnly={false}
          selectedKey="mykey"
          selectedKeyInfo={{
            name: "mykey",
            type: "string",
            ttl: -1,
            size: 10,
            elements: "a\r\nb\rc",
          }}
        />
      </TooltipProvider>,
      { store },
    )

    fireEvent.click(screen.getByRole("button", { name: "Edit" }))
    fireEvent.change(screen.getByLabelText("Edit string value"), {
      target: { value: "a\nB\nc" },
    })
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }))

    expect(dispatched).toContainEqual(
      updateKeyRequested({
        connectionId: "localhost:6379:0",
        key: "mykey",
        keyType: "string",
        value: "a\r\nB\rc",
      }),
    )
  })
})
