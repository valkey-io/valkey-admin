import { describe, it, expect, afterEach, vi } from "vitest"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { configureStore } from "@reduxjs/toolkit"
import { Subject, EMPTY, merge, throwError, type Observable } from "rxjs"
import { ERROR, LOCAL_STORAGE, RETRY_CONFIG, VALKEY } from "@common/src/constants"
import { getSocket, getWebsocketURL, wsConnectionEpic } from "./wsEpics"
import {
  connectionEpic,
  deleteConnectionEpic,
  getBigKeysEpic,
  getCommandLogsEpic,
  getCpuUsageEpic,
  getMemoryUsageEpic,
  monitorEpic,
  sendRequestEpic
} from "./valkeyEpics"
import { keyBrowserEpic } from "./keyBrowserEpic"
import { rxjsMiddleware } from "@/state/middleware/rxjsMiddleware/rxjsMiddleware"
import wsConnectionReducer, {
  connectPending as wsConnectPending,
  pauseRetries,
  resumeRetries
} from "@/state/wsconnection/wsConnectionSlice"
import connectionReducer, { connectPending, deleteConnection } from "@/state/valkey-features/connection/connectionSlice"
import topologyReducer, { discoveryEndpointPending } from "@/state/valkey-features/topology/topologySlice"
import commandReducer, { sendRequested } from "@/state/valkey-features/command/commandSlice"
import keyBrowserReducer, { getKeysRequested } from "@/state/valkey-features/keys/keyBrowserSlice"
import { commandLogsRequested } from "@/state/valkey-features/commandlogs/commandLogsSlice"
import { bigKeysRequested } from "@/state/valkey-features/bigkeys/bigKeysSlice"
import { cpuUsageRequested } from "@/state/valkey-features/cpu/cpuSlice"
import { memoryUsageRequested } from "@/state/valkey-features/memory/memorySlice"
import { monitorRequested } from "@/state/valkey-features/monitor/monitorSlice"

let nextSocketObservable: (() => Observable<unknown>) | null = null

const mockedSocketInstances: Array<{
  next: ReturnType<typeof vi.fn>;
  pipe: (...ops: unknown[]) => unknown;
  openObserver?: { next: (event: unknown) => void };
  closeObserver?: { next: (event: unknown) => void };
}> = []

vi.mock("rxjs/webSocket", () => ({
  webSocket: vi.fn((config: {
    openObserver?: { next: (event: unknown) => void };
    closeObserver?: { next: (event: unknown) => void };
  }) => {
    const source$ = nextSocketObservable ? nextSocketObservable() : EMPTY
    nextSocketObservable = null
    const socket = {
      next: vi.fn(),
      pipe: (...ops: unknown[]) => (source$ as Subject<unknown>).pipe(...(ops as [])),
      openObserver: config?.openObserver,
      closeObserver: config?.closeObserver,
    }
    mockedSocketInstances.push(socket)
    return socket
  }),
}))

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
    mockedSocketInstances.length = 0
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

const makeStore = () =>
  configureStore({
    reducer: {
      websocket: wsConnectionReducer,
      [VALKEY.CONNECTION.name]: connectionReducer,
      [VALKEY.TOPOLOGY.name]: topologyReducer,
      [VALKEY.COMMAND.name]: commandReducer,
      keyBrowser: keyBrowserReducer,
    },
    middleware: (getDefault) => getDefault({ thunk: false, serializableCheck: false }).concat(rxjsMiddleware),
  })

describe("wsEpics & connectionEpic socket availability", () => {
  const originalRuntime = window.valkeyAdminRuntime
  const originalLocation = window.location
  const subscriptions: Array<{ unsubscribe: () => void }> = []

  afterEach(() => {
    while (subscriptions.length > 0) {
      subscriptions.pop()?.unsubscribe()
    }
    for (const sock of mockedSocketInstances) {
      sock.closeObserver?.next({})
    }
    mockedSocketInstances.length = 0
    nextSocketObservable = null
    vi.useRealTimers()
    window.valkeyAdminRuntime = originalRuntime
    Object.defineProperty(window, "location", {
      value: originalLocation,
      configurable: true,
      writable: true,
    })
    vi.unstubAllEnvs()
  })

  it("queues getSocket().next() actions while getWsToken() IPC is pending and flushes on connect", async () => {
    vi.stubEnv("VITE_VALKEY_ADMIN_WS_URL", "")
    Object.defineProperty(window, "location", {
      value: new URL("file:///app/dist/index.html"),
      configurable: true,
      writable: true,
    })

    let resolveToken!: (token: string) => void
    const tokenPromise = new Promise<string>((resolve) => {
      resolveToken = resolve
    })
    window.valkeyAdminRuntime = { getWsToken: vi.fn(() => tokenPromise) }

    const store = makeStore()
    subscriptions.push(wsConnectionEpic(store).subscribe())
    subscriptions.push(connectionEpic(store).subscribe())

    store.dispatch(wsConnectPending())

    const discoveryAction = discoveryEndpointPending({
      discoveryId: "disc-1",
      connectionDetails: {
        host: "127.0.0.1",
        port: "6379",
        tls: false,
        verifyTlsCertificate: false,
        endpointType: "node",
        db: 0,
      },
    })
    store.dispatch(discoveryAction)

    // Still waiting on IPC token: socket is not constructed yet, but no error was thrown.
    expect(mockedSocketInstances).toHaveLength(0)
    expect(store.getState()[VALKEY.TOPOLOGY.name].discoveries["disc-1"].status).toBe("pending")

    resolveToken("ipc-secret")
    await vi.waitFor(() => {
      expect(mockedSocketInstances).toHaveLength(1)
    })

    expect(mockedSocketInstances[0].next).toHaveBeenCalledWith(discoveryAction)
  })

  it("rejects connection and discovery actions cleanly without terminating connectionEpic when socket is unavailable", async () => {
    const store = makeStore()
    const streamError = vi.fn()
    subscriptions.push(connectionEpic(store).subscribe({ error: streamError }))

    expect(() => getSocket()).toThrow("WebSocket is not connected")

    store.dispatch(
      connectPending({
        connectionId: "conn-1",
        connectionDetails: {
          host: "127.0.0.1",
          port: "6379",
          tls: false,
          verifyTlsCertificate: false,
          endpointType: "node",
          db: 0,
        },
      }),
    )

    await vi.waitFor(() => {
      expect(store.getState()[VALKEY.CONNECTION.name].connections["conn-1"].status).toBe(ERROR)
    })
    expect(store.getState()[VALKEY.CONNECTION.name].connections["conn-1"].errorMessage).toBe("WebSocket is not connected")

    // Epic subscription remains alive for subsequent actions
    store.dispatch(
      discoveryEndpointPending({
        discoveryId: "disc-2",
        connectionDetails: {
          host: "127.0.0.1",
          port: "6379",
          tls: false,
          verifyTlsCertificate: false,
          endpointType: "node",
          db: 0,
        },
      }),
    )
    expect(store.getState()[VALKEY.TOPOLOGY.name].discoveries["disc-2"].status).toBe("rejected")
    expect(store.getState()[VALKEY.TOPOLOGY.name].discoveries["disc-2"].errorMessage).toBe("WebSocket is not connected")
    expect(streamError).not.toHaveBeenCalled()
  })

  it("rejects queued connection and discovery requests when wsConnectionEpic cleans up before connect", async () => {
    vi.stubEnv("VITE_VALKEY_ADMIN_WS_URL", "")
    Object.defineProperty(window, "location", {
      value: new URL("file:///app/dist/index.html"),
      configurable: true,
      writable: true,
    })

    window.valkeyAdminRuntime = { getWsToken: vi.fn(() => new Promise<string>(() => {})) }

    const store = makeStore()
    const wsSub = wsConnectionEpic(store).subscribe()
    subscriptions.push(connectionEpic(store).subscribe())

    store.dispatch(wsConnectPending())

    store.dispatch(
      connectPending({
        connectionId: "queued-conn",
        connectionDetails: {
          host: "127.0.0.1",
          port: "6379",
          tls: false,
          verifyTlsCertificate: false,
          endpointType: "node",
          db: 0,
        },
      }),
    )
    store.dispatch(
      discoveryEndpointPending({
        discoveryId: "queued-disc",
        connectionDetails: {
          host: "127.0.0.1",
          port: "6380",
          tls: false,
          verifyTlsCertificate: false,
          endpointType: "node",
          db: 0,
        },
      }),
    )

    await vi.waitFor(() => {
      expect(window.valkeyAdminRuntime?.getWsToken).toHaveBeenCalledTimes(1)
    })

    // Unsubscribe while IPC is pending; finalize settles queued requests instead of leaving them pending
    wsSub.unsubscribe()

    expect(store.getState()[VALKEY.CONNECTION.name].connections["queued-conn"].status).toBe(ERROR)
    expect(store.getState()[VALKEY.TOPOLOGY.name].discoveries["queued-disc"].status).toBe("rejected")
  })

  it("does not terminate merged epics or lose local deleteConnection state when socket is unavailable", () => {
    const store = makeStore()
    const streamError = vi.fn()
    localStorage.setItem(LOCAL_STORAGE.VALKEY_CONNECTIONS, JSON.stringify({ "saved-conn": { status: "Connected" } }))

    subscriptions.push(
      merge(
        deleteConnectionEpic(),
        sendRequestEpic(store),
        keyBrowserEpic(store),
      ).subscribe({ error: streamError }),
    )

    store.dispatch(deleteConnection({ connectionId: "saved-conn", silent: true }))
    store.dispatch(sendRequested({ command: "PING", connectionId: "saved-conn" }))
    store.dispatch(getKeysRequested({ connectionId: "saved-conn" }))

    expect(JSON.parse(localStorage.getItem(LOCAL_STORAGE.VALKEY_CONNECTIONS) || "{}")).toEqual({})
    expect(store.getState().keyBrowser["saved-conn"].loading).toBe(false)
    expect(store.getState().keyBrowser["saved-conn"].error).toBe("WebSocket is not connected")
    expect(store.getState()[VALKEY.COMMAND.name].connections["saved-conn"].pending).toBe(false)
    expect(store.getState()[VALKEY.COMMAND.name].connections["saved-conn"].commands[0]).toMatchObject({
      command: "PING",
      isFulfilled: false,
      error: "WebSocket is not connected",
    })
    expect(streamError).not.toHaveBeenCalled()
  })

  it("retries token IPC without waiting for extra UI actions and settles all queued requests on exhaustion", async () => {
    vi.useFakeTimers()
    vi.stubEnv("VITE_VALKEY_ADMIN_WS_URL", "")
    Object.defineProperty(window, "location", {
      value: new URL("file:///app/dist/index.html"),
      configurable: true,
      writable: true,
    })

    const getWsToken = vi.fn().mockRejectedValue(new Error("token IPC down"))
    window.valkeyAdminRuntime = { getWsToken }

    const store = makeStore()
    subscriptions.push(wsConnectionEpic(store).subscribe())
    subscriptions.push(connectionEpic(store).subscribe())
    subscriptions.push(keyBrowserEpic(store).subscribe())

    store.dispatch(wsConnectPending())
    store.dispatch(getKeysRequested({ connectionId: "ipc-fail-conn" }))
    store.dispatch(
      connectPending({
        connectionId: "ipc-fail-conn",
        connectionDetails: {
          host: "127.0.0.1",
          port: "6379",
          tls: false,
          verifyTlsCertificate: false,
          endpointType: "node",
          db: 0,
        },
      }),
    )

    // Allow retry backoff timers to fire without dispatching any resume/UI action
    for (let i = 0; i <= RETRY_CONFIG.MAX_RETRIES; i += 1) {
      await vi.advanceTimersByTimeAsync(120_000)
    }

    expect(getWsToken).toHaveBeenCalledTimes(RETRY_CONFIG.MAX_RETRIES + 1)
    expect(store.getState().websocket.reconnect.isRetrying).toBe(false)
    expect(store.getState().keyBrowser["ipc-fail-conn"].loading).toBe(false)
    expect(store.getState().keyBrowser["ipc-fail-conn"].error).toBe("token IPC down")
    expect(store.getState()[VALKEY.CONNECTION.name].connections["ipc-fail-conn"].status).toBe(ERROR)
    expect(store.getState()[VALKEY.CONNECTION.name].connections["ipc-fail-conn"].errorMessage).toBe("token IPC down")
  })

  it("routes commandLogs, bigKeys, cpuUsage, memoryUsage, and monitor epics through sendSocketAction", async () => {
    vi.stubEnv("VITE_VALKEY_ADMIN_WS_URL", "ws://localhost:8080")
    const store = makeStore()
    subscriptions.push(
      merge(
        wsConnectionEpic(store),
        getCommandLogsEpic(),
        getBigKeysEpic(),
        getCpuUsageEpic(),
        getMemoryUsageEpic(),
        monitorEpic(),
      ).subscribe(),
    )

    store.dispatch(wsConnectPending())
    await vi.waitFor(() => {
      expect(mockedSocketInstances).toHaveLength(1)
    })

    store.dispatch(commandLogsRequested({ connectionId: "c1", commandLogType: "slow" }))
    store.dispatch(bigKeysRequested({ connectionId: "c1" }))
    store.dispatch(cpuUsageRequested({ connectionId: "c1", timeRange: "1h" }))
    store.dispatch(memoryUsageRequested({ connectionId: "c1", timeRange: "1h" }))
    store.dispatch(monitorRequested({ connectionId: "c1", monitorAction: "start" }))

    expect(mockedSocketInstances[0].next).toHaveBeenCalledTimes(5)
  })

  it("settles queued sendRequested and keyBrowser requests when socket fails before opening", async () => {
    vi.stubEnv("VITE_VALKEY_ADMIN_WS_URL", "")
    Object.defineProperty(window, "location", {
      value: new URL("file:///app/dist/index.html"),
      configurable: true,
      writable: true,
    })

    let resolveToken!: (token: string) => void
    window.valkeyAdminRuntime = {
      getWsToken: vi.fn(() => new Promise<string>((resolve) => { resolveToken = resolve })),
    }

    nextSocketObservable = () => throwError(() => new Error("handshake failed"))

    const store = makeStore()
    subscriptions.push(wsConnectionEpic(store).subscribe())
    subscriptions.push(sendRequestEpic(store).subscribe())
    subscriptions.push(keyBrowserEpic(store).subscribe())

    store.dispatch(wsConnectPending())
    store.dispatch(getKeysRequested({ connectionId: "preopen-conn" }))
    store.dispatch(sendRequested({ command: "INFO", connectionId: "preopen-conn" }))

    resolveToken("tok")
    await vi.waitFor(() => {
      expect(store.getState().keyBrowser["preopen-conn"].loading).toBe(false)
    })

    expect(store.getState().keyBrowser["preopen-conn"].error).toBe("handshake failed")
    expect(store.getState()[VALKEY.COMMAND.name].connections["preopen-conn"].pending).toBe(false)
    expect(store.getState()[VALKEY.COMMAND.name].connections["preopen-conn"].commands[0]).toMatchObject({
      command: "INFO",
      isFulfilled: false,
      error: "handshake failed",
    })
  })

  it("resumes paused retries when the exported wsconnection/resumeRetries action is dispatched", async () => {
    vi.useFakeTimers()
    vi.stubEnv("VITE_VALKEY_ADMIN_WS_URL", "")
    Object.defineProperty(window, "location", {
      value: new URL("file:///app/dist/index.html"),
      configurable: true,
      writable: true,
    })

    const getWsToken = vi.fn().mockRejectedValueOnce(new Error("transient")).mockResolvedValue("ok-token")
    window.valkeyAdminRuntime = { getWsToken }

    const store = makeStore()
    subscriptions.push(wsConnectionEpic(store).subscribe())

    store.dispatch(pauseRetries())
    store.dispatch(wsConnectPending())

    await vi.advanceTimersByTimeAsync(10_000)
    expect(getWsToken).toHaveBeenCalledTimes(1)

    store.dispatch(resumeRetries())
    await vi.advanceTimersByTimeAsync(5_000)
    expect(getWsToken).toHaveBeenCalledTimes(2)
  })

  it("tracks and rejects requests sent while WebSocket handshake is pending if handshake fails", async () => {
    vi.stubEnv("VITE_VALKEY_ADMIN_WS_URL", "ws://localhost:8080")
    const handshake$ = new Subject<unknown>()
    nextSocketObservable = () => handshake$

    const store = makeStore()
    subscriptions.push(wsConnectionEpic(store).subscribe())
    subscriptions.push(connectionEpic(store).subscribe())
    subscriptions.push(sendRequestEpic(store).subscribe())
    subscriptions.push(keyBrowserEpic(store).subscribe())

    store.dispatch(wsConnectPending())
    await vi.waitFor(() => {
      expect(mockedSocketInstances).toHaveLength(1)
    })

    // Socket instance exists, but openObserver has not fired yet (handshake pending).
    store.dispatch(getKeysRequested({ connectionId: "handshake-conn" }))
    store.dispatch(sendRequested({ command: "PING", connectionId: "handshake-conn" }))
    const discoveryAction = discoveryEndpointPending({
      discoveryId: "handshake-disc",
      connectionDetails: {
        host: "127.0.0.1",
        port: "6379",
        tls: false,
        verifyTlsCertificate: false,
        endpointType: "node",
        db: 0,
      },
    })
    store.dispatch(discoveryAction)

    expect(mockedSocketInstances[0].next).toHaveBeenCalledTimes(3)
    expect(store.getState().keyBrowser["handshake-conn"].loading).toBe(true)
    expect(store.getState()[VALKEY.COMMAND.name].connections["handshake-conn"].pending).toBe(true)
    expect(store.getState()[VALKEY.TOPOLOGY.name].discoveries["handshake-disc"].status).toBe("pending")

    handshake$.error(new Error("handshake rejected"))

    expect(store.getState().keyBrowser["handshake-conn"].loading).toBe(false)
    expect(store.getState().keyBrowser["handshake-conn"].error).toBe("handshake rejected")
    expect(store.getState()[VALKEY.COMMAND.name].connections["handshake-conn"].pending).toBe(false)
    expect(store.getState()[VALKEY.COMMAND.name].connections["handshake-conn"].commands[0]).toMatchObject({
      command: "PING",
      isFulfilled: false,
      error: "handshake rejected",
    })
    expect(store.getState()[VALKEY.TOPOLOGY.name].discoveries["handshake-disc"].status).toBe("rejected")
    expect(store.getState()[VALKEY.TOPOLOGY.name].discoveries["handshake-disc"].errorMessage).toBe("handshake rejected")
  })

  it("clears pre-open tracked requests on open so a later socket close does not reject them", async () => {
    vi.stubEnv("VITE_VALKEY_ADMIN_WS_URL", "ws://localhost:8080")
    const socketStream$ = new Subject<unknown>()
    nextSocketObservable = () => socketStream$

    const store = makeStore()
    subscriptions.push(wsConnectionEpic(store).subscribe())
    subscriptions.push(keyBrowserEpic(store).subscribe())

    store.dispatch(wsConnectPending())
    await vi.waitFor(() => {
      expect(mockedSocketInstances).toHaveLength(1)
    })

    store.dispatch(getKeysRequested({ connectionId: "open-then-close-conn" }))
    expect(mockedSocketInstances[0].next).toHaveBeenCalledTimes(1)

    mockedSocketInstances[0].openObserver?.next({})
    mockedSocketInstances[0].closeObserver?.next({})

    expect(store.getState().keyBrowser["open-then-close-conn"].loading).toBe(true)
    expect(store.getState().keyBrowser["open-then-close-conn"].error).toBeNull()
  })
})
