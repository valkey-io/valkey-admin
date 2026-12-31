import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@valkey/valkey-glide", () => {
  class BaseBatch {
    constructor(isAtomic) { this.isAtomic = isAtomic; this.commands = [] }
    customCommand(args) { this.commands.push(args); return this }
  }
  class Batch extends BaseBatch {}
  class ClusterBatch extends BaseBatch {}
  return { Batch, ClusterBatch, Decoder: { Bytes: 0, String: 1 } }
})

import { Batch, ClusterBatch } from "@valkey/valkey-glide"
import { scanBigKeys } from "./scan-big-keys.js"
import { calculateHotKeysFromHotSlots } from "./calculate-hot-keys.js"
import { enrichHotKeys } from "./enrich-hot-keys.js"

const route = { type: "routeByAddress", host: "10.0.0.2", port: 7002 }

/** A client that answers like one node, and records every call with its options. */
const makeClient = () => {
  const calls = []
  const answer = (args) => {
    switch (args[0]) {
      case "DBSIZE": return 2
      case "SCAN": return ["0", [Buffer.from("k1"), Buffer.from("k2")]]
      case "CLUSTER": return [[5, [{ key: "cpu-usec", value: 9 }]]]
      case "MEMORY": return 100
      case "TYPE": return Buffer.from("string")
      case "TTL": return -1
      case "OBJECT": return 7
      default: return null
    }
  }
  return {
    calls,
    customCommand: vi.fn(async (args, options) => {
      calls.push({ kind: "command", args, options })
      return answer(args)
    }),
    exec: vi.fn(async (batch, raiseOnError, options) => {
      calls.push({ kind: "batch", batch, options })
      return batch.commands.map(answer)
    }),
  }
}

let client
beforeEach(() => { client = makeClient() })

const commands = () => client.calls.filter((c) => c.kind === "command")
const batches = () => client.calls.filter((c) => c.kind === "batch")

describe("analyzers with a route (cluster client)", () => {
  it("scanBigKeys sends DBSIZE, SCAN and every batch to the route, as ClusterBatch", async () => {
    await scanBigKeys(client, { route })
    expect(commands().map((c) => c.args[0])).toEqual(["DBSIZE", "SCAN"])
    for (const c of commands()) expect(c.options?.route).toEqual(route)
    expect(batches()).toHaveLength(2)
    for (const b of batches()) {
      expect(b.batch).toBeInstanceOf(ClusterBatch)
      expect(b.options?.route).toEqual(route)
    }
  })

  it("calculateHotKeysFromHotSlots sends CLUSTER SLOT-STATS, SCAN and OBJECT FREQ to the route", async () => {
    await calculateHotKeysFromHotSlots(client, { count: 5, route })
    expect(commands().map((c) => c.args[0])).toEqual(["CLUSTER", "SCAN"])
    for (const c of commands()) expect(c.options?.route).toEqual(route)
    expect(batches()).toHaveLength(1)
    expect(batches()[0].batch).toBeInstanceOf(ClusterBatch)
    expect(batches()[0].options?.route).toEqual(route)
  })

  it("enrichHotKeys sends TTL and MEMORY USAGE to the route, as ClusterBatch", async () => {
    const result = await enrichHotKeys(client, { route })([["k1", 3]])
    expect(result).toEqual([["k1", 3, 100, -1]])
    expect(batches()).toHaveLength(1)
    expect(batches()[0].batch).toBeInstanceOf(ClusterBatch)
    expect(batches()[0].options?.route).toEqual(route)
  })
})

describe("analyzers with no route (standalone client)", () => {
  it("scanBigKeys uses Batch and sends no route", async () => {
    await scanBigKeys(client)
    for (const c of commands()) expect(c.options?.route).toBeUndefined()
    for (const b of batches()) {
      expect(b.batch).toBeInstanceOf(Batch)
      expect(b.batch).not.toBeInstanceOf(ClusterBatch)
      expect(b.options?.route).toBeUndefined()
    }
  })

  it("enrichHotKeys uses Batch and sends no route", async () => {
    await enrichHotKeys(client)([["k1", 3]])
    expect(batches()[0].batch).not.toBeInstanceOf(ClusterBatch)
    expect(batches()[0].options?.route).toBeUndefined()
  })
})
