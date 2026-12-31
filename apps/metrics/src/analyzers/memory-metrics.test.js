import { describe, expect, it } from "vitest"
import memoryFold from "./memory-metrics.js"

const fold = (rows, options) => {
  const { seed, filterFn, mapFn, reducer, finalize } = memoryFold(options)
  return finalize(rows.filter(filterFn).map(mapFn).reduce(reducer, seed))
}

const rows = [
  { ts: 1, metric: "keys_count_db0", value: 10 },
  { ts: 1, metric: "keys_count_db2", value: 20 },
  // A row of an older version: the key count of database 0.
  { ts: 0, metric: "keys_count", value: 7 },
  { ts: 1, metric: "used_memory", value: 500 },
]

describe("memoryFold", () => {
  it("gives the key count of the database as keys_count, with the rows of older versions for database 0", () => {
    expect(fold(rows, { db: 0 }).keys_count.series).toEqual([{ timestamp: 1, value: 10 }, { timestamp: 0, value: 7 }])
    expect(fold(rows, { db: 2 }).keys_count.series).toEqual([{ timestamp: 1, value: 20 }])
    expect(fold(rows, { db: 5 }).keys_count.series).toEqual([])
  })

  it("keeps the other metrics for every database", () => {
    expect(fold(rows, { db: 2 }).allocated_bytes.series).toEqual([{ timestamp: 1, value: 500 }])
  })
})
