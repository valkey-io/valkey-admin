import { describe, it, expect, afterEach, vi } from "vitest"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { getWebsocketURL } from "./wsEpics"

describe("getWebsocketURL (Electron IPC wsToken)", () => {
  const originalRuntime = window.valkeyAdminRuntime
  const originalLocation = window.location

  afterEach(() => {
    window.valkeyAdminRuntime = originalRuntime
    Object.defineProperty(window, "location", {
      value: originalLocation,
      configurable: true,
      writable: true,
    })
    vi.unstubAllEnvs()
  })

  it("fetches wsToken asynchronously via window.valkeyAdminRuntime.getWsToken() in file: Electron mode", async () => {
    vi.stubEnv("VITE_VALKEY_ADMIN_WS_URL", "")
    Object.defineProperty(window, "location", {
      value: new URL("file:///app/dist/index.html"),
      configurable: true,
      writable: true,
    })
    const getWsToken = vi.fn().mockResolvedValue("secret/token+123")
    window.valkeyAdminRuntime = { getWsToken }

    const url = await getWebsocketURL()

    expect(getWsToken).toHaveBeenCalledTimes(1)
    expect(url).toBe("ws://localhost:8080?token=secret%2Ftoken%2B123")
  })

  it("falls back to ws://localhost:8080 in file: mode when getWsToken is unavailable or returns empty", async () => {
    vi.stubEnv("VITE_VALKEY_ADMIN_WS_URL", "")
    Object.defineProperty(window, "location", {
      value: new URL("file:///app/dist/index.html"),
      configurable: true,
      writable: true,
    })
    window.valkeyAdminRuntime = undefined

    await expect(getWebsocketURL()).resolves.toBe("ws://localhost:8080")
  })

  it("uses current host and protocol in browser mode without calling getWsToken", async () => {
    vi.stubEnv("VITE_VALKEY_ADMIN_WS_URL", "")
    Object.defineProperty(window, "location", {
      value: new URL("https://valkey.example.com/admin"),
      configurable: true,
      writable: true,
    })
    const getWsToken = vi.fn()
    window.valkeyAdminRuntime = { getWsToken }

    await expect(getWebsocketURL()).resolves.toBe("wss://valkey.example.com/admin")
    expect(getWsToken).not.toHaveBeenCalled()
  })

  it("does not pass --valkey-admin-ws-token in electron.main.js or read process.argv in preload.js", () => {
    const mainSource = readFileSync(resolve(process.cwd(), "electron.main.js"), "utf8")
    const preloadSource = readFileSync(resolve(process.cwd(), "preload.js"), "utf8")

    expect(mainSource).not.toContain("--valkey-admin-ws-token")
    expect(mainSource).not.toContain("additionalArguments")
    expect(mainSource).toContain("ipcMain.handle(\"valkey-admin:get-ws-token\"")
    expect(preloadSource).not.toContain("process.argv")
    expect(preloadSource).toContain("ipcRenderer.invoke(\"valkey-admin:get-ws-token\")")
  })
})
