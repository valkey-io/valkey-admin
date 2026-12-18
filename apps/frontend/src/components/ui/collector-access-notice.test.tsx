import { describe, it, expect } from "vitest"
import { render, screen } from "@testing-library/react"
import { CollectorAccessNotice } from "./collector-access-notice"
import { accessMessage } from "@/state/valkey-features/collectorAccess/accessMessage"

const base = { user: "alice", recheckMs: 45000 }

describe("CollectorAccessNotice", () => {
  it("shows a different message for each state that is not allowed", () => {
    const states = ["denied", "not-bound", "not-configured", "not-collected", "not-ready", "check-unavailable", "not-verified"] as const
    const messages = states.map((state) => accessMessage({ ...base, state }))
    expect(new Set(messages).size).toBe(states.length)
    expect(accessMessage({ ...base, state: "allowed" })).toBeUndefined()
  })

  it("names the user, the reason and the node of a denial", () => {
    render(<CollectorAccessNotice access={{
      ...base, state: "denied", reason: "no permissions to run the 'commandlog|get' command", node: "10.0.0.2:6379",
    }} />)
    expect(screen.getByText(/alice/)).toBeTruthy()
    expect(screen.getByText(/commandlog\|get/)).toBeTruthy()
    expect(screen.getByText(/10\.0\.0\.2:6379/)).toBeTruthy()
  })

  it("names the node of not-verified, and the recheck interval from the reply", () => {
    render(<CollectorAccessNotice access={{ ...base, state: "not-verified", node: "10.0.0.3:6379" }} />)
    expect(screen.getByText(/could not check your privileges on 10\.0\.0\.3:6379/)).toBeTruthy()
    expect(screen.getByText(/45 s/)).toBeTruthy()
  })

  it("names the database that the collector does not scan, and what the operator can do", () => {
    expect(accessMessage({ ...base, state: "not-collected", reason: "The collector does not scan database 3." })).toBe(
      "The collector does not scan database 3. An operator can add the database to settings.databases in the collector file.",
    )
  })

  it("renders nothing for allowed", () => {
    const { container } = render(<CollectorAccessNotice access={{ ...base, state: "allowed" }} />)
    expect(container.textContent).toBe("")
  })

  it("ends a denial with one period when the reason has its own", () => {
    expect(accessMessage({
      ...base, state: "denied", reason: "The user needs read access to all keys (~* or %R~*) for this data.", node: "10.0.0.2:6379",
    })).toBe(
      "Your Valkey user alice does not have the privileges for this data. "
      + "The user needs read access to all keys (~* or %R~*) for this data (node 10.0.0.2:6379).",
    )
  })
})
