import { describe, expect, it, vi } from "vitest"

vi.mock("@valkey/valkey-glide", () => {
  class GlideClusterClient {}
  return { GlideClusterClient }
})

import { GlideClusterClient } from "@valkey/valkey-glide"
import { pollInfo } from "./poll-info.js"

/**
 * The contract of `pollInfo`. The Glide 2.7 implementation must pass this
 * same file: one entry for each target, keyed by "host:port", with a string
 * for a reply and an Error for a timeout or a connection error.
 */

class TimeoutError extends Error {}
class ConnectionError extends Error {}

const targets = [
  { nodeId: "10-0-0-1-7001", host: "10.0.0.1", port: 7001 },
  { nodeId: "10-0-0-1-7002", host: "10.0.0.1", port: 7002 },
  { nodeId: "10-0-0-1-7003", host: "10.0.0.1", port: 7003 },
]

const clusterClient = (byPort) => {
  const client = Object.create(GlideClusterClient.prototype)
  client.info = vi.fn(async ({ route }) => {
    const answer = byPort[route.port]
    if (answer instanceof Error) throw answer
    return answer
  })
  return client
}

describe("pollInfo (cluster client)", () => {
  it("sends one routed INFO to each target, with the sections", async () => {
    const client = clusterClient({ 7001: "a", 7002: "b", 7003: "c" })
    await pollInfo(client, targets, ["memory", "keyspace"])
    expect(client.info).toHaveBeenCalledTimes(3)
    for (const { host, port } of targets) {
      expect(client.info).toHaveBeenCalledWith({ sections: ["memory", "keyspace"], route: { type: "routeByAddress", host, port } })
    }
  })

  it("returns one entry for each target: a string for a reply, an Error for a timeout or a connection error", async () => {
    const timeout = new TimeoutError("timed out")
    const refused = new ConnectionError("connection refused")
    const result = await pollInfo(clusterClient({ 7001: "used_memory:1", 7002: timeout, 7003: refused }), targets, ["cpu"])
    expect(result).toBeInstanceOf(Map)
    expect([...result.keys()]).toEqual(["10.0.0.1:7001", "10.0.0.1:7002", "10.0.0.1:7003"])
    expect(result.get("10.0.0.1:7001")).toBe("used_memory:1")
    expect(result.get("10.0.0.1:7002")).toBe(timeout)
    expect(result.get("10.0.0.1:7003")).toBe(refused)
  })

  it("does not wait for one slow node to answer the others", async () => {
    let release
    const client = clusterClient({ 7001: "a", 7003: "c" })
    client.info.mockImplementation(async ({ route }) => {
      if (route.port === 7002) return new Promise((resolve) => { release = resolve })
      return route.port === 7001 ? "a" : "c"
    })
    const pending = pollInfo(client, targets, ["cpu"])
    await Promise.resolve()
    expect(client.info).toHaveBeenCalledTimes(3)
    release("b")
    expect((await pending).get("10.0.0.1:7002")).toBe("b")
  })

  it("returns an empty Map for no targets", async () => {
    const client = clusterClient({})
    expect((await pollInfo(client, [], ["cpu"])).size).toBe(0)
    expect(client.info).not.toHaveBeenCalled()
  })
})

describe("pollInfo (standalone client)", () => {
  it("sends INFO with no route to the one target", async () => {
    const client = { info: vi.fn(async () => "used_cpu_sys:1") }
    const result = await pollInfo(client, [{ nodeId: "h-6379", host: "h", port: 6379 }], ["cpu"])
    expect(client.info).toHaveBeenCalledWith(["cpu"])
    expect([...result.entries()]).toEqual([["h:6379", "used_cpu_sys:1"]])
  })

  it("returns the Error for a failed INFO", async () => {
    const error = new TimeoutError("timed out")
    const client = { info: vi.fn(async () => { throw error }) }
    const result = await pollInfo(client, [{ nodeId: "h-6379", host: "h", port: 6379 }], ["cpu"])
    expect(result.get("h:6379")).toBe(error)
  })
})
