import { afterEach, describe, it } from "node:test"
import assert from "node:assert"
import { DEPLOYMENT_TYPE } from "valkey-common"
import { isAllowedWebSocketOrigin, setInternalClientToken, unauthenticatedExposureWarning } from "../websocket-origin"
import type { IncomingMessage } from "http"

const makeRequest = ({ url, ...headers }: Record<string, string | undefined>) =>
  ({ headers, url }) as IncomingMessage

describe("isAllowedWebSocketOrigin", () => {
  const originalDeploymentMode = process.env.DEPLOYMENT_MODE
  const originalAllowedOrigins = process.env.VALKEY_ADMIN_ALLOWED_WS_ORIGINS
  const originalWsToken = process.env.ELECTRON_WS_TOKEN
  const originalAllowAnyHost = process.env.VALKEY_ADMIN_ALLOW_ANY_HOST

  const restoreEnv = (name: string, value: string | undefined) => {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }

  afterEach(() => {
    restoreEnv("DEPLOYMENT_MODE", originalDeploymentMode)
    restoreEnv("VALKEY_ADMIN_ALLOWED_WS_ORIGINS", originalAllowedOrigins)
    restoreEnv("ELECTRON_WS_TOKEN", originalWsToken)
    restoreEnv("VALKEY_ADMIN_ALLOW_ANY_HOST", originalAllowAnyHost)
  })

  it("rejects requests without an origin header", () => {
    process.env.DEPLOYMENT_MODE = DEPLOYMENT_TYPE.ELECTRON

    assert.strictEqual(isAllowedWebSocketOrigin(makeRequest({ host: "localhost:8080" })), false)
  })

  it("allows packaged Electron origins only with a valid per-launch token", () => {
    process.env.DEPLOYMENT_MODE = DEPLOYMENT_TYPE.ELECTRON
    process.env.ELECTRON_WS_TOKEN = "secret-token"

    for (const origin of ["file://", "null"]) {
      assert.strictEqual(
        isAllowedWebSocketOrigin(makeRequest({ origin, host: "localhost:8080", url: "/?token=secret-token" })),
        true,
        `${origin} with valid token should be allowed`,
      )
    }
  })

  it("rejects Electron non-web origins when the token is missing or wrong", () => {
    process.env.DEPLOYMENT_MODE = DEPLOYMENT_TYPE.ELECTRON
    process.env.ELECTRON_WS_TOKEN = "secret-token"

    for (const origin of ["file://", "null"]) {
      // No token
      assert.strictEqual(
        isAllowedWebSocketOrigin(makeRequest({ origin, host: "localhost:8080", url: "/" })),
        false,
        `${origin} without a token must be rejected`,
      )
      // Wrong token
      assert.strictEqual(
        isAllowedWebSocketOrigin(makeRequest({ origin, host: "localhost:8080", url: "/?token=nope" })),
        false,
        `${origin} with a wrong token must be rejected`,
      )
    }
  })

  it("fails closed when no server-side token is provisioned", () => {
    process.env.DEPLOYMENT_MODE = DEPLOYMENT_TYPE.ELECTRON
    delete process.env.ELECTRON_WS_TOKEN

    assert.strictEqual(
      isAllowedWebSocketOrigin(makeRequest({ origin: "null", host: "localhost:8080", url: "/?token=anything" })),
      false,
    )
  })

  it("allows loopback origins in Electron mode only with a token and blocks remote origins", () => {
    process.env.DEPLOYMENT_MODE = DEPLOYMENT_TYPE.ELECTRON
    process.env.ELECTRON_WS_TOKEN = "secret-token"

    assert.strictEqual(
      isAllowedWebSocketOrigin(
        makeRequest({ origin: "http://localhost:5173", host: "localhost:8080", url: "/?token=secret-token" }),
      ),
      true,
    )
    // Loopback origin but no token
    assert.strictEqual(
      isAllowedWebSocketOrigin(makeRequest({ origin: "http://localhost:5173", host: "localhost:8080", url: "/" })),
      false,
    )
    // Remote origin is rejected regardless of token
    assert.strictEqual(
      isAllowedWebSocketOrigin(
        makeRequest({ origin: "https://evil.example", host: "localhost:8080", url: "/?token=secret-token" }),
      ),
      false,
    )
  })

  it("rejects cross-origin requests in web mode", () => {
    process.env.DEPLOYMENT_MODE = DEPLOYMENT_TYPE.WEB
    delete process.env.VALKEY_ADMIN_ALLOWED_WS_ORIGINS

    assert.strictEqual(
      isAllowedWebSocketOrigin(makeRequest({ origin: "https://evil.example", host: "localhost:8080" })),
      false,
    )
  })

  // DNS rebinding: the attacker's page sets both Origin and Host to a name the
  // attacker controls, and the browser connects to loopback. Only a local Host
  // is accepted when no allowlist is set.
  it("rejects a same-origin request whose Host is a DNS name when no allowlist is configured", () => {
    process.env.DEPLOYMENT_MODE = DEPLOYMENT_TYPE.WEB
    delete process.env.VALKEY_ADMIN_ALLOWED_WS_ORIGINS
    delete process.env.VALKEY_ADMIN_ALLOW_ANY_HOST

    for (const host of ["rebind.attacker.example:8080", "admin.example.com", "localhost.evil.example:8080"]) {
      assert.strictEqual(
        isAllowedWebSocketOrigin(makeRequest({ origin: `http://${host}`, host })),
        false,
        `${host} must be refused`,
      )
    }
  })

  it("accepts local Host values when no allowlist is configured", () => {
    process.env.DEPLOYMENT_MODE = DEPLOYMENT_TYPE.WEB
    delete process.env.VALKEY_ADMIN_ALLOWED_WS_ORIGINS
    delete process.env.VALKEY_ADMIN_ALLOW_ANY_HOST

    const hosts = [
      "localhost:8080", "LOCALHOST:8080", "127.0.0.1:8080", "[::1]:8080", "app.localhost:8080", "192.168.1.20:8080", "10.0.0.5",
    ]
    for (const host of hosts) {
      assert.strictEqual(
        isAllowedWebSocketOrigin(makeRequest({ origin: `http://${host}`, host })),
        true,
        `${host} must be accepted`,
      )
    }
  })

  it("accepts any Host when VALKEY_ADMIN_ALLOW_ANY_HOST is exactly \"true\"", () => {
    process.env.DEPLOYMENT_MODE = DEPLOYMENT_TYPE.WEB
    delete process.env.VALKEY_ADMIN_ALLOWED_WS_ORIGINS
    const request = makeRequest({ origin: "https://admin.example.com", host: "admin.example.com" })

    process.env.VALKEY_ADMIN_ALLOW_ANY_HOST = "true"
    assert.strictEqual(isAllowedWebSocketOrigin(request), true)

    for (const value of ["1", "yes", "TRUE", ""]) {
      process.env.VALKEY_ADMIN_ALLOW_ANY_HOST = value
      assert.strictEqual(isAllowedWebSocketOrigin(request), false, `value ${JSON.stringify(value)} must not disable the check`)
    }
  })

  it("still requires Origin to match Host when the flag is set", () => {
    process.env.DEPLOYMENT_MODE = DEPLOYMENT_TYPE.WEB
    delete process.env.VALKEY_ADMIN_ALLOWED_WS_ORIGINS
    process.env.VALKEY_ADMIN_ALLOW_ANY_HOST = "true"

    assert.strictEqual(
      isAllowedWebSocketOrigin(makeRequest({ origin: "https://evil.example", host: "admin.example.com" })),
      false,
    )
  })

  it("does not apply the Host rule when an allowlist is configured", () => {
    process.env.DEPLOYMENT_MODE = DEPLOYMENT_TYPE.WEB
    process.env.VALKEY_ADMIN_ALLOWED_WS_ORIGINS = "https://admin.example.com"
    delete process.env.VALKEY_ADMIN_ALLOW_ANY_HOST

    assert.strictEqual(
      isAllowedWebSocketOrigin(makeRequest({ origin: "https://admin.example.com", host: "admin.example.com" })),
      true,
    )
  })

  it("honors explicit allowlist overrides", () => {
    process.env.DEPLOYMENT_MODE = DEPLOYMENT_TYPE.WEB
    process.env.VALKEY_ADMIN_ALLOWED_WS_ORIGINS = "https://trusted.example, https://other.example/"

    assert.strictEqual(
      isAllowedWebSocketOrigin(makeRequest({ origin: "https://trusted.example", host: "admin.example.com" })),
      true,
    )
    assert.strictEqual(
      isAllowedWebSocketOrigin(makeRequest({ origin: "https://other.example", host: "admin.example.com" })),
      true,
    )
  })

  it("rejects same-host origins in web mode when an allowlist is configured", () => {
    process.env.DEPLOYMENT_MODE = DEPLOYMENT_TYPE.WEB
    process.env.VALKEY_ADMIN_ALLOWED_WS_ORIGINS = "https://admin.example.com"

    // Not on the allowlist, even though Origin matches Host.
    assert.strictEqual(
      isAllowedWebSocketOrigin(makeRequest({ origin: "http://evil.example:8080", host: "evil.example:8080" })),
      false,
    )
    assert.strictEqual(
      isAllowedWebSocketOrigin(makeRequest({ origin: "https://admin.example.com", host: "admin.example.com" })),
      true,
    )
  })

  it("keeps same-origin matching in web mode when no allowlist is configured", () => {
    process.env.DEPLOYMENT_MODE = DEPLOYMENT_TYPE.WEB
    delete process.env.VALKEY_ADMIN_ALLOWED_WS_ORIGINS

    assert.strictEqual(
      isAllowedWebSocketOrigin(makeRequest({ origin: "http://localhost:8080", host: "localhost:8080" })),
      true,
    )
  })

  it("keeps Electron loopback origins working when an allowlist is configured", () => {
    process.env.DEPLOYMENT_MODE = DEPLOYMENT_TYPE.ELECTRON
    process.env.ELECTRON_WS_TOKEN = "secret-token"
    process.env.VALKEY_ADMIN_ALLOWED_WS_ORIGINS = "https://trusted.example"

    assert.strictEqual(
      isAllowedWebSocketOrigin(
        makeRequest({ origin: "http://localhost:5173", host: "localhost:8080", url: "/?token=secret-token" }),
      ),
      true,
    )
  })
})

describe("internal client token", () => {
  const original = { DEPLOYMENT_MODE: process.env.DEPLOYMENT_MODE, ELECTRON_WS_TOKEN: process.env.ELECTRON_WS_TOKEN }

  afterEach(() => {
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })

  it("allows a client that sends the internal token, with any or no origin", () => {
    process.env.DEPLOYMENT_MODE = DEPLOYMENT_TYPE.WEB
    setInternalClientToken("internal-token")

    assert.strictEqual(isAllowedWebSocketOrigin(makeRequest({ host: "127.0.0.1:8080", url: "/?token=internal-token" })), true)
    assert.strictEqual(
      isAllowedWebSocketOrigin(
        makeRequest({ origin: "valkey-admin-mcp://localhost", host: "127.0.0.1:8080", url: "/?token=internal-token" }),
      ),
      true,
    )
  })

  it("rejects a wrong or missing internal token", () => {
    process.env.DEPLOYMENT_MODE = DEPLOYMENT_TYPE.WEB
    setInternalClientToken("internal-token")

    for (const url of ["/", "/?token=", "/?token=internal-toke", "/?token=internal-token2", "/?token=INTERNAL-TOKEN"]) {
      assert.strictEqual(
        isAllowedWebSocketOrigin(makeRequest({ origin: "valkey-admin-mcp://localhost", host: "127.0.0.1:8080", url })),
        false,
        `${url} must be rejected`,
      )
    }
  })

  it("keeps the Electron token working next to the internal token", () => {
    process.env.DEPLOYMENT_MODE = DEPLOYMENT_TYPE.ELECTRON
    process.env.ELECTRON_WS_TOKEN = "electron-token"
    setInternalClientToken("internal-token")

    assert.strictEqual(
      isAllowedWebSocketOrigin(makeRequest({ origin: "file://", host: "localhost:8080", url: "/?token=electron-token" })),
      true,
    )
    assert.strictEqual(
      isAllowedWebSocketOrigin(makeRequest({ origin: "file://", host: "localhost:8080", url: "/?token=wrong" })),
      false,
    )
  })
})

describe("unauthenticatedExposureWarning", () => {
  const web = { DEPLOYMENT_MODE: DEPLOYMENT_TYPE.WEB }

  it("warns for a Web server on all interfaces with no allowlist", () => {
    for (const bindHost of ["0.0.0.0", "::", "10.0.0.5", "fe80::1", "::ffff:10.0.0.1"]) {
      const warning = unauthenticatedExposureWarning(bindHost, web)
      assert.ok(warning, `${bindHost} should warn`)
      assert.ok(warning.includes(`listens on ${bindHost} and has no authentication`), warning)
      assert.match(warning, /-p 127\.0\.0\.1:8080:8080/)
      assert.match(warning, /VALKEY_ADMIN_ALLOWED_WS_ORIGINS/)
    }
  })

  it("warns when DEPLOYMENT_MODE is unset", () => {
    assert.ok(unauthenticatedExposureWarning("0.0.0.0", {}))
  })

  it("does not warn on a loopback bind", () => {
    for (const bindHost of ["127.0.0.1", "127.0.0.2", "127.255.0.9", "localhost", "LOCALHOST", "::1", "[::1]"]) {
      assert.strictEqual(unauthenticatedExposureWarning(bindHost, web), undefined, `${bindHost} should not warn`)
    }
  })

  it("does not warn on other spellings of a loopback address", () => {
    const spellings = [
      "0:0:0:0:0:0:0:1",
      "0000:0000:0000:0000:0000:0000:0000:0001",
      "0::1",
      "::0001",
      "[0:0:0:0:0:0:0:1]",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
    ]
    for (const bindHost of spellings) {
      assert.strictEqual(unauthenticatedExposureWarning(bindHost, web), undefined, `${bindHost} should not warn`)
    }
  })

  it("warns for a name or short form that is not an IP literal", () => {
    for (const bindHost of ["127.1", "myhost"]) {
      assert.ok(unauthenticatedExposureWarning(bindHost, web), `${bindHost} should warn`)
    }
  })

  it("does not warn when an origin allowlist is set", () => {
    const env = { ...web, VALKEY_ADMIN_ALLOWED_WS_ORIGINS: "https://valkey-admin.example.com" }
    assert.strictEqual(unauthenticatedExposureWarning("0.0.0.0", env), undefined)
  })

  it("warns when the allowlist holds only separators", () => {
    assert.ok(unauthenticatedExposureWarning("0.0.0.0", { ...web, VALKEY_ADMIN_ALLOWED_WS_ORIGINS: " , " }))
  })

  it("does not warn in Electron mode", () => {
    assert.strictEqual(unauthenticatedExposureWarning("0.0.0.0", { DEPLOYMENT_MODE: DEPLOYMENT_TYPE.ELECTRON }), undefined)
  })
})
