import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { mockEnv, createMockMonitor } from "../__tests__/test-helpers.js"

let mockMonitorGlobal = null
let mockValkeyInstances = []

// Mock iovalkey with a class. connectMonitor builds the monitor connection
// directly (`monitor: true`), so each instance is the monitor handle itself and
// shares its spies with the current mock monitor.
class MockValkey {
  constructor(options) {
    this.options = options
    mockValkeyInstances.push(this)
    const monitor = mockMonitorGlobal || createMockMonitor()
    this.on = monitor.on
    this.off = monitor.off
    this.disconnect = monitor.disconnect
    this.status = "wait"
  }
  once(event, listener) {
    if (event === "monitoring") this.onMonitoring = listener
    return this
  }
  async connect() {
    this.status = "monitoring"
    this.onMonitoring?.()
  }
}

vi.mock("iovalkey", () => {
  return {
    default: MockValkey,
  }
})

describe("monitor-stream", () => {
  let cleanupEnv
  let mockMonitor

  beforeEach(async () => {
    vi.resetModules()
    vi.clearAllMocks()
    vi.useFakeTimers()
    mockValkeyInstances = []

    // Setup mock monitor
    mockMonitor = createMockMonitor()
    mockMonitorGlobal = mockMonitor
  })

  afterEach(() => {
    vi.useRealTimers()
    if (cleanupEnv) {
      cleanupEnv()
      cleanupEnv = null
    }
  })

  describe("connectMonitor with connection options", () => {
    it("connects to the given node with the given account", async () => {
      cleanupEnv = mockEnv({ VALKEY_HOST: "envhost", VALKEY_PORT: "6379", VALKEY_PASSWORD: "envpass" })
      const { connectMonitor } = await import("./monitor-stream.js")

      await connectMonitor({ host: "10.0.0.2", port: 7002, username: "va_collector", password: "secret", tls: undefined })

      const instance = mockValkeyInstances[0]
      expect(instance.options).toMatchObject({
        host: "10.0.0.2", port: 7002, username: "va_collector", password: "secret", monitor: true, lazyConnect: true,
      })
    })
  })

  describe("collectLogs with an abort signal", () => {
    it("ends the run when the signal fires, before the duration", async () => {
      const { collectLogs } = await import("./monitor-stream.js")
      const { Subject } = await import("rxjs")
      const abort$ = new Subject()
      const handle = { monitor: createMockMonitor() }
      let done = false
      const pending = collectLogs(handle, { monitoringDuration: 10_000, maxCommandsPerRun: 100 }, abort$).then((rows) => {
        done = true
        return rows
      })
      const onMonitor = handle.monitor.on.mock.calls.find(([event]) => event === "monitor")[1]
      onMonitor(1, ["GET", "k"])
      await vi.advanceTimersByTimeAsync(100)
      expect(done).toBe(false)
      abort$.next()
      await vi.advanceTimersByTimeAsync(0)
      expect(done).toBe(true)
      expect(await pending).toEqual([{ ts: 1, args: ["GET", "k"] }])
      expect(handle.monitor.disconnect).toHaveBeenCalled()
    })

    it("keeps the database of each line as a number, and no database when iovalkey gives none", async () => {
      const { collectLogs } = await import("./monitor-stream.js")
      const { Subject } = await import("rxjs")
      const abort$ = new Subject()
      const handle = { monitor: createMockMonitor() }
      const pending = collectLogs(handle, { monitoringDuration: 10_000, maxCommandsPerRun: 100 }, abort$)
      const onMonitor = handle.monitor.on.mock.calls.find(([event]) => event === "monitor")[1]
      onMonitor(1, ["GET", "a"], "127.0.0.1:5000", "2")
      onMonitor(2, ["GET", "b"], "127.0.0.1:5000", "0")
      onMonitor(3, ["GET", "c"], "lua", undefined)
      abort$.next()
      await vi.advanceTimersByTimeAsync(0)
      expect(await pending).toEqual([
        { ts: 1, db: 2, args: ["GET", "a"] },
        { ts: 2, db: 0, args: ["GET", "b"] },
        { ts: 3, args: ["GET", "c"] },
      ])
    })

    it("ends the run, with no error, when the signal completes with no value", async () => {
      const { collectLogs } = await import("./monitor-stream.js")
      const { Subject } = await import("rxjs")
      const abort$ = new Subject()
      const handle = { monitor: createMockMonitor() }
      const pending = collectLogs(handle, { monitoringDuration: 10_000, maxCommandsPerRun: 100 }, abort$)
      abort$.complete()
      await vi.advanceTimersByTimeAsync(0)
      await expect(pending).resolves.toEqual([])
      expect(handle.monitor.disconnect).toHaveBeenCalled()
    })
  })
})
