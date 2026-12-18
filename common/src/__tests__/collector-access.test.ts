import { describe, it } from "node:test"
import assert from "node:assert"
import {
  MAX_COLLECTED_DATABASES, NODE_PAGES, NONCE_IN_TEXT, NONCE_PATTERN, NONCE_PREFIX, PAGE_FEATURES, isAccessPage, isDatabaseList, isNonce
} from "../collector-access"

const NONCE = `${NONCE_PREFIX}${"0a".repeat(12)}`

describe("collector access vocabulary", () => {
  it("accepts a nonce of 24 lower-case hex characters only", () => {
    assert.ok(isNonce(NONCE))
    for (const bad of [`${NONCE_PREFIX}${"0A".repeat(12)}`, `${NONCE_PREFIX}${"0".repeat(23)}`, `${NONCE}0`, `x${NONCE}`, "", undefined]) {
      assert.strictEqual(isNonce(bad), false, String(bad))
    }
    assert.strictEqual(NONCE_PATTERN.test(`${NONCE} `), false)
  })

  it("finds every nonce in a text", () => {
    assert.strictEqual(`a ${NONCE} b ${NONCE}`.replace(NONCE_IN_TEXT, "*"), "a * b *")
  })

  it("knows the pages, and only the node dashboard is a node page", () => {
    assert.deepStrictEqual(Object.keys(PAGE_FEATURES), ["nodeDashboard", "activity", "settings"])
    assert.ok(isAccessPage("activity"))
    assert.strictEqual(isAccessPage("dashboard"), false)
    assert.strictEqual(isAccessPage("__proto__"), false)
    assert.deepStrictEqual([...NODE_PAGES], ["nodeDashboard"])
  })

  it("accepts a databases list of 1 to 16 different database numbers", () => {
    assert.ok(isDatabaseList([0]))
    assert.ok(isDatabaseList([3, 0]))
    assert.ok(isDatabaseList(Array.from({ length: MAX_COLLECTED_DATABASES }, (_, i) => i)))
    for (const bad of [[], [0, 0], [-1], [1.5], ["1"], null, "0", Array.from({ length: MAX_COLLECTED_DATABASES + 1 }, (_, i) => i)]) {
      assert.strictEqual(isDatabaseList(bad), false, JSON.stringify(bad))
    }
  })
})
