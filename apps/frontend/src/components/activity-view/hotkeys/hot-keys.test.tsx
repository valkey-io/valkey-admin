import { describe, it, expect } from "vitest"
import { render, screen } from "@testing-library/react"
import { HotKeys } from "./hot-keys"
import type { HotKeyEntry } from "@common/src/hotkeys"

describe("HotKeys", () => {
  it("shows a dash for a key with no size and no TTL, and the reason", () => {
    const data: HotKeyEntry[] = [["a", 7, null, null]]
    render(<HotKeys data={data} errorMessage={null} monitorRunning sizeUnavailable="The collector does not scan database 3." />)
    expect(screen.getByText("a")).toBeTruthy()
    const cells = screen.getAllByText("—")
    expect(cells.length).toBeGreaterThanOrEqual(2)
    expect(screen.queryByText("No expiry")).toBeNull()
    expect(screen.getByText(/The collector does not scan database 3\. The size and the TTL of the keys are not shown/)).toBeTruthy()
  })

  it("shows the size and the TTL, and no reason, when the collector read them", () => {
    const data: HotKeyEntry[] = [["a", 7, 64, -1]]
    render(<HotKeys data={data} errorMessage={null} monitorRunning />)
    expect(screen.getByText("64 B")).toBeTruthy()
    expect(screen.getByText("No expiry")).toBeTruthy()
    expect(screen.queryByText(/are not shown/)).toBeNull()
  })
})
