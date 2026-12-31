import { describe, expect, it } from "vitest"
import { toDisplayKey, toDisplayText, toValkeyKey } from "./valkey-bytes.js"

const bytes = (...values) => Buffer.from(values)

describe("toValkeyKey and toDisplayKey", () => {
  it("gives a string for valid UTF-8", () => {
    expect(toValkeyKey(Buffer.from("é key"))).toBe("é key")
    expect(toDisplayKey(Buffer.from("é key"))).toBe("é key")
  })

  it("keeps the Buffer for bytes that are not valid UTF-8, and escapes them for display", () => {
    const key = bytes(0x61, 0xff, 0xfe, 0x0a)
    expect(Buffer.isBuffer(toValkeyKey(key))).toBe(true)
    expect(toValkeyKey(key).equals(key)).toBe(true)
    expect(toDisplayKey(key)).toBe("a\\xff\\xfe\\x0a")
  })

  it("keeps a string as it is, and gives the empty string for no key", () => {
    expect(toDisplayKey("plain")).toBe("plain")
    expect(toDisplayKey(undefined)).toBe("")
    expect(toDisplayKey(null)).toBe("")
  })
})

describe("toDisplayText", () => {
  it("shows a Buffer as a display key, and any other value as a string", () => {
    expect(toDisplayText(bytes(0xff, 0x41))).toBe("\\xffA")
    expect(toDisplayText(Buffer.from("GET"))).toBe("GET")
    expect(toDisplayText(42)).toBe("42")
    expect(toDisplayText("text")).toBe("text")
  })
})
