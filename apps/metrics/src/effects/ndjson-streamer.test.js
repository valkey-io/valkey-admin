import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { createAsyncIterator, createNdjsonLines } from "../__tests__/test-helpers.js"

// Mock node modules
vi.mock("node:fs", () => ({
  default: {
    existsSync: vi.fn(),
    createReadStream: vi.fn(),
    promises: {
      readdir: vi.fn(),
      stat: vi.fn(),
    },
  },
}))

vi.mock("node:readline", () => ({
  default: {
    createInterface: vi.fn(),
  },
}))

// The streamer reads its directory from the loaded config (which already folds
// in DATA_DIR), so tests drive it through the config module.
const mockConfig = { server: { data_dir: "/test/data" } }
vi.mock("../config.js", () => ({
  getConfig: () => mockConfig,
}))

describe("ndjson-streamer", () => {
  let fs
  let readline

  beforeEach(async () => {
    vi.resetModules()
    fs = (await import("node:fs")).default
    readline = (await import("node:readline")).default

    // Default mocks - only today's file exists
    const today = new Date().toISOString().slice(0, 10).replace(/-/g, "")

    fs.promises.stat.mockResolvedValue({ birthtime: new Date() })

    fs.promises.readdir.mockResolvedValue([
      `test_prefix_${today}_0.ndjson`,
      `memory_${today}_0.ndjson`,
      `cpu_${today}_0.ndjson`,
      `slowlog_len_${today}_0.ndjson`,
      `commandlog_slow_${today}_0.ndjson`,
      `commandlog_large_reply_${today}_0.ndjson`,
      `commandlog_large_request_${today}_0.ndjson`,
      `monitor_${today}_0.ndjson`,
    ])

    fs.existsSync.mockImplementation((file) => {
      if (!file.includes(`_${today}`)) {
        return false
      }
      return true
    })

    fs.createReadStream.mockImplementation((filePath) => {
      // Yesterday's file throws ENOENT
      if (!filePath.includes(`_${today}`)) {
        const err = new Error("ENOENT: no such file or directory")
        err.code = "ENOENT"
        throw err
      }
      // Today's file returns stream
      return {
        destroy: vi.fn(),
      }
    })
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  describe("streamNdjson", () => {
    it("reads the files of the dir option in place of the data dir", async () => {
      readline.createInterface.mockReturnValue(createAsyncIterator(createNdjsonLines(2)))

      const { streamNdjson } = await import("./ndjson-streamer.js")
      const result = await streamNdjson("test_prefix", { dir: "/test/data/node-a" })

      expect(fs.promises.readdir).toHaveBeenCalledWith("/test/data/node-a")
      expect(fs.createReadStream.mock.calls[0][0]).toMatch(/^\/test\/data\/node-a\/test_prefix_/)
      expect(result).toHaveLength(2)
    })

    it("returns no rows for a node dir that does not exist yet", async () => {
      const missing = Object.assign(new Error("ENOENT"), { code: "ENOENT" })
      fs.promises.readdir.mockRejectedValueOnce(missing)

      const { memory } = await import("./ndjson-streamer.js")
      await expect(memory({ dir: "/test/data/new-node" })).resolves.toEqual([])
    })

    it("still fails for another read error", async () => {
      fs.promises.readdir.mockRejectedValueOnce(Object.assign(new Error("EACCES"), { code: "EACCES" }))

      const { streamNdjson } = await import("./ndjson-streamer.js")
      await expect(streamNdjson("test_prefix", { dir: "/test/data/node-a" })).rejects.toThrow("EACCES")
    })

    it("reads today's file when the filesystem records no creation time, as in Docker", async () => {
      fs.promises.stat.mockResolvedValue({ birthtime: new Date(0), mtime: new Date() })
      readline.createInterface.mockReturnValue(createAsyncIterator(createNdjsonLines(3)))

      const { streamNdjson } = await import("./ndjson-streamer.js")
      const result = await streamNdjson("test_prefix")

      expect(fs.createReadStream).toHaveBeenCalledTimes(1)
      expect(result).toHaveLength(3)
    })

    it("should read from yesterday and today files", async () => {
      const lines = createNdjsonLines(5)
      readline.createInterface.mockReturnValue(createAsyncIterator(lines))

      const { streamNdjson } = await import("./ndjson-streamer.js")
      const result = await streamNdjson("test_prefix")

      // Should try to read only today file (createReadStream called once)
      expect(fs.createReadStream).toHaveBeenCalledTimes(1)
      expect(fs.createReadStream.mock.calls[0][0]).toContain("test_prefix_")

      expect(result).toHaveLength(5)
    })

    it("should apply filterFn correctly", async () => {
      const lines = [
        JSON.stringify({ ts: 1000, metric: "test", value: 10 }),
        JSON.stringify({ ts: 1001, metric: "test", value: 20 }),
        JSON.stringify({ ts: 1002, metric: "test", value: 30 }),
      ]

      readline.createInterface.mockReturnValue(createAsyncIterator(lines))

      const { streamNdjson } = await import("./ndjson-streamer.js")

      // Filter out values less than 25
      const result = await streamNdjson("test", {
        filterFn: (obj) => obj.value >= 25,
      })

      expect(result).toHaveLength(1)
      expect(result[0].value).toBe(30)
    })

    it("should apply mapFn transformation", async () => {
      const lines = [
        JSON.stringify({ ts: 1000, metric: "test", value: 10 }),
        JSON.stringify({ ts: 1001, metric: "test", value: 20 }),
      ]

      readline.createInterface.mockReturnValue(createAsyncIterator(lines))

      const { streamNdjson } = await import("./ndjson-streamer.js")

      // Map to double the value
      const result = await streamNdjson("test", {
        mapFn: (obj) => ({ ...obj, value: obj.value * 2 }),
      })

      expect(result[0].value).toBe(20)
      expect(result[1].value).toBe(40)
    })

    it("should apply custom reducer", async () => {
      const lines = [
        JSON.stringify({ ts: 1000, metric: "test", value: 10 }),
        JSON.stringify({ ts: 1001, metric: "test", value: 20 }),
        JSON.stringify({ ts: 1002, metric: "test", value: 30 }),
      ]

      readline.createInterface.mockReturnValue(createAsyncIterator(lines))

      const { streamNdjson } = await import("./ndjson-streamer.js")

      // Sum all values
      const result = await streamNdjson("test", {
        reducer: (acc, curr) => acc + curr.value,
        seed: 0,
      })

      expect(result).toBe(60)
    })

    it("should respect limit parameter", async () => {
      const lines = createNdjsonLines(100)
      readline.createInterface.mockReturnValue(createAsyncIterator(lines))

      const { streamNdjson } = await import("./ndjson-streamer.js")
      const result = await streamNdjson("test", { limit: 10 })

      expect(result).toHaveLength(10)
    })

    it("should call finalize hook after reduction", async () => {
      const lines = createNdjsonLines(5)
      readline.createInterface.mockReturnValue(createAsyncIterator(lines))

      const { streamNdjson } = await import("./ndjson-streamer.js")

      const finalize = vi.fn((acc) => [...acc, { finalized: true }])

      await streamNdjson("test", { finalize })

      expect(finalize).toHaveBeenCalledTimes(1)
    })

    it("should handle malformed JSON lines gracefully", async () => {
      const lines = [
        JSON.stringify({ ts: 1000, value: 10 }),
        "{ invalid json }",
        JSON.stringify({ ts: 1001, value: 20 }),
        "not json at all",
        JSON.stringify({ ts: 1002, value: 30 }),
      ]

      readline.createInterface.mockReturnValue(createAsyncIterator(lines))

      const { streamNdjson } = await import("./ndjson-streamer.js")
      const result = await streamNdjson("test")

      // Should only return the 3 valid lines
      expect(result).toHaveLength(3)
      expect(result[0].value).toBe(10)
      expect(result[1].value).toBe(20)
      expect(result[2].value).toBe(30)
    })

    it("should return array when no options provided", async () => {
      const lines = createNdjsonLines(3)
      readline.createInterface.mockReturnValue(createAsyncIterator(lines))

      const { streamNdjson } = await import("./ndjson-streamer.js")
      const result = await streamNdjson("test")

      expect(Array.isArray(result)).toBe(true)
      expect(result).toHaveLength(3)
    })

    it("should skip empty lines", async () => {
      const lines = [
        JSON.stringify({ ts: 1000, value: 10 }),
        "",
        "   ",
        JSON.stringify({ ts: 1001, value: 20 }),
        "\t",
        JSON.stringify({ ts: 1002, value: 30 }),
      ]

      readline.createInterface.mockReturnValue(createAsyncIterator(lines))

      const { streamNdjson } = await import("./ndjson-streamer.js")
      const result = await streamNdjson("test")

      expect(result).toHaveLength(3)
    })

    it("should correctly construct file paths with YYYYMMDD_SEQ format", async () => {
      const today = new Date().toISOString().slice(0, 10).replace(/-/g, "")
      fs.promises.readdir.mockResolvedValue([`my_metric_${today}_0.ndjson`])

      const lines = createNdjsonLines(1)
      readline.createInterface.mockReturnValue(createAsyncIterator(lines))

      const { streamNdjson } = await import("./ndjson-streamer.js")
      await streamNdjson("my_metric")

      // Check that files follow the pattern: my_metric_YYYYMMDD_SEQ.ndjson
      const file1 = fs.createReadStream.mock.calls[0][0]

      expect(file1).toMatch(/my_metric_\d{8}_\d+\.ndjson$/)
    })

    it("should read from the data dir resolved in config", async () => {
      mockConfig.server.data_dir = "/custom/data/dir"

      const today = new Date().toISOString().slice(0, 10).replace(/-/g, "")
      fs.promises.readdir.mockResolvedValue([`test_${today}_0.ndjson`])

      const lines = createNdjsonLines(1)
      readline.createInterface.mockReturnValue(createAsyncIterator(lines))

      const { streamNdjson } = await import("./ndjson-streamer.js")
      await streamNdjson("test")

      const file1 = fs.createReadStream.mock.calls[0][0]
      expect(file1).toContain("/custom/data/dir")

      mockConfig.server.data_dir = "/test/data"
    })
  })

  describe("exported convenience functions", () => {
    it("should export named functions for each metric type", async () => {
      const lines = createNdjsonLines(1)
      readline.createInterface.mockReturnValue(createAsyncIterator(lines))

      const {
        memory,
        cpu,
        slowlog_len,
        commandlog_slow,
        commandlog_large_reply,
        commandlog_large_request,
        monitor,
      } = await import("./ndjson-streamer.js")

      expect(typeof memory).toBe("function")
      expect(typeof cpu).toBe("function")
      expect(typeof slowlog_len).toBe("function")
      expect(typeof commandlog_slow).toBe("function")
      expect(typeof commandlog_large_reply).toBe("function")
      expect(typeof commandlog_large_request).toBe("function")
      expect(typeof monitor).toBe("function")

      // Test that they work
      const result = await memory()
      expect(Array.isArray(result)).toBe(true)
    })
  })
})
