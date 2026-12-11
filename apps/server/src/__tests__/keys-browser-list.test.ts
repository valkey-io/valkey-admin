import { describe, expect, it } from "vitest"
import { buildListUpdateCommands } from "../list-update-commands.js"

describe("buildListUpdateCommands", () => {
  it("runs LSET updates before deletions so original indexes remain valid", () => {
    const cmds = buildListUpdateCommands(
      "mylist",
      [{ index: 2, value: "z" }],
      undefined,
      [{ index: 0, value: "a" }],
    )
    expect(cmds[0]).toEqual(["LSET", "mylist", "2", "z"])
    expect(cmds[1][0]).toBe("LSET")
    expect(cmds[1][2]).toBe("0")
    expect(cmds[2]).toEqual(["LREM", "mylist", "1", cmds[1][3]])
  })

  it("deletes by exact index descending using a unique sentinel for duplicates", () => {
    const cmds = buildListUpdateCommands(
      "l3",
      [{ index: 1, value: "Y" }],
      undefined,
      [{ index: 2, value: "x" }, { index: 0, value: "x" }],
      ["new1"],
    )
    expect(cmds[0]).toEqual(["LSET", "l3", "1", "Y"])
    // Index 2 deleted before index 0
    expect(cmds[1][2]).toBe("2")
    expect(cmds[2]).toEqual(["LREM", "l3", "1", cmds[1][3]])
    expect(cmds[3][2]).toBe("0")
    expect(cmds[4]).toEqual(["LREM", "l3", "1", cmds[3][3]])
    expect(cmds[5]).toEqual(["RPUSH", "l3", "new1"])
  })
})
