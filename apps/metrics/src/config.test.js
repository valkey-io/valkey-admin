import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { mockEnv } from "./__tests__/test-helpers.js"

// Mock node:fs and yaml modules
vi.mock("node:fs", () => ({
  default: {
    readFileSync: vi.fn(),
    writeFileSync: vi.fn(),
    renameSync: vi.fn(),
  },
}))

vi.mock("yaml", () => ({
  default: {
    parse: vi.fn(),
    stringify: vi.fn(),
    parseDocument: vi.fn(),
  },
}))

/**
 * Stand-in for a parsed YAML document. Only what the persist path touches:
 * `get("epics").items` to resolve an epic by name, `setIn` to patch a field,
 * and `toString` to serialize. Byte-level behaviour is covered against a real
 * parser in config-persistence.test.js.
 */
const mockDocument = (epicNames = ["monitor", "cpu"]) => ({
  setIn: vi.fn(),
  toString: () => "patched yaml",
  get: (key) => (key === "epics"
    ? { items: epicNames.map((name) => ({ get: (field) => (field === "name" ? name : undefined) })) }
    : undefined),
})

describe("config", () => {
  let fs
  let YAML
  let cleanupEnv

  beforeEach(async () => {
    // Reset modules to ensure clean state
    vi.resetModules()

    // Get mocked modules
    fs = (await import("node:fs")).default
    YAML = (await import("yaml")).default

    // Setup default mocks
    fs.readFileSync.mockReturnValue("")
    YAML.parse.mockReturnValue({})
    YAML.stringify.mockReturnValue("")
    YAML.parseDocument.mockImplementation(() => mockDocument())
  })

  afterEach(() => {
    vi.clearAllMocks()
    if (cleanupEnv) {
      cleanupEnv()
      cleanupEnv = null
    }
  })

  describe("collector settings from VALKEY_ADMIN_COLLECTOR_SETTINGS", () => {
    const base = {
      epics: [
        { name: "memory", poll_ms: 5000, data_retention_mb: 15, data_retention_days: 5 },
        { name: "monitor", monitoringDuration: 10000, monitoringInterval: 10000, maxCommandsPerRun: 1000000, cutoffFrequency: 100 },
      ],
    }

    it("merges each epic's fields onto the epic of the same name", async () => {
      YAML.parse.mockReturnValue(structuredClone(base))
      cleanupEnv = mockEnv({
        VALKEY_ADMIN_COLLECTOR_SETTINGS: JSON.stringify({
          epics: { memory: { poll_ms: 2000 }, monitor: { monitoringDuration: 3000, maxRunMs: 120000 } },
        }),
      })
      const { getConfig } = await import("./config.js")
      const config = getConfig()
      expect(config.epics.find((e) => e.name === "memory")).toMatchObject({ poll_ms: 2000, data_retention_mb: 15 })
      expect(config.epics.find((e) => e.name === "monitor")).toMatchObject({
        monitoringDuration: 3000, monitoringInterval: 10000, maxRunMs: 120000,
      })
    })

    it("ignores unknown epics and fields, and a value out of bounds, with a warning", async () => {
      YAML.parse.mockReturnValue(structuredClone(base))
      cleanupEnv = mockEnv({
        VALKEY_ADMIN_COLLECTOR_SETTINGS: JSON.stringify({
          epics: { nope: { poll_ms: 2000 }, __proto__: { poll_ms: 1 }, memory: { colour: "red", poll_ms: 1 } },
        }),
      })
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
      const { getConfig } = await import("./config.js")
      const config = getConfig()
      expect(config.epics.find((e) => e.name === "memory").poll_ms).toBe(5000)
      expect(config.epics.find((e) => e.name === "memory").colour).toBeUndefined()
      expect(config.epics.some((e) => e.name === "nope")).toBe(false)
      expect({}.poll_ms).toBeUndefined()
      expect(warn).toHaveBeenCalled()
      warn.mockRestore()
    })

    it("refuses settings that are not JSON", async () => {
      YAML.parse.mockReturnValue(structuredClone(base))
      cleanupEnv = mockEnv({ VALKEY_ADMIN_COLLECTOR_SETTINGS: "{not json" })
      const { getConfig } = await import("./config.js")
      expect(() => getConfig()).toThrow(/VALKEY_ADMIN_COLLECTOR_SETTINGS/)
    })

    it("scans database 0 when the settings name no databases, else the listed databases", async () => {
      YAML.parse.mockReturnValue(structuredClone(base))
      const { getConfig } = await import("./config.js")
      expect(getConfig().databases).toEqual([0])
      vi.resetModules()
      YAML.parse.mockReturnValue(structuredClone(base))
      cleanupEnv = mockEnv({ VALKEY_ADMIN_COLLECTOR_SETTINGS: JSON.stringify({ databases: [2, 0] }) })
      const again = await import("./config.js")
      expect(again.getConfig().databases).toEqual([2, 0])
    })

    it("refuses a databases list that is not valid", async () => {
      YAML.parse.mockReturnValue(structuredClone(base))
      cleanupEnv = mockEnv({ VALKEY_ADMIN_COLLECTOR_SETTINGS: JSON.stringify({ databases: [1, 1] }) })
      const { getConfig } = await import("./config.js")
      expect(() => getConfig()).toThrow(/databases/)
    })
  })

  describe("loadConfig", () => {
    it("should load and parse YAML from config file", async () => {
      const mockConfig = {
        valkey: { url: "valkey://localhost:6380" },
      }

      fs.readFileSync.mockReturnValue("valkey:\n  url: valkey://localhost:6380")
      YAML.parse.mockReturnValue(mockConfig)

      const { getConfig } = await import("./config.js")
      const config = getConfig()

      expect(fs.readFileSync).toHaveBeenCalled()
      expect(YAML.parse).toHaveBeenCalled()
      expect(config.valkey.url).toBe("valkey://localhost:6380")
    })

    it("should refuse to load an epic whose name is not a safe token", async () => {
      // The name becomes a filename prefix under data_dir, so an unsafe one is
      // a hard configuration error rather than something to work around.
      YAML.parse.mockReturnValue({ epics: [{ name: "../../etc/cron.d" }] })

      const { getConfig } = await import("./config.js")
      expect(() => getConfig()).toThrow(/Invalid epic name/)
    })

    it("should drop epics whose name is not a known kind", async () => {
      YAML.parse.mockReturnValue({
        epics: [{ name: "monitor" }, { name: "not_a_collector" }],
      })
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})

      const { getConfig } = await import("./config.js")
      const config = getConfig()

      expect(config.epics.map((e) => e.name)).toEqual(["monitor"])
      expect(consoleError).toHaveBeenCalledWith(expect.stringContaining("not_a_collector"))
      consoleError.mockRestore()
    })

    it("should drop an epic whose poll_ms is not an integer from 1000 to 3600000", async () => {
      YAML.parse.mockReturnValue({
        epics: [
          { name: "memory", poll_ms: 0 },
          { name: "cpu", poll_ms: -5 },
          { name: "commandlog_slow", poll_ms: "abc" },
          { name: "commandlog_large_reply", poll_ms: 1.5 },
          { name: "commandlog_large_request", poll_ms: 999 },
          { name: "slowlog_len", poll_ms: 3_600_001 },
          { name: "monitor" },
        ],
      })
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})

      const { getConfig } = await import("./config.js")
      const config = getConfig()

      expect(config.epics.map((e) => e.name)).toEqual(["monitor"])
      expect(consoleError).toHaveBeenCalledTimes(6)
      expect(consoleError).toHaveBeenCalledWith(
        expect.stringContaining("Ignoring epic \"memory\": poll_ms must be an integer from 1000 to 3600000, not 0"),
      )
      expect(consoleError).toHaveBeenCalledWith(expect.stringContaining("not \"abc\""))
      consoleError.mockRestore()
    })

    it("should keep an epic with a valid poll_ms, as a number", async () => {
      YAML.parse.mockReturnValue({
        epics: [
          { name: "memory", poll_ms: 1000 },
          { name: "cpu", poll_ms: "5000" },
          { name: "slowlog_len", poll_ms: 3_600_000 },
          { name: "commandlog_slow" },
          { name: "monitor", monitoringDuration: 10000 },
        ],
      })
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})

      const { getConfig } = await import("./config.js")
      const config = getConfig()

      expect(config.epics.map(({ name, poll_ms }) => [name, poll_ms])).toEqual([
        ["memory", 1000],
        ["cpu", 5000],
        ["slowlog_len", 3_600_000],
        ["commandlog_slow", undefined],
        ["monitor", undefined],
      ])
      expect(consoleError).not.toHaveBeenCalled()
      consoleError.mockRestore()
    })

    it("should apply default values when parsed config is empty", async () => {
      YAML.parse.mockReturnValue({})

      const { getConfig } = await import("./config.js")
      const config = getConfig()

      expect(config.server.port).toBe(3000)
      expect(config.server.data_dir).toBe("/app/data")
      expect(config.collector.batch_ms).toBe(60000)
      expect(config.collector.batch_max).toBe(500)
      expect(Array.isArray(config.epics)).toBe(true)
    })

    it("should override config with environment variables", async () => {
      cleanupEnv = mockEnv({
        PORT: "5000",
        DATA_DIR: "/env/data",
        BATCH_MS: "2000",
        BATCH_MAX: "200",
      })

      const { getConfig } = await import("./config.js")
      const config = getConfig()

      expect(config.server.port).toBe(5000)
      expect(config.server.data_dir).toBe("/env/data")
      expect(config.collector.batch_ms).toBe(2000)
      expect(config.collector.batch_max).toBe(200)
    })

    it("should handle CONFIG_PATH environment variable", async () => {
      cleanupEnv = mockEnv({
        CONFIG_PATH: "/custom/path/config.yml",
      })

      fs.readFileSync.mockReturnValue("{}")

      const { getConfig } = await import("./config.js")
      getConfig()

      expect(fs.readFileSync).toHaveBeenCalledWith(
        "/custom/path/config.yml",
        "utf8",
      )
    })

    it("should set logging environment variables from config", async () => {
      const mockConfig = {
        logging: { level: "debug", format: "json" },
      }

      YAML.parse.mockReturnValue(mockConfig)

      const { getConfig } = await import("./config.js")
      getConfig()

      expect(process.env.LOG_LEVEL).toBe("debug")
      expect(process.env.LOG_FORMAT).toBe("json")
    })

    it("should handle debug_metrics flag", async () => {
      const mockConfig = { debug_metrics: true }
      YAML.parse.mockReturnValue(mockConfig)

      const { getConfig } = await import("./config.js")
      getConfig()

      expect(process.env.DEBUG_METRICS).toBe("1")

      // Test false case
      vi.resetModules()
      delete process.env.DEBUG_METRICS

      YAML.parse.mockReturnValue({ debug_metrics: false })
      const { getConfig: getConfig2 } = await import("./config.js")
      getConfig2()

      expect(process.env.DEBUG_METRICS).toBe("0")
    })
  })
})
