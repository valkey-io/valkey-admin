import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
  buildListUpdateEvalCommand,
  executeListUpdate,
  LIST_UPDATE_SCRIPT,
  type ListCommandClient
} from "../list-update-commands.js"

function createInMemoryListEvalClient(initial: string[]) {
  const list = [...initial]
  let ttlApplied: number | undefined
  const evalCommands: string[][] = []

  const client: ListCommandClient = {
    async customCommand(cmd: string[]) {
      if (cmd[0] !== "EVAL") {
        throw new Error(`Unexpected command: ${cmd[0]}`)
      }
      evalCommands.push(cmd)
      const [, script, numKeys, , ...argv] = cmd
      assert.equal(script, LIST_UPDATE_SCRIPT)
      assert.equal(numKeys, "1")

      // Mirror the Lua script: validate every update and delete index before any mutation.
      let pos = 0
      const updateCount = Number(argv[pos++])
      const updates: Array<{ idx: number; val: string }> = []
      for (let i = 0; i < updateCount; i++) {
        const idx = Number(argv[pos++])
        const val = argv[pos++]
        if (!Number.isInteger(idx) || idx < 0 || idx >= list.length) {
          throw new Error("ERR index out of range")
        }
        updates.push({ idx, val })
      }

      const deleteCount = Number(argv[pos++])
      const deletes: number[] = []
      for (let i = 0; i < deleteCount; i++) {
        const idx = Number(argv[pos++])
        const expectedVal = argv[pos++]
        if (!Number.isInteger(idx) || idx < 0 || idx >= list.length) {
          throw new Error("ERR index out of range")
        }
        if (list[idx] !== expectedVal) {
          throw new Error("ERR stale list item at delete index")
        }
        deletes.push(idx)
      }

      const placeholder = argv[pos++]
      const newCount = Number(argv[pos++])
      const newItems = argv.slice(pos, pos + newCount)
      pos += newCount
      const ttl = Number(argv[pos])

      for (const { idx, val } of updates) {
        list[idx] = val
      }

      if (deleteCount > 0) {
        for (const idx of deletes) {
          list[idx] = placeholder
        }
        for (let i = list.length - 1; i >= 0; i--) {
          if (list[i] === placeholder) {
            list.splice(i, 1)
          }
        }
      }

      if (newCount > 0) {
        list.push(...newItems)
      }

      if (ttl > 0) {
        ttlApplied = ttl
      }

      return "OK"
    },
  }

  return { client, list, evalCommands, getTtlApplied: () => ttlApplied }
}

describe("list-update-commands", () => {
  it("builds a single atomic EVAL command with updates, placeholder deletes, appends, and TTL", () => {
    const cmd = buildListUpdateEvalCommand(
      "mylist",
      [{ index: 2, value: "z" }],
      120,
      [{ index: 0, value: "a" }],
      ["appended"],
    )

    assert.equal(cmd[0], "EVAL")
    assert.equal(cmd[1], LIST_UPDATE_SCRIPT)
    assert.equal(cmd[2], "1")
    assert.equal(cmd[3], "mylist")
    // 1 update: (2, "z"), 1 delete: (0, "a"), placeholder, 1 append: ("appended"), ttl: 120
    assert.deepEqual(cmd.slice(4, 7), ["1", "2", "z"])
    assert.deepEqual(cmd.slice(7, 10), ["1", "0", "a"])
    assert.match(cmd[10], /^__valkey-admin-deleted-/)
    assert.deepEqual(cmd.slice(11), ["1", "appended", "120"])
  })

  it("runs LSET updates before deletions so original indexes remain valid", async () => {
    const { client, list, evalCommands } = createInMemoryListEvalClient(["a", "b", "c"])

    await executeListUpdate(
      client,
      "mylist",
      [{ index: 2, value: "z" }],
      undefined,
      [{ index: 0, value: "a" }],
    )

    assert.equal(evalCommands.length, 1)
    assert.deepEqual(list, ["b", "z"])
  })

  it("deletes by exact index using a unique placeholder for duplicates and applies appends and TTL", async () => {
    const { client, list, getTtlApplied } = createInMemoryListEvalClient(["x", "a", "b", "a", "c"])

    await executeListUpdate(
      client,
      "l3",
      [{ index: 0, value: "a" }, { index: 4, value: "d" }],
      300,
      [{ index: 1, value: "a" }, { index: 3, value: "a" }],
      ["e"],
    )

    assert.deepEqual(list, ["a", "b", "d", "e"])
    assert.equal(getTtlApplied(), 300)
  })

  it("leaves the list completely unchanged when a later LSET update index is out of range", async () => {
    const { client, list } = createInMemoryListEvalClient(["a", "b", "c"])

    await assert.rejects(
      executeListUpdate(
        client,
        "mylist",
        [{ index: 0, value: "x" }, { index: 5, value: "z" }],
        60,
        [{ index: 1, value: "b" }],
        ["new1"],
      ),
      /ERR index out of range/,
    )

    assert.deepEqual(list, ["a", "b", "c"])
  })

  it("leaves the list completely unchanged when a delete index is out of range after valid edits", async () => {
    const { client, list } = createInMemoryListEvalClient(["a", "b", "c"])

    await assert.rejects(
      executeListUpdate(
        client,
        "mylist",
        [{ index: 0, value: "x" }],
        undefined,
        [{ index: 5, value: "missing" }],
        ["new1"],
      ),
      /ERR index out of range/,
    )

    assert.deepEqual(list, ["a", "b", "c"])
  })

  it("rejects negative and non-integer indexes without mutating the list", async () => {
    const { client, list } = createInMemoryListEvalClient(["a", "b"])

    await assert.rejects(
      executeListUpdate(client, "mylist", [{ index: -1, value: "x" }]),
      /ERR index out of range/,
    )
    await assert.rejects(
      executeListUpdate(client, "mylist", [{ index: 0, value: "x" }], undefined, [{ index: 1.5, value: "b" }]),
      /ERR index out of range/,
    )

    assert.deepEqual(list, ["a", "b"])
  })

  it("rejects stale delete values atomically without modifying the list", async () => {
    const { client, list } = createInMemoryListEvalClient(["b", "c"])

    await assert.rejects(
      executeListUpdate(
        client,
        "mylist",
        [{ index: 0, value: "B" }],
        undefined,
        [{ index: 1, value: "b" }],
      ),
      /ERR stale list item at delete index/,
    )

    assert.deepEqual(list, ["b", "c"])
  })

  it("rejects fractional or non-finite TTL before building or running the script", () => {
    assert.throws(
      () => buildListUpdateEvalCommand("mylist", [], 1.5, undefined, ["x"]),
      /Invalid TTL/,
    )
    assert.throws(
      () => buildListUpdateEvalCommand("mylist", [], Number.NaN, undefined, ["x"]),
      /Invalid TTL/,
    )
  })

  it("builds eval arguments for 200,000 appended items without exceeding call stack", () => {
    const many = Array.from({ length: 200_000 }, (_, i) => `v-${i}`)
    const cmd = buildListUpdateEvalCommand("mylist", [], undefined, undefined, many)
    assert.equal(cmd[cmd.length - 1], "0")
    assert.equal(cmd[cmd.length - 2], "v-199999")
  })
})
