import { describe, it, expect, vi } from "vitest"
import { render, screen, fireEvent } from "@testing-library/react"
import { BigKeysParamsModal } from "./big-keys-params-modal"

const setup = (props: Partial<Parameters<typeof BigKeysParamsModal>[0]> = {}) => {
  const onApply = vi.fn()
  render(<BigKeysParamsModal db={2} intervalMs={600000} maxTopN={80} onApply={onApply} onClose={() => {}} open topN={50} {...props} />)
  return { onApply }
}

describe("BigKeysParamsModal", () => {
  it("shows the scan interval and the database read only, with no scan limit and no scan button", () => {
    setup()
    expect(screen.getByText("10 min")).toBeTruthy()
    expect(screen.getByText("2")).toBeTruthy()
    expect(screen.queryByLabelText("Scan Limit")).toBeNull()
    expect(screen.queryByRole("button", { name: /scan/i })).toBeNull()
    expect(screen.getAllByRole("spinbutton")).toHaveLength(1)
  })

  it("never applies a Top N above the topN that the collector stores", () => {
    const { onApply } = setup()
    fireEvent.change(screen.getByLabelText("Top N"), { target: { value: "500" } })
    fireEvent.click(screen.getByRole("button", { name: "Apply" }))
    expect(onApply).toHaveBeenCalledWith({ topN: 80 })
  })

  it("applies the Top N as it is before the first reply", () => {
    const { onApply } = setup({ maxTopN: undefined, intervalMs: undefined, db: undefined })
    fireEvent.click(screen.getByRole("button", { name: "Apply" }))
    expect(onApply).toHaveBeenCalledWith({ topN: 50 })
  })
})
