import { describe, expect, it } from "vitest"
import { buildDesktopWebsocketURL } from "./desktopWebsocketUrl"

describe("buildDesktopWebsocketURL", () => {
  it("defaults to 127.0.0.1:8080 rather than localhost to prevent IPv6 ::1 takeover", () => {
    expect(buildDesktopWebsocketURL()).toBe("ws://127.0.0.1:8080")
    expect(buildDesktopWebsocketURL({ wsToken: "abc+123" })).toBe("ws://127.0.0.1:8080?token=abc%2B123")
  })

  it("uses runtime-assigned host and ephemeral port when provided", () => {
    expect(
      buildDesktopWebsocketURL({
        wsToken: "tok",
        wsHost: "127.0.0.1",
        wsPort: 54321,
      }),
    ).toBe("ws://127.0.0.1:54321?token=tok")

    expect(
      buildDesktopWebsocketURL({
        wsToken: "tok",
        wsHost: "[::1]",
        wsPort: 50000,
      }),
    ).toBe("ws://[::1]:50000?token=tok")
  })

  it("falls back to default port for out-of-range or non-integer port values", () => {
    expect(buildDesktopWebsocketURL({ wsPort: 0 })).toBe("ws://127.0.0.1:8080")
    expect(buildDesktopWebsocketURL({ wsPort: 70000 })).toBe("ws://127.0.0.1:8080")
    expect(buildDesktopWebsocketURL({ wsPort: 12.5 })).toBe("ws://127.0.0.1:8080")
  })
})
