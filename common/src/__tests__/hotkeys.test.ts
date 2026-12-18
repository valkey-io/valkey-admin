import { describe, it } from "node:test"
import assert from "node:assert"
import { DEFAULT_HOT_KEYS_COUNT, EPIC_FIELD_BOUNDS, MAX_HOT_KEYS_COUNT, hotKeysCount } from "../index"

describe("hotKeysCount", () => {
  it("keeps a count from 1 to the maximum", () => {
    assert.strictEqual(hotKeysCount(1), 1)
    assert.strictEqual(hotKeysCount(50), 50)
    assert.strictEqual(hotKeysCount("120"), 120)
    assert.strictEqual(hotKeysCount(MAX_HOT_KEYS_COUNT), MAX_HOT_KEYS_COUNT)
  })

  it("caps a larger count at the maximum, which is the largest topN", () => {
    assert.strictEqual(MAX_HOT_KEYS_COUNT, EPIC_FIELD_BOUNDS.topN.max)
    assert.strictEqual(hotKeysCount(100_000), MAX_HOT_KEYS_COUNT)
    assert.strictEqual(hotKeysCount(Infinity), DEFAULT_HOT_KEYS_COUNT)
  })

  it("uses the fallback for a count that is missing or not a positive number", () => {
    for (const bad of [undefined, null, "", "abc", 0, -1, -100_000, NaN, 0.5, {}]) {
      assert.strictEqual(hotKeysCount(bad), DEFAULT_HOT_KEYS_COUNT, String(bad))
      assert.strictEqual(hotKeysCount(bad, 20), 20, String(bad))
    }
  })

  it("rounds a fraction down, and caps the fallback too", () => {
    assert.strictEqual(hotKeysCount(7.9), 7)
    assert.strictEqual(hotKeysCount(undefined, 9_999), MAX_HOT_KEYS_COUNT)
    assert.strictEqual(hotKeysCount(undefined, -5), DEFAULT_HOT_KEYS_COUNT)
  })
})
