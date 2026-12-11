import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { resolveTrustProxy } from "../trust-proxy"

describe("resolveTrustProxy", () => {
  it("defaults to false when unset or empty", () => {
    assert.equal(resolveTrustProxy(undefined), false)
    assert.equal(resolveTrustProxy(""), false)
    assert.equal(resolveTrustProxy("   "), false)
  })

  it("parses boolean strings", () => {
    assert.equal(resolveTrustProxy("true"), true)
    assert.equal(resolveTrustProxy("false"), false)
  })

  it("parses hop counts as numbers", () => {
    assert.equal(resolveTrustProxy("1"), 1)
    assert.equal(resolveTrustProxy("2"), 2)
  })

  it("passes through named presets or CIDR subnets", () => {
    assert.equal(resolveTrustProxy("loopback"), "loopback")
    assert.equal(resolveTrustProxy("10.0.0.0/8"), "10.0.0.0/8")
  })
})
