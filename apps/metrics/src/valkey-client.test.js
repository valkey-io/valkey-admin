import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { APP_VERSION } from "valkey-common"

const glideMocks = vi.hoisted(() => ({
  standaloneCreateClient: vi.fn(),
  clusterCreateClient: vi.fn(),
}))

vi.mock("@valkey/valkey-glide", () => ({
  GlideClient: {
    createClient: glideMocks.standaloneCreateClient,
  },
  GlideClusterClient: {
    createClient: glideMocks.clusterCreateClient,
  },
  NodeDiscoveryMode: { Standard: 0, Static: 1, DiscoverAll: 2 },
  InfoOptions: { Cluster: "cluster", Server: "server" },
}))

describe("valkey client mode selection", () => {
  let originalEnv

  beforeEach(() => {
    vi.resetModules()
    glideMocks.standaloneCreateClient.mockReset().mockResolvedValue({ kind: "standalone" })
    glideMocks.clusterCreateClient.mockReset().mockResolvedValue({ kind: "cluster" })
    originalEnv = { ...process.env }
    process.env.VALKEY_HOST = "localhost"
    process.env.VALKEY_PORT = "6379"
    delete process.env.VALKEY_MODE
    delete process.env.VALKEY_TLS
    delete process.env.VALKEY_VERIFY_CERT
    delete process.env.VALKEY_USERNAME
    delete process.env.VALKEY_PASSWORD
  })

  afterEach(() => {
    process.env = originalEnv
  })

  it("defaults to standalone mode", async () => {
    const { createValkeyClient } = await import("./valkey-client.js")

    const client = await createValkeyClient({})

    expect(client).toEqual({ kind: "standalone" })
    expect(glideMocks.standaloneCreateClient).toHaveBeenCalledOnce()
    expect(glideMocks.clusterCreateClient).not.toHaveBeenCalled()
  })

  it("uses a node-local client even when config asks for cluster mode", async () => {
    const { createValkeyClient } = await import("./valkey-client.js")

    const client = await createValkeyClient({ valkey: { mode: "cluster" } })

    expect(client).toEqual({ kind: "standalone" })
    expect(glideMocks.standaloneCreateClient).toHaveBeenCalledOnce()
    expect(glideMocks.clusterCreateClient).not.toHaveBeenCalled()
  })

  it("uses a node-local client even when VALKEY_MODE asks for cluster mode", async () => {
    process.env.VALKEY_MODE = "cluster"
    const { createValkeyClient } = await import("./valkey-client.js")

    await createValkeyClient({ valkey: { mode: "standalone" } })

    expect(glideMocks.standaloneCreateClient).toHaveBeenCalledOnce()
    expect(glideMocks.clusterCreateClient).not.toHaveBeenCalled()
  })

  it("warns once when a non-standalone mode is configured", async () => {
    process.env.VALKEY_MODE = "cluster"
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const { createValkeyClient } = await import("./valkey-client.js")

    await createValkeyClient({})

    expect(warn).toHaveBeenCalledOnce()
    expect(warn.mock.calls[0][0]).toContain("Ignoring VALKEY_MODE")
    warn.mockRestore()
  })

  it("does not warn when no mode is configured", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const { createValkeyClient } = await import("./valkey-client.js")

    await createValkeyClient({})

    expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it("passes tls and credentials through", async () => {
    process.env.VALKEY_TLS = "true"
    process.env.VALKEY_VERIFY_CERT = "false"
    process.env.VALKEY_USERNAME = "default"
    process.env.VALKEY_PASSWORD = "secret"
    const { createValkeyClient } = await import("./valkey-client.js")

    await createValkeyClient({})

    expect(glideMocks.standaloneCreateClient).toHaveBeenCalledWith({
      addresses: [{ host: "localhost", port: 6379 }],
      credentials: { username: "default", password: "secret" },
      useTLS: true,
      clientInfoTag: `valkey-admin-metrics-web:${APP_VERSION}`,
      advancedConfiguration: {
        tlsAdvancedConfiguration: {
          insecure: true,
        },
        connectionTimeout: 30000,
      },
      requestTimeout: 5000,
      clientName: "valkey_admin_metrics_standalone_client",
      nodeDiscoveryMode: 1,
    })
  })

  it("refuses gcp-iam without VALKEY_CA_CERT_PATH before any client is created", async () => {
    process.env.VALKEY_AUTH_TYPE = "gcp-iam"
    process.env.VALKEY_TLS = "true"
    delete process.env.VALKEY_VERIFY_CERT
    delete process.env.VALKEY_CA_CERT_PATH
    const { createValkeyClient } = await import("./valkey-client.js")

    await expect(createValkeyClient({})).rejects.toMatchObject({
      name: "IamTransportError",
      message: expect.stringContaining("VALKEY_CA_CERT_PATH"),
    })
    expect(glideMocks.standaloneCreateClient).not.toHaveBeenCalled()
  })

  it("refuses iam without TLS before any client is created", async () => {
    process.env.VALKEY_AUTH_TYPE = "iam"
    process.env.VALKEY_TLS = "false"
    process.env.VALKEY_USERNAME = "u"
    process.env.VALKEY_AWS_REGION = "us-east-1"
    process.env.VALKEY_REPLICATION_GROUP_ID = "rg"
    const { createValkeyClient } = await import("./valkey-client.js")

    await expect(createValkeyClient({})).rejects.toMatchObject({ name: "IamTransportError" })
    expect(glideMocks.standaloneCreateClient).not.toHaveBeenCalled()
  })
})

describe("collector client (one collector for a cluster or a standalone node)", () => {
  let originalEnv
  const seedInfo = (enabled) => `# Cluster\r\ncluster_enabled:${enabled}\r\n`

  beforeEach(() => {
    vi.resetModules()
    originalEnv = { ...process.env }
    for (const name of Object.keys(process.env)) {
      if (name.startsWith("VALKEY_")) delete process.env[name]
    }
    process.env.VALKEY_ADMIN_COLLECTOR_NAME = "prod"
    process.env.VALKEY_ADMIN_COLLECTOR_SEED_HOST = "valkey.internal"
    process.env.VALKEY_ADMIN_COLLECTOR_SEED_PORT = "7001"
    process.env.VALKEY_ADMIN_COLLECTOR_AUTH_TYPE = "password"
    process.env.VALKEY_ADMIN_COLLECTOR_USERNAME = "va_collector"
    process.env.VALKEY_ADMIN_COLLECTOR_PASSWORD = "collector-secret"
    glideMocks.standaloneCreateClient.mockReset()
    glideMocks.clusterCreateClient.mockReset().mockResolvedValue({ kind: "cluster" })
  })

  afterEach(() => {
    process.env = originalEnv
  })

  const probe = (enabled) => ({ kind: "probe", info: vi.fn(async () => seedInfo(enabled)), close: vi.fn() })

  it("reads the collector env", async () => {
    const { readCollectorEnv } = await import("./valkey-client.js")
    expect(readCollectorEnv(process.env)).toEqual({
      name: "prod",
      seed: { host: "valkey.internal", port: 7001 },
      auth: { type: "password", username: "va_collector", password: "collector-secret" },
      tls: { enabled: false, verify: true },
    })
    expect(readCollectorEnv({})).toBeNull()
  })

  it.each([
    ["VALKEY_ADMIN_COLLECTOR_NAME", "Bad Name"],
    ["VALKEY_ADMIN_COLLECTOR_NAME", "a".repeat(40)],
    ["VALKEY_ADMIN_COLLECTOR_SEED_PORT", "0"],
    ["VALKEY_ADMIN_COLLECTOR_SEED_PORT", "06379"],
    ["VALKEY_ADMIN_COLLECTOR_SEED_HOST", ""],
    ["VALKEY_ADMIN_COLLECTOR_AUTH_TYPE", "kerberos"],
  ])("refuses %s=%j with a message that has no password", async (name, value) => {
    process.env[name] = value
    const { readCollectorEnv } = await import("./valkey-client.js")
    let error
    try { readCollectorEnv(process.env) } catch (err) { error = err }
    expect(error).toBeInstanceOf(Error)
    expect(error.message).toContain(name)
    expect(error.message).not.toContain("collector-secret")
  })

  it("opens a cluster client with the design options when the seed is a cluster node", async () => {
    const seed = probe(1)
    glideMocks.standaloneCreateClient.mockResolvedValue(seed)
    const { createCollectorClient, readCollectorEnv } = await import("./valkey-client.js")

    const { client, mode } = await createCollectorClient(readCollectorEnv(process.env))

    expect(mode).toBe("cluster")
    expect(client).toEqual({ kind: "cluster" })
    expect(seed.close).toHaveBeenCalled()
    expect(glideMocks.clusterCreateClient).toHaveBeenCalledWith({
      addresses: [{ host: "valkey.internal", port: 7001 }],
      credentials: { username: "va_collector", password: "collector-secret" },
      useTLS: false,
      clientInfoTag: expect.stringMatching(/^valkey-admin-metrics-/),
      clientName: "valkey_admin_collector_prod",
      requestTimeout: 2000,
      periodicChecks: { duration_in_sec: 10 },
      advancedConfiguration: { connectionTimeout: 30000 },
    })
  })

  it("keeps a static client for a standalone seed", async () => {
    const seed = probe(0)
    glideMocks.standaloneCreateClient.mockResolvedValue(seed)
    const { createCollectorClient, readCollectorEnv } = await import("./valkey-client.js")

    const { client, mode } = await createCollectorClient(readCollectorEnv(process.env))

    expect(mode).toBe("standalone")
    expect(client).toBe(seed)
    expect(seed.close).not.toHaveBeenCalled()
    expect(glideMocks.clusterCreateClient).not.toHaveBeenCalled()
    expect(glideMocks.standaloneCreateClient).toHaveBeenCalledWith(expect.objectContaining({
      addresses: [{ host: "valkey.internal", port: 7001 }],
      clientName: "valkey_admin_collector_prod",
      requestTimeout: 2000,
      nodeDiscoveryMode: 1,
    }))
  })

  it("refuses IAM without verified TLS before any client is created", async () => {
    process.env.VALKEY_ADMIN_COLLECTOR_AUTH_TYPE = "iam"
    process.env.VALKEY_ADMIN_COLLECTOR_AWS_REGION = "us-east-1"
    process.env.VALKEY_ADMIN_COLLECTOR_REPLICATION_GROUP_ID = "rg"
    const { createCollectorClient, readCollectorEnv } = await import("./valkey-client.js")

    await expect(createCollectorClient(readCollectorEnv(process.env))).rejects.toMatchObject({ name: "IamTransportError" })
    expect(glideMocks.standaloneCreateClient).not.toHaveBeenCalled()
  })
})
