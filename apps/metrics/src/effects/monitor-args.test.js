import { describe, expect, it } from "vitest"
import { decodeMonitorArg } from "./monitor-args.js"

const bytes = (...values) => Buffer.from(values)

describe("decodeMonitorArg", () => {
  it.each([
    ["plain text", "user:1", Buffer.from("user:1")],
    ["a space", "hot key", Buffer.from("hot key")],
    ["\\n", "a\\nb", bytes(0x61, 0x0a, 0x62)],
    ["\\r, \\t, \\a, \\b", "\\r\\t\\a\\b", bytes(0x0d, 0x09, 0x07, 0x08)],
    ["\\xff\\xfe", "\\xff\\xfe", bytes(0xff, 0xfe)],
    ["\\x00", "a\\x00b", bytes(0x61, 0x00, 0x62)],
    ["upper-case hex", "\\xAB", bytes(0xab)],
    ["an escaped quote", "q\\\"", Buffer.from("q\"")],
    ["a quote that iovalkey unescaped", "q\"", Buffer.from("q\"")],
    ["an escaped backslash", "a\\\\b", Buffer.from("a\\b")],
    ["an escaped backslash before n", "\\\\n", Buffer.from("\\n")],
    ["UTF-8 as hex bytes", "\\xc3\\xa9", Buffer.from("é")],
    ["the empty string", "", Buffer.alloc(0)],
  ])("decodes %s exactly", (_name, escaped, expected) => {
    expect(decodeMonitorArg(escaped).equals(expected)).toBe(true)
  })

  it.each([
    ["a trailing backslash", "a\\", Buffer.from("a\\")],
    ["an unknown escape", "\\q", Buffer.from("\\q")],
    ["a short hex escape", "\\xf", Buffer.from("\\xf")],
    ["a hex escape with no hex digit", "\\xzz", Buffer.from("\\xzz")],
  ])("keeps %s as it is", (_name, escaped, expected) => {
    expect(decodeMonitorArg(escaped).equals(expected)).toBe(true)
  })
})
