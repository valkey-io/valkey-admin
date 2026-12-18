import { describe, expect, it, vi } from "vitest"

vi.mock("@valkey/valkey-glide", () => {
  class GlideClusterClient {}
  return {
    GlideClusterClient,
    InfoOptions: { Memory: "memory", Keyspace: "keyspace", Cpu: "cpu" },
    Decoder: { Bytes: 0, String: 1 },
  }
})

import { GlideClusterClient } from "@valkey/valkey-glide"
import { makeNodeFetcher } from "./fetchers.js"

const A = { nodeId: "10-0-0-1-7001", host: "10.0.0.1", port: 7001 }
const B = { nodeId: "10-0-0-2-7002", host: "10.0.0.2", port: 7002 }

const memoryInfo = (keys) => `# Memory\r\nused_memory:${keys * 100}\r\nused_memory_dataset:${keys * 50}\r\n# Keyspace\r\ndb0:keys=${keys},expires=0,avg_ttl=0\r\n`

const clusterClient = (handlers) => {
  const client = Object.create(GlideClusterClient.prototype)
  client.info = vi.fn(async ({ route }) => handlers.info(route.port))
  client.customCommand = vi.fn(async (args, options) => handlers.command(args, options))
  return client
}

describe("makeNodeFetcher", () => {
  it("returns the rows of each node with its nodeId, and skips a failed node", async () => {
    const client = clusterClient({
      info: (port) => {
        if (port === 7002) throw new Error("timed out")
        return memoryInfo(10)
      },
    })
    const onNodeResult = vi.fn()
    const fetcher = makeNodeFetcher(client, { targets: () => [A, B], isCluster: true, onNodeResult })
    const items = await fetcher.memory()
    expect(items.length).toBeGreaterThan(0)
    expect(new Set(items.map((i) => i.nodeId))).toEqual(new Set([A.nodeId]))
    expect(items.find((i) => i.row.metric === "keys_count_db0").row.value).toBe(10)
    expect(client.info).toHaveBeenCalledWith({
      sections: ["memory", "keyspace"], route: { type: "routeByAddress", host: "10.0.0.2", port: 7002 },
    })
    expect(onNodeResult).toHaveBeenCalledWith(A.nodeId, "memory", null, false)
    expect(onNodeResult).toHaveBeenCalledWith(B.nodeId, "memory", "timed out", false)
  })

  it("sends one INFO memory keyspace and one INFO cpu to each node", async () => {
    const client = clusterClient({ info: () => "used_cpu_sys:1.5\r\nused_cpu_user:2\r\n" })
    const fetcher = makeNodeFetcher(client, { targets: () => [A, B], isCluster: true })
    await fetcher.memory()
    await fetcher.cpu()
    expect(client.info).toHaveBeenCalledTimes(4)
    expect(client.info.mock.calls.map(([o]) => o.sections.join(" "))).toEqual(["memory keyspace", "memory keyspace", "cpu", "cpu"])
  })

  it("passes each node's INFO to the OTel hook with its target", async () => {
    const client = clusterClient({ info: () => "used_cpu_sys:1.5\r\n" })
    const onInfo = vi.fn()
    await makeNodeFetcher(client, { targets: () => [A, B], isCluster: true, onInfo }).cpu()
    expect(onInfo).toHaveBeenCalledWith(A, "cpu", expect.objectContaining({ used_cpu_sys: "1.5" }))
    expect(onInfo).toHaveBeenCalledWith(B, "cpu", expect.any(Object))
  })

  it("reads the command log of each node as bytes, with a route", async () => {
    const client = clusterClient({ command: async () => [] })
    const items = await makeNodeFetcher(client, { targets: () => [A, B], isCluster: true }).commandlog_slow(10)
    expect(items.map((i) => i.nodeId)).toEqual([A.nodeId, B.nodeId])
    expect(items[0].row).toMatchObject({ metric: "commandlog_slow", values: [] })
    expect(client.customCommand).toHaveBeenCalledWith(
      ["COMMANDLOG", "GET", "10", "slow"],
      { decoder: 0, route: { type: "routeByAddress", host: "10.0.0.1", port: 7001 } },
    )
  })

  it("logs a failing node once until it answers again", async () => {
    let fail = true
    const client = clusterClient({ info: () => { if (fail) throw new Error("down"); return "used_cpu_sys:1\r\n" } })
    const warn = vi.spyOn(process.stderr, "write").mockImplementation(() => true)
    const fetcher = makeNodeFetcher(client, { targets: () => [A], isCluster: true })
    await fetcher.cpu()
    await fetcher.cpu()
    const lines = () => warn.mock.calls.map(([line]) => String(line)).filter((line) => line.includes("10-0-0-1-7001"))
    expect(lines()).toHaveLength(1)
    fail = false
    await fetcher.cpu()
    fail = true
    await fetcher.cpu()
    expect(lines()).toHaveLength(2)
    warn.mockRestore()
  })

  it("uses no route with a standalone client", async () => {
    const client = { info: vi.fn(async () => "used_cpu_sys:1\r\n"), customCommand: vi.fn(async () => []) }
    const fetcher = makeNodeFetcher(client, { targets: () => [A], isCluster: false })
    const items = await fetcher.cpu()
    expect(items[0].nodeId).toBe(A.nodeId)
    expect(client.info).toHaveBeenCalledWith(["cpu"])
    await fetcher.commandlog_slow(5)
    expect(client.customCommand).toHaveBeenCalledWith(["COMMANDLOG", "GET", "5", "slow"], { decoder: 0 })
  })

  it("does nothing with no target", async () => {
    const client = clusterClient({ info: () => "" })
    expect(await makeNodeFetcher(client, { targets: () => [], isCluster: true }).memory()).toEqual([])
    expect(client.info).not.toHaveBeenCalled()
  })
})
