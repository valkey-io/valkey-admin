import { describe, it } from "node:test"
import assert from "node:assert"
import { isNonce } from "valkey-common"
import { mintClientName } from "../valkey-client"

describe("mintClientName", () => {
  it("mints a nonce that the collector accepts, new each time", () => {
    const names = new Set(Array.from({ length: 50 }, mintClientName))
    assert.strictEqual(names.size, 50)
    for (const name of names) assert.ok(isNonce(name), name)
  })
})
