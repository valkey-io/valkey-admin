import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@valkey/valkey-glide", () => {
  class GlideClusterClient {}
  return {
    GlideClusterClient,
    InfoOptions: { Memory: "memory", Keyspace: "keyspace", Cpu: "cpu" },
    Decoder: { Bytes: 0, String: 1 },
  }
})
vi.mock("../analyzers/scan-big-keys.js", () => ({ scanBigKeys: vi.fn() }))
vi.mock("../analyzers/calculate-hot-keys.js", () => ({ calculateHotKeysFromHotSlots: vi.fn() }))
vi.mock("../analyzers/enrich-hot-keys.js", () => ({ enrichHotKeys: vi.fn(() => async (pairs) => pairs.map((p) => [...p, 100, -1])) }))

import { GlideClusterClient } from "@valkey/valkey-glide"
import { calculateHotKeysFromHotSlots } from "../analyzers/calculate-hot-keys.js"
import { scanBigKeys } from "../analyzers/scan-big-keys.js"
import { FeatureUnavailable } from "../utils/errors.js"
import { makeNodeFetcher } from "./fetchers.js"

const A = { nodeId: "10-0-0-1-7001", host: "10.0.0.1", port: 7001 }
const B = { nodeId: "10-0-0-2-7002", host: "10.0.0.2", port: 7002 }
const routeOf = ({ host, port }) => ({ type: "routeByAddress", host, port })

const clusterClient = (policy = "allkeys-lfu") => {
  const client = Object.create(GlideClusterClient.prototype)
  client.info = vi.fn(async () => `# Memory\r\nmaxmemory_policy:${policy}\r\n`)
  return client
}

/** One client for each database, so a test sees which client scanned. */
const databaseClients = () => {
  const clients = new Map()
  const clientOf = vi.fn(async (db) => {
    if (!clients.has(db)) clients.set(db, { db })
    return clients.get(db)
  })
  return { clients, clientOf }
}

beforeEach(() => vi.clearAllMocks())

describe("bigkeys fetcher", () => {
  it("scans each database of each node with the client of that database, and stores one row for each", async () => {
    scanBigKeys.mockImplementation(async (dbClient, { route }) => ({
      keys: [{ key: `k-${dbClient.db}-${route.port}`, sizeBytes: 10 }], scanned: 3, totalKeys: 3, scannedAt: 1000 + dbClient.db,
    }))
    const { clientOf } = databaseClients()
    const fetcher = makeNodeFetcher(clusterClient(), {
      targets: () => [A, B], isCluster: true, databases: [0, 2], clientOf, topN: { bigkeys: 7 },
    })
    const items = await fetcher.bigkeys()
    expect(items.map(({ nodeId, row }) => [nodeId, row.db, row.ts])).toEqual([
      [A.nodeId, 0, 1000], [A.nodeId, 2, 1002], [B.nodeId, 0, 1000], [B.nodeId, 2, 1002],
    ])
    expect(items[1].row).toEqual({ db: 2, ts: 1002, keys: [{ key: "k-2-7001", sizeBytes: 10 }], scanned: 3, totalKeys: 3 })
    expect(scanBigKeys).toHaveBeenCalledWith({ db: 2 }, { topN: 7, route: routeOf(A) })
    expect(scanBigKeys.mock.calls.every(([, options]) => !("scanLimit" in options))).toBe(true)
  })

  it("scans the databases of one node one after another", async () => {
    let running = 0
    let most = 0
    scanBigKeys.mockImplementation(async () => {
      most = Math.max(most, ++running)
      await new Promise((resolve) => setTimeout(resolve, 5))
      running -= 1
      return { keys: [], scanned: 0, totalKeys: 0, scannedAt: 1 }
    })
    const { clientOf } = databaseClients()
    await makeNodeFetcher(clusterClient(), { targets: () => [A], isCluster: true, databases: [0, 1, 2], clientOf }).bigkeys()
    expect(most).toBe(1)
  })

  it("keeps the other databases when one fails, and fails the node when all fail", async () => {
    scanBigKeys.mockImplementation(async (dbClient) => {
      if (dbClient.db === 1) throw new Error("timed out")
      return { keys: [], scanned: 0, totalKeys: 0, scannedAt: 5 }
    })
    const onNodeResult = vi.fn()
    const { clientOf } = databaseClients()
    const fetcher = makeNodeFetcher(clusterClient(), { targets: () => [A], isCluster: true, databases: [0, 1], clientOf, onNodeResult })
    const rows = (await fetcher.bigkeys()).map(({ row }) => row)
    expect(rows).toEqual([
      { db: 0, ts: 5, keys: [], scanned: 0, totalKeys: 0 },
      { db: 1, ts: expect.any(Number), error: "timed out" },
    ])
    expect(onNodeResult).toHaveBeenLastCalledWith(A.nodeId, "bigkeys", null, false)

    scanBigKeys.mockRejectedValue(new Error("down"))
    expect(await fetcher.bigkeys()).toEqual([])
    expect(onNodeResult).toHaveBeenLastCalledWith(A.nodeId, "bigkeys", "down", false)
  })

  it("uses the main client and no route on a standalone node", async () => {
    scanBigKeys.mockResolvedValue({ keys: [], scanned: 0, totalKeys: 0, scannedAt: 1 })
    const client = { info: vi.fn() }
    await makeNodeFetcher(client, { targets: () => [A], isCluster: false }).bigkeys()
    expect(scanBigKeys).toHaveBeenCalledWith(client, { topN: 50, route: undefined })
  })
})

describe("hotslots fetcher", () => {
  it("stores the hot keys of each database, with the size, the TTL and the slot", async () => {
    calculateHotKeysFromHotSlots.mockResolvedValue([[Buffer.from("user:1"), 9, 42]])
    const { clientOf } = databaseClients()
    const items = await makeNodeFetcher(clusterClient(), {
      targets: () => [A], isCluster: true, databases: [0, 3], clientOf, topN: { hotslots: 20 },
    }).hotslots()
    expect(items.map(({ row }) => [row.db, row.hotKeys])).toEqual([
      [0, [["user:1", 9, 42, 100, -1]]], [3, [["user:1", 9, 42, 100, -1]]],
    ])
    expect(calculateHotKeysFromHotSlots).toHaveBeenCalledWith({ db: 3 }, { count: 20, route: routeOf(A) })
  })

  it("records a node with no LFU policy as unavailable, with the reason, and sends no scan", async () => {
    const onNodeResult = vi.fn()
    const items = await makeNodeFetcher(clusterClient("noeviction"), { targets: () => [A], isCluster: true, onNodeResult }).hotslots()
    expect(items).toEqual([])
    expect(calculateHotKeysFromHotSlots).not.toHaveBeenCalled()
    expect(onNodeResult).toHaveBeenCalledWith(A.nodeId, "hotslots", "maxmemory-policy is not an LFU policy on this node", true)
  })

  it("records a node with slot stats off as unavailable", async () => {
    calculateHotKeysFromHotSlots.mockRejectedValue(new FeatureUnavailable("cluster-slot-stats-enabled is not yes on this node"))
    const onNodeResult = vi.fn()
    await makeNodeFetcher(clusterClient(), { targets: () => [A], isCluster: true, onNodeResult }).hotslots()
    expect(onNodeResult).toHaveBeenCalledWith(A.nodeId, "hotslots", "cluster-slot-stats-enabled is not yes on this node", true)
  })

  it("records a standalone node as unavailable, and sends no command", async () => {
    const client = { info: vi.fn() }
    const onNodeResult = vi.fn()
    await makeNodeFetcher(client, { targets: () => [A], isCluster: false, onNodeResult }).hotslots()
    expect(client.info).not.toHaveBeenCalled()
    expect(onNodeResult).toHaveBeenCalledWith(A.nodeId, "hotslots", "the node is not in cluster mode", true)
  })
})
