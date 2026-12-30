import { describe, it, expect, vi, beforeEach } from "vitest"
import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import KeyDetailsList from "./key-details-list"

const dispatch = vi.fn()
vi.mock("@/hooks/hooks", () => ({ useAppDispatch: () => dispatch, useAppSelector: () => false }))

beforeEach(() => dispatch.mockClear())

describe("KeyDetailsList", () => {
  it("sends the loaded value of each edited and deleted element with the save", async () => {
    const user = userEvent.setup()
    render(
      <KeyDetailsList
        connectionId="conn"
        readOnly={false}
        selectedKey="l"
        selectedKeyInfo={{ name: "l", type: "list", ttl: -1, size: 3, elements: ["a", "b", "c"] }}
      />,
    )

    await user.click(screen.getByRole("button", { name: "Edit" }))
    const inputs = screen.getAllByRole("textbox", { name: "Edit value" })
    await user.clear(inputs[2])
    await user.type(inputs[2], "z")
    await user.click(screen.getAllByRole("button", { name: "Delete element" })[0])
    await user.click(screen.getByRole("button", { name: "Delete" }))
    await user.click(screen.getByRole("button", { name: "Save changes" }))

    const { payload } = dispatch.mock.calls.at(-1)![0]
    expect(payload.listUpdates).toEqual([{ index: 2, oldValue: "c", value: "z" }])
    expect(payload.deletedListItems).toEqual([{ index: 0, value: "a" }])
  })
})
