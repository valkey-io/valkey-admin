import { describe, it, expect, vi } from "vitest"

vi.mock("@valkey/valkey-glide", () => ({
  Batch: class { constructor() { this.commands = [] } customCommand(args) { this.commands.push(args); return this } },
}))

import { calculateHotKeysFromMonitor } from "./calculate-hot-keys.js"

describe("calculateHotKeysFromMonitor", () => {
  it("counts only the rows of the database, and a row with no database as database 0", () => {
    const rows = [
      { ts: 1, db: 0, args: ["GET", "k"] },
      { ts: 2, db: 1, args: ["GET", "k"] },
      { ts: 3, db: 1, args: ["GET", "k"] },
      { ts: 4, args: ["GET", "k"] },
    ]
    expect(calculateHotKeysFromMonitor({ cutoff: 0, limit: 50, db: 0 })(rows)).toEqual([["k", 2]])
    expect(calculateHotKeysFromMonitor({ cutoff: 0, limit: 50, db: 1 })(rows)).toEqual([["k", 2]])
    expect(calculateHotKeysFromMonitor({ cutoff: 0, limit: 50, db: 2 })(rows)).toEqual([])
  })

  it("aggregates access commands into key frequencies and filters by cutoff", () => {
    const rows = [
      { ts: 1, command: "GET foo" },
      { ts: 2, command: "set foo 123" },
      { ts: 3, command: "get bar" },
      { ts: 4, command: "HGET foo field" },
      { ts: 5, command: "INCR counter" }, // ignored
      { ts: 6, command: "  GET   foo   " }, // extra spaces handled
    ]

    const result = calculateHotKeysFromMonitor({ cutoff: 1, limit: 50 })(rows)

    // CUT_OFF_FREQUENCY = 1, so "bar", "field" are filtered out (1 hit each) while foo gets 4 GETs (no pun intended)
    expect(result).toEqual([
      ["foo", 4],
    ])
  })

  it("counts multi-key commands and keeps keys above cutoff", () => {
    const rows = [
      { ts: 1, command: "MGET foo bar baz" },
      { ts: 2, command: "json.mget user:1 user:2" },
      { ts: 3, command: "GET foo" }, // foo again, now with  2 hits
      { ts: 4, command: "PING" }, // ignored
    ]

    const result = calculateHotKeysFromMonitor({ cutoff: 1, limit: 50 })(rows)

    // foo: 2 hits, bar/baz/user:1/user:2: 1 hit each, so only foo survives cutoff > 1
    expect(result).toEqual([
      ["foo", 2],
    ])
  })

  it("returns empty array when there are no matching access commands", () => {
    const rows = [
      { ts: 1, command: "PING" },
      { ts: 2, command: "INCR counter" },
      { ts: 3, command: "DEL foo" },
    ]

    const result = calculateHotKeysFromMonitor({ cutoff: 1, limit: 50 })(rows)

    expect(result).toEqual([])
  })

  it("counts a key with a space as one key, from the argument array", () => {
    const rows = [
      { ts: 1, args: ["GET", "hot key"] },
      { ts: 2, args: ["SET", "hot key", "v"] },
      { ts: 3, args: ["GET", "hot"] },
    ]
    expect(calculateHotKeysFromMonitor({ cutoff: 1, limit: 50 })(rows)).toEqual([["hot key", 2]])
  })

  it("decodes escaped arguments, and counts a non-UTF-8 key under its own bytes", () => {
    const rows = [
      { ts: 1, args: ["GET", "a\\nb"] },
      { ts: 2, args: ["GET", "a\\nb"] },
      { ts: 3, args: ["GET", "\\xff\\xfe"] },
      { ts: 4, args: ["GET", "\\xff\\xfe"] },
      { ts: 5, args: ["GET", "\\xff\\xfd"] },
    ]
    const result = calculateHotKeysFromMonitor({ cutoff: 1, limit: 50 })(rows)
    expect(result).toHaveLength(2)
    const byName = new Map(result.map(([key, count]) => [Buffer.isBuffer(key) ? key.toString("hex") : key, count]))
    expect(byName.get("a\nb")).toBe(2)
    expect(byName.get("fffe")).toBe(2)
  })

  it("counts every key of MGET and every first key of MSET from the argument array", () => {
    const rows = [
      { ts: 1, args: ["MGET", "a b", "c"] },
      { ts: 2, args: ["MSET", "a b", "v 1", "c", "v2"] },
    ]
    expect(calculateHotKeysFromMonitor({ cutoff: 1, limit: 50 })(rows)).toEqual(
      expect.arrayContaining([["a b", 2], ["c", 2]]),
    )
  })

  it("still reads rows from an older version that have a command string", () => {
    const rows = [
      { ts: 1, command: "GET foo" },
      { ts: 2, args: ["GET", "foo"] },
    ]
    expect(calculateHotKeysFromMonitor({ cutoff: 1, limit: 50 })(rows)).toEqual([["foo", 2]])
  })

  it("counts a key named constructor as 1", () => {
    const rows = [{ ts: 1, args: ["GET", "constructor"] }]
    expect(calculateHotKeysFromMonitor({ cutoff: 0, limit: 50 })(rows)).toEqual([["constructor", 1]])
  })

  it("does not use a key named __proto__ as an object key", () => {
    const rows = [
      { ts: 1, args: ["GET", "__proto__"] },
      { ts: 2, args: ["GET", "__proto__"] },
    ]
    expect(calculateHotKeysFromMonitor({ cutoff: 1, limit: 50 })(rows)).toEqual([["__proto__", 2]])
  })
})
