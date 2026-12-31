import { describe, it } from "node:test"
import assert from "node:assert"
import { denialText } from "../user-collectors"

describe("denialText", () => {
  it("gives the state, the reason and the node as one sentence", () => {
    assert.strictEqual(
      denialText({ state: "denied", reason: "The user needs read access to all keys (~* or %R~*) for this data.", node: "10.0.0.2:7002" }),
      "Collector access is denied: The user needs read access to all keys (~* or %R~*) for this data (node 10.0.0.2:7002).",
    )
  })

  it("gives the state alone, or the state and the node, when there is no reason", () => {
    assert.strictEqual(denialText({ state: "not-ready" }), "Collector access is not-ready.")
    assert.strictEqual(denialText({ state: "not-verified", node: "10.0.0.2:7002" }), "Collector access is not-verified (node 10.0.0.2:7002).")
  })
})
