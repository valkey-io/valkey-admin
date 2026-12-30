import { describe, it, expect, vi, beforeEach } from "vitest"
import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import KeyDetailsList from "./key-details-list"

const dispatch = vi.fn()
vi.mock("@/hooks/hooks", () => ({ useAppDispatch: () => dispatch, useAppSelector: () => false }))

const listInfo = (elements: string[]) => ({ name: "l", type: "list" as const, ttl: -1, size: elements.length, elements })

const renderList = (elements: string[]) => {
  const props = { connectionId: "conn", readOnly: false, selectedKey: "l" }
  const view = render(<KeyDetailsList {...props} selectedKeyInfo={listInfo(elements)} />)
  return { rerenderWith: (next: string[]) => view.rerender(<KeyDetailsList {...props} selectedKeyInfo={listInfo(next)} />) }
}

const savedPayload = () => dispatch.mock.calls.at(-1)![0].payload

beforeEach(() => dispatch.mockClear())

describe("KeyDetailsList", () => {
  it("sends the loaded value of each edited and deleted element with the save", async () => {
    const user = userEvent.setup()
    renderList(["a", "b", "c"])

    await user.click(screen.getByRole("button", { name: "Edit" }))
    const inputs = screen.getAllByRole("textbox", { name: "Edit value" })
    await user.clear(inputs[2])
    await user.type(inputs[2], "z")
    await user.click(screen.getAllByRole("button", { name: "Delete element" })[0])
    await user.click(screen.getByRole("button", { name: "Delete" }))
    await user.click(screen.getByRole("button", { name: "Save changes" }))

    expect(savedPayload().listUpdates).toEqual([{ index: 2, oldValue: "c", value: "z" }])
    expect(savedPayload().deletedListItems).toEqual([{ index: 0, value: "a" }])
  })

  it("sends the values from the start of the edit when the elements refresh during it", async () => {
    // A refresh replaces the elements in Redux. The save must still send the values that the edit started from,
    // or the server's check would pass and the save would overwrite the other client's change.
    const user = userEvent.setup()
    const { rerenderWith } = renderList(["a", "b"])

    await user.click(screen.getByRole("button", { name: "Edit" }))
    const inputs = screen.getAllByRole("textbox", { name: "Edit value" })
    await user.clear(inputs[0])
    await user.type(inputs[0], "mine")
    await user.click(screen.getAllByRole("button", { name: "Delete element" })[1])
    await user.click(screen.getByRole("button", { name: "Delete" }))
    rerenderWith(["other", "changed"])
    await user.click(screen.getByRole("button", { name: "Save changes" }))

    expect(savedPayload().listUpdates).toEqual([{ index: 0, oldValue: "a", value: "mine" }])
    expect(savedPayload().deletedListItems).toEqual([{ index: 1, value: "b" }])
  })

  it("shows the refreshed elements again after the edit is cancelled", async () => {
    const user = userEvent.setup()
    const { rerenderWith } = renderList(["a"])

    await user.click(screen.getByRole("button", { name: "Edit" }))
    rerenderWith(["other"])
    expect(screen.getByRole("textbox", { name: "Edit value" })).toHaveValue("a")
    await user.click(screen.getByRole("button", { name: "Cancel editing" }))

    expect(screen.getByText("other")).toBeInTheDocument()
  })
})

describe("KeyDetails with a list key", () => {
  it("drops an edit in progress when another list key is selected", async () => {
    const { default: KeyDetails } = await import("./key-details")
    const user = userEvent.setup()
    const details = (name: string, elements: string[]) => (
      <KeyDetails
        connectionId="conn"
        readOnly={false}
        selectedKey={name}
        selectedKeyInfo={{ ...listInfo(elements), name }}
        setSelectedKey={() => {}}
      />
    )
    const view = render(details("first", ["a"]))

    await user.click(screen.getByRole("button", { name: "Edit" }))
    await user.type(screen.getByRole("textbox", { name: "Edit value" }), "!")
    view.rerender(details("second", ["x"]))

    expect(screen.queryByRole("textbox", { name: "Edit value" })).not.toBeInTheDocument()
    expect(screen.getByText("x")).toBeInTheDocument()
  })
})
