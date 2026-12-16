import { describe, it } from "node:test"
import assert from "node:assert"
import { isValkeyNodeId } from "../valkey-ids"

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
