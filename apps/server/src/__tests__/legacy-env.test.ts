import { describe, it } from "node:test"
import assert from "node:assert"
import { REMOVED_VALKEY_ENV, legacyEnvWarning, normalizeDeploymentMode } from "../legacy-env"

describe("legacy env warning", () => {
  it("lists the removed variables of the design", () => {
    assert.deepStrictEqual([...REMOVED_VALKEY_ENV].sort(), [
      "VALKEY_AUTH_TYPE", "VALKEY_AWS_REGION", "VALKEY_DB", "VALKEY_ENDPOINT_TYPE", "VALKEY_HOST", "VALKEY_PASSWORD",
      "VALKEY_PORT", "VALKEY_REPLICATION_GROUP_ID", "VALKEY_TLS", "VALKEY_USERNAME", "VALKEY_VERIFY_CERT",
    ])
  })

  it("gives one warning for any removed variable, with the collector file and the MCP note", () => {
    for (const name of REMOVED_VALKEY_ENV) {
      const warning = legacyEnvWarning({ [name]: "x" })
      assert.ok(warning, name)
      assert.match(warning, new RegExp(name))
      assert.match(warning, /VALKEY_ADMIN_COLLECTORS_FILE/)
      assert.match(warning, /MCP/)
    }
    const many = legacyEnvWarning({ VALKEY_HOST: "h", VALKEY_PORT: "1", VALKEY_PASSWORD: "secret-value" })
    assert.ok(many)
    assert.strictEqual(many.split("\n").length, 1, "one line")
    assert.ok(!many.includes("secret-value"), "no value")
  })

  it("gives no warning when no removed variable is set, or one is empty", () => {
    assert.strictEqual(legacyEnvWarning({}), undefined)
    assert.strictEqual(legacyEnvWarning({ VALKEY_CA_CERT_PATH: "/ca.pem", VALKEY_HOST: "" }), undefined)
  })

  it("maps DEPLOYMENT_MODE=K8 to Web with a warning", () => {
    assert.deepStrictEqual(normalizeDeploymentMode("K8").mode, "Web")
    assert.match(normalizeDeploymentMode("K8").warning ?? "", /K8.*Web/)
    assert.deepStrictEqual(normalizeDeploymentMode("Web"), { mode: "Web" })
    assert.deepStrictEqual(normalizeDeploymentMode("Electron"), { mode: "Electron" })
  })
})
