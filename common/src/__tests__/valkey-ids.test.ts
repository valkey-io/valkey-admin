import { describe, it } from "node:test"
import assert from "node:assert"
import { isRunId, isValkeyNodeId, isValkeyUserName } from "../valkey-ids"

const HEX40 = "0123456789abcdef0123456789abcdef01234567"

describe("isValkeyNodeId", () => {
  it("accepts 40 lower-case hex characters", () => {
    assert.strictEqual(isValkeyNodeId(HEX40), true)
    assert.strictEqual(isValkeyNodeId("cd920b7ad4be853db5b00892292e33b3a093e0f1"), true)
  })

  for (const [name, value] of [
    ["39 hex characters", HEX40.slice(1)],
    ["41 hex characters", `${HEX40}0`],
    ["upper case", HEX40.toUpperCase()],
    ["a non-hex character", `${HEX40.slice(0, 39)}g`],
    ["__proto__", "__proto__"],
    ["constructor", "constructor"],
    ["the empty string", ""],
    ["a trailing newline", `${HEX40}\n`],
    ["a number", 1234],
    ["undefined", undefined],
    ["null", null],
    ["an object", { toString: () => HEX40 }],
  ] as const) {
    it(`rejects ${name}`, () => {
      assert.strictEqual(isValkeyNodeId(value), false)
    })
  }
})

describe("isRunId", () => {
  it("accepts 40 lower-case hex characters", () => {
    assert.strictEqual(isRunId(HEX40), true)
  })

  for (const value of [HEX40.slice(1), `${HEX40}0`, HEX40.toUpperCase(), "__proto__", "", 5, undefined]) {
    it(`rejects ${JSON.stringify(value)}`, () => {
      assert.strictEqual(isRunId(value), false)
    })
  }
})

describe("isValkeyUserName", () => {
  for (const value of ["default", "alice", "va_collector", "__proto__", "constructor", "user@example.com", "a".repeat(512)]) {
    it(`accepts ${JSON.stringify(value.slice(0, 20))}`, () => {
      assert.strictEqual(isValkeyUserName(value), true)
    })
  }

  for (const [name, value] of [
    ["the empty string", ""],
    ["a space", "ali ce"],
    ["a NUL byte", "ali\u0000ce"],
    ["a newline", "alice\n"],
    ["a tab", "ali\tce"],
    ["the C1 control character U+0080", "ali\u0080ce"],
    ["the C1 control character U+009B (CSI)", "ali\u009bce"],
    ["the C1 control character U+009F", "ali\u009fce"],
    ["513 bytes", "a".repeat(513)],
    ["more than 512 bytes in UTF-8", "é".repeat(257)],
    ["a number", 7],
    ["undefined", undefined],
  ] as const) {
    it(`rejects ${name}`, () => {
      assert.strictEqual(isValkeyUserName(value), false)
    })
  }
})
