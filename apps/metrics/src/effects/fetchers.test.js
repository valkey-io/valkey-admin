import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
vi.mock("@valkey/valkey-glide", () => ({
  GlideClusterClient: class GlideClusterClient {},
  InfoOptions: { Memory: "memory", Keyspace: "keyspace", Cpu: "cpu" },
  Decoder: { Bytes: 0, String: 1 },
}))

import { createMockValkeyClient } from "../__tests__/test-helpers.js"
import { makeNodeFetcher } from "./fetchers.js"

const TARGET = { nodeId: "solo", host: "127.0.0.1", port: 6379 }

/**
 * The fetcher of one standalone node, with the rows of each epic as before:
 * the memory and cpu epics read the sections of one INFO call each.
 */
const makeFetcher = (client, { onInfo } = {}) => {
  const fetcher = makeNodeFetcher(client, {
    targets: () => [TARGET],
    isCluster: false,
    onInfo: onInfo && ((_target, kind, data) => onInfo(kind, data)),
  })
  const rowsOf = (items) => items.map(({ row }) => row)
  return Object.fromEntries(Object.entries(fetcher).map(([epic, run]) => [epic, async (...args) => rowsOf(await run(...args))]))
}

describe("fetchers", () => {
  let client
  let fetcher

  beforeEach(() => {
    client = createMockValkeyClient()
    fetcher = makeFetcher(client)
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2024-01-01T00:00:00.000Z"))
  })

  afterEach(() => {
    vi.useRealTimers()
    delete process.env.VALKEY_HOST
    delete process.env.VALKEY_PORT
  })

  describe("memory", () => {
    it("should parse INFO MEMORY output correctly", async () => {
      client.info
        .mockResolvedValueOnce(`${`used_memory:800000
allocator_active:900000
allocator_resident:1000000
used_memory_peak:1100000
used_memory_dataset:500000
used_memory_overhead:300000
used_memory_dataset_perc:62.5%
mem_fragmentation_ratio:1.25
mem_fragmentation_bytes:250000
allocator_rss_ratio:1.11`}\n${"db0:keys=50,expires=0,avg_ttl=0"}`)

      const result = await fetcher.memory()

      expect(result.find((r) => r.metric === "used_memory")?.value).toBe(800000)
      expect(result.find((r) => r.metric === "peak_allocated")?.value).toBe(1100000)
      expect(result.find((r) => r.metric === "dataset_percentage")?.value).toBe(62.5)
      expect(result.find((r) => r.metric === "fragmentation")?.value).toBe(1.25)
      expect(result.find((r) => r.metric === "keys_count_db0")?.value).toBe(50)
    })

    it("stores the key count of each database, and divides the dataset by the keys of every database", async () => {
      client.info.mockResolvedValueOnce(
        "used_memory_dataset:900\r\n# Keyspace\r\ndb0:keys=10,expires=0,avg_ttl=0\r\ndb3:keys=20,expires=1,avg_ttl=0\r\n",
      )
      const result = await fetcher.memory()
      expect(result.find((r) => r.metric === "keys_count_db0")?.value).toBe(10)
      expect(result.find((r) => r.metric === "keys_count_db3")?.value).toBe(20)
      expect(result.find((r) => r.metric === "keys_count")).toBeUndefined()
      expect(result.find((r) => r.metric === "keys_bytes_per_key")?.value).toBe(30)
    })

    it("should derive bytes per key when key count is available", async () => {
      client.info
        .mockResolvedValueOnce(`${`used_memory_dataset:800000
used_memory:900000`}\n${"db0:keys=100,expires=0,avg_ttl=0"}`)

      const result = await fetcher.memory()

      expect(result.find((r) => r.metric === "keys_bytes_per_key")?.value).toBe(8000)
    })

    it("should filter out non-numeric values", async () => {
      client.info
        .mockResolvedValueOnce(`${`used_memory:800000
allocator_active:not-a-number
mem_fragmentation_ratio:1.25`}\n${""}`)

      const result = await fetcher.memory()

      expect(result).toHaveLength(2)
      expect(result.find((r) => r.metric === "used_memory")?.value).toBe(800000)
      expect(result.find((r) => r.metric === "fragmentation")?.value).toBe(1.25)
    })

    it("should return empty rows when INFO MEMORY is empty", async () => {
      client.info.mockResolvedValueOnce(`${""}\n${""}`)

      const result = await fetcher.memory()

      expect(result).toEqual([])
    })

    it("should add timestamp to all rows", async () => {
      client.info
        .mockResolvedValueOnce(`${"used_memory:100\nused_memory_peak:200"}\n${""}`)

      const result = await fetcher.memory()

      expect(result.every((r) => r.ts === Date.now())).toBe(true)
    })

  })

  describe("cpu", () => {
    it("should parse INFO CPU output correctly", async () => {
      client.info.mockResolvedValue(
        `used_cpu_sys:10.5
        used_cpu_user:20.3
        used_cpu_sys_children:0.1`,
      )

      const result = await fetcher.cpu()

      expect(result).toHaveLength(3)
      expect(result.find((r) => r.metric === "used_cpu_sys").value).toBe(10.5)
      expect(result.find((r) => r.metric === "used_cpu_user").value).toBe(20.3)
      expect(
        result.find((r) => r.metric === "used_cpu_sys_children").value,
      ).toBe(0.1)
    })

    it("should filter out section headers", async () => {
      client.info.mockResolvedValue(
        `# CPU
        used_cpu_sys:10.5
        # Another Section
        used_cpu_user:20.3`,
      )

      const result = await fetcher.cpu()

      // Should only have 2 metrics, not the headers
      expect(result).toHaveLength(2)
      expect(result.every((r) => !r.metric.startsWith("#"))).toBe(true)
    })

    it("should filter out empty lines", async () => {
      client.info.mockResolvedValue(
        `used_cpu_sys:10.5

        used_cpu_user:20.3

        used_cpu_sys_children:0.1`,
      )

      const result = await fetcher.cpu()

      expect(result).toHaveLength(3)
    })

    it("should handle CRLF and LF line endings", async () => {
      // Test with CRLF
      client.info.mockResolvedValue(
        "used_cpu_sys:10.5\r\nused_cpu_user:20.3\r\n",
      )
      let result = await fetcher.cpu()
      expect(result).toHaveLength(2)

      // Test with LF
      client.info.mockResolvedValue("used_cpu_sys:10.5\nused_cpu_user:20.3\n")
      result = await fetcher.cpu()
      expect(result).toHaveLength(2)
    })

    it("should filter non-numeric values", async () => {
      client.info.mockResolvedValue(
        `used_cpu_sys:10.5
        invalid_metric:not-a-number
        used_cpu_user:20.3
        another_invalid:abc`,
      )

      const result = await fetcher.cpu()

      expect(result).toHaveLength(2)
      expect(result.find((r) => r.metric === "used_cpu_sys")).toBeTruthy()
      expect(result.find((r) => r.metric === "used_cpu_user")).toBeTruthy()
      expect(result.find((r) => r.metric === "invalid_metric")).toBeFalsy()
    })

  })

  describe("onInfo hook", () => {
    const memoryReply = `used_memory:800000
used_memory_peak:1100000
used_memory_dataset:500000
used_memory_overhead:300000
used_memory_dataset_perc:62.5%
mem_fragmentation_ratio:1.25
maxmemory_policy:noeviction`
    const keyspaceReply = "# Keyspace\r\ndb0:keys=50,expires=3,avg_ttl=0\r\ndb2:keys=7,expires=0,avg_ttl=0\r\n"
    const cpuReply = "# CPU\r\nused_cpu_sys:10.5\r\nused_cpu_user:20.3\r\nused_cpu_sys_children:0.1\r\n"

    const runMemory = async (f) => {
      client.info.mockReset()
      client.info.mockResolvedValueOnce(`${memoryReply}\n${keyspaceReply}`)
      return f.memory()
    }
    const runCpu = async (f) => {
      client.info.mockReset()
      client.info.mockResolvedValueOnce(cpuReply)
      return f.cpu()
    }

    it("passes the parsed INFO MEMORY map and the keyspace to onInfo", async () => {
      const onInfo = vi.fn()
      await runMemory(makeFetcher(client, { onInfo }))

      expect(onInfo).toHaveBeenCalledTimes(1)
      const [kind, data] = onInfo.mock.calls[0]
      expect(kind).toBe("memory")
      expect(data.memory).toMatchObject({ used_memory: "800000", maxmemory_policy: "noeviction" })
      expect(data.keyspace).toEqual({ 0: { keys: 50, expires: 3 }, 2: { keys: 7, expires: 0 } })
    })

    it("passes the parsed INFO CPU map to onInfo", async () => {
      const onInfo = vi.fn()
      await runCpu(makeFetcher(client, { onInfo }))

      expect(onInfo).toHaveBeenCalledWith("cpu", { used_cpu_sys: "10.5", used_cpu_user: "20.3", used_cpu_sys_children: "0.1" })
    })

    it("returns the same rows with and without onInfo", async () => {
      const withoutHook = makeFetcher(client)
      const withHook = makeFetcher(client, { onInfo: vi.fn() })

      expect(await runMemory(withHook)).toEqual(await runMemory(withoutHook))
      expect(await runCpu(withHook)).toEqual(await runCpu(withoutHook))
    })

    it("does not add INFO calls when onInfo is set", async () => {
      const withHook = makeFetcher(client, { onInfo: vi.fn() })

      // One INFO with the memory and keyspace sections, as without the hook.
      await runMemory(withHook)
      expect(client.info).toHaveBeenCalledTimes(1)
      await runCpu(withHook)
      expect(client.info).toHaveBeenCalledTimes(1)
    })

    it("still returns the rows when onInfo throws", async () => {
      const expectedMemory = await runMemory(makeFetcher(client))
      const expectedCpu = await runCpu(makeFetcher(client))
      const throwing = makeFetcher(client, { onInfo: () => { throw new Error("hook failed") } })
      const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true)

      try {
        await expect(runMemory(throwing)).resolves.toEqual(expectedMemory)
        await expect(runCpu(throwing)).resolves.toEqual(expectedCpu)
        expect(stderr.mock.calls.map(([line]) => String(line)).join("")).toContain("hook failed")
      } finally {
        stderr.mockRestore()
      }
    })
  })

  describe("client names of user connections in command logs", () => {
    it("masks each user client name in the client field and in the arguments", async () => {
      const nonce = `valkey_admin_${"0a".repeat(12)}`
      client.customCommand.mockResolvedValue([
        [1, 1672531200, 150, [Buffer.from("CLIENT"), Buffer.from("SETNAME"), Buffer.from(nonce)],
          Buffer.from("10.0.0.9:5000"), Buffer.from(nonce)],
        [2, 1672531200, 150, [Buffer.from("GET"), Buffer.from(`k:${nonce}:x`)], Buffer.from("10.0.0.9:5001"), Buffer.from("valkey_admin_collector_prod")],
      ])
      const [row] = await fetcher.commandlog_slow()
      expect(JSON.stringify(row)).not.toContain(nonce)
      expect(row.values[0].client).toBe("valkey_admin_…")
      expect(row.values[0].argv).toEqual(["CLIENT", "SETNAME", "valkey_admin_…"])
      expect(row.values[1].argv).toEqual(["GET", "k:valkey_admin_…:x"])
      expect(row.values[1].client).toBe("valkey_admin_collector_prod")
    })
  })

  describe("commandlog_slow", () => {
    it("turns a bytes reply into text, with \\x escapes for bytes that are not UTF-8", async () => {
      client.customCommand.mockResolvedValue([
        [7, 1672531200, 150, [Buffer.from("SET"), Buffer.from([0xff, 0xfe]), Buffer.from("é")],
          Buffer.from("127.0.0.1:5000"), Buffer.from("cli")],
      ])
      const [row] = await fetcher.commandlog_slow()
      expect(row.values[0]).toMatchObject({
        id: "7",
        duration_us: 150,
        argv: ["SET", "\\xff\\xfe", "é"],
        addr: "127.0.0.1:5000",
        client: "cli",
      })
    })

    it("should parse slow command log entries", async () => {
      const mockEntries = [
        [1, 1672531200, 1500, ["GET", "mykey"], "127.0.0.1:6379", "client1"],
        [
          2,
          1672531201,
          2000,
          ["SET", "mykey", "value"],
          "127.0.0.1:6379",
          "client2",
        ],
      ]

      client.customCommand.mockResolvedValue(mockEntries)

      const result = await fetcher.commandlog_slow(50)

      expect(client.customCommand).toHaveBeenCalledWith([
        "COMMANDLOG",
        "GET",
        "50",
        "slow",
      ], { decoder: 0 })
      expect(result).toHaveLength(1)
      expect(result[0].ts).toBe(Date.now())
      expect(result[0].metric).toBe("commandlog_slow")
      expect(result[0].values).toHaveLength(2)
    })

    it("should use correct COMMANDLOG type constant", async () => {
      client.customCommand.mockResolvedValue([])

      await fetcher.commandlog_slow()

      expect(client.customCommand).toHaveBeenCalledWith(
        expect.arrayContaining(["slow"]),
        { decoder: 0 },
      )
    })

    it("should return single row with array of values", async () => {
      const mockEntries = [
        [1, 1672531200, 1500, ["GET", "key"], "127.0.0.1:6379", "client"],
      ]

      client.customCommand.mockResolvedValue(mockEntries)

      const result = await fetcher.commandlog_slow()

      expect(result).toHaveLength(1)
      expect(Array.isArray(result[0].values)).toBe(true)
      expect(result[0].values).toHaveLength(1)
    })

    it("should handle empty response", async () => {
      client.customCommand.mockResolvedValue([])

      const result = await fetcher.commandlog_slow()

      expect(result).toHaveLength(1)
      expect(result[0].values).toHaveLength(0)
    })
  })

  describe("commandlog_large_reply", () => {
    it("should parse large reply entries", async () => {
      const mockEntries = [
        [1, 1672531200, 1024000, ["LRANGE", "list", "0", "-1"], "", ""],
      ]

      client.customCommand.mockResolvedValue(mockEntries)

      const result = await fetcher.commandlog_large_reply(50)

      const callArgs = client.customCommand.mock.calls[0][0]
      expect(callArgs[0]).toBe("COMMANDLOG")
      expect(callArgs[1]).toBe("GET")
      expect(callArgs[2]).toBe("50")
      expect(callArgs[3]).toBe("large-reply")
      expect(result[0].metric).toBe("commandlog_large_reply")
      expect(result[0].values).toHaveLength(1)
    })

    it("should use correct constant", async () => {
      client.customCommand.mockResolvedValue([])

      await fetcher.commandlog_large_reply()

      const callArgs = client.customCommand.mock.calls[0][0]
      expect(callArgs).toContain("large-reply")
    })
  })

  describe("commandlog_large_request", () => {
    it("should parse large request entries", async () => {
      const mockEntries = [
        [
          1,
          1672531200,
          1024000,
          ["SET", "key", "very-long-value"],
          "127.0.0.1:6379",
          "client",
        ],
      ]

      client.customCommand.mockResolvedValue(mockEntries)

      const result = await fetcher.commandlog_large_request(50)

      const callArgs = client.customCommand.mock.calls[0][0]
      expect(callArgs[0]).toBe("COMMANDLOG")
      expect(callArgs[1]).toBe("GET")
      expect(callArgs[2]).toBe("50")
      expect(callArgs[3]).toBe("large-request")
      expect(result[0].metric).toBe("commandlog_large_request")
      expect(result[0].values).toHaveLength(1)
    })

    it("should use correct constant", async () => {
      client.customCommand.mockResolvedValue([])

      await fetcher.commandlog_large_request()

      const callArgs = client.customCommand.mock.calls[0][0]
      expect(callArgs).toContain("large-request")
    })
  })
})
