import { describe, expect, it } from "vitest"
import { EPIC_NAMES } from "valkey-common"
import {
  BIGKEYS, COMMANDLOG_LARGE_REPLY, COMMANDLOG_LARGE_REQUEST, COMMANDLOG_SLOW, CPU, EPIC_KINDS, HOTSLOTS, KEY_SCAN_EPICS, MEMORY, MONITOR,
  SLOWLOG_LEN
} from "./constants.js"

describe("EPIC_KINDS", () => {
  it("is the shared list of valkey-common, which the server's collector file uses", () => {
    expect(EPIC_KINDS).toBe(EPIC_NAMES)
  })

  it("has every named epic constant, and nothing else", () => {
    expect([...EPIC_KINDS].sort()).toEqual(
      [MEMORY, CPU, SLOWLOG_LEN, COMMANDLOG_SLOW, COMMANDLOG_LARGE_REPLY, COMMANDLOG_LARGE_REQUEST, MONITOR, BIGKEYS, HOTSLOTS].sort(),
    )
  })

  it("lists the key scan epics among the epics", () => {
    for (const name of KEY_SCAN_EPICS) expect(EPIC_KINDS).toContain(name)
  })
})
