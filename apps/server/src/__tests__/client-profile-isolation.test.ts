/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * #644: a connect must never get, replace or share state with a client that
 * was made with other client settings. The cases go through `connectPending`,
 * as a browser connect does, with Glide and the AUTH probe mocked.
 */
import { afterEach, beforeEach, describe, it, mock } from "node:test"
import assert from "node:assert"
import { GlideClient, GlideClusterClient, InfoOptions } from "@valkey/valkey-glide"
import { GoogleAuth } from "google-auth-library"
import { buildConnectionId, CONNECTION_TEARDOWN_DELAY_MS, VALKEY } from "valkey-common"
import { closeConnection, connectPending, type ConnectionDetails } from "../actions/connection"
import { _resetAuthLimiter } from "../auth-limiter"
import { setCollectorDeps, type CollectorDeps } from "../cluster-id"
import { _resetClusterRecords, allClusterRecords, clusterRecordOf, setTopology } from "../cluster-records"
import { connectToValkey, discoverTopology } from "../connection"
import { getWatcherCount, scopedId, _reset as resetNodeWatchers } from "../node-watchers"
import { allOwnerStates, createOwnerState, findOwnerState, ownerOf, removeOwnerStateIfUnused } from "../owner"
import { setClusterDashboardData } from "../set-dashboard-data"
import { createSocketBinding, resolveAction, type SocketBinding } from "../socket-binding"
import { mockAuthProbe } from "./auth-probe-mock"
import { clientProfileOf } from "../client-profile"
import { createStandaloneValkeyClient } from "../valkey-client"
import type { CollectorHandle } from "../collector-supervisor"

const NODE_1 = "1".repeat(40)
const NODE_2 = "2".repeat(40)
const SLOTS = [
  [0, 8191, ["127.0.0.1", 6379, NODE_1]],
  [8192, 16383, ["127.0.0.1", 6380, NODE_2]],
]
const CONNECTION_ID = buildConnectionId("127.0.0.1", "6379", 0)

const fakeClient = (clusterEnabled: "0" | "1") => ({
  info: mock.fn(async (sections?: string[]) => {
    if (sections?.includes(InfoOptions.Server)) return "redis_version:8.0.0\r\n"
    if (sections?.includes(InfoOptions.Memory)) return "maxmemory_policy:noeviction"
    return `cluster_enabled:${clusterEnabled}`
  }),
  customCommand: mock.fn(async (args: string[]) => {
    if (args[0] === "CLUSTER" && args[1] === "SLOTS") return SLOTS
    return []
  }),
  configGet: mock.fn(async () => ({ databases: "16" })),
  close: mock.fn(),
})
type FakeClient = ReturnType<typeof fakeClient>

const details = (username: string, verifyTlsCertificate: boolean): ConnectionDetails => ({
  host: "127.0.0.1",
  port: "6379",
  username,
  password: "secret",
  tls: true,
  verifyTlsCertificate,
  endpointType: "node",
  db: 0,
})

/** One browser socket. */
const socket = () => {
  const messages: any[] = []
  const ws: any = { OPEN: 1, readyState: 1, send: (raw: string) => messages.push(JSON.parse(raw)) }
  const binding = createSocketBinding()
  return { ws, binding, messages }
}
type Socket = ReturnType<typeof socket>

const connect = (s: Socket, connectionDetails: ConnectionDetails, extra: { isRetry?: boolean } = {}) =>
  connectPending({ ws: s.ws, binding: s.binding } as any)({
    type: VALKEY.CONNECTION.connectPending,
    payload: { connectionId: CONNECTION_ID, connectionDetails, ...extra },
  } as any)

/** The client entry of the connection that `binding` has bound. */
const entryOf = (binding: SocketBinding) => findOwnerState(binding.connections.get(CONNECTION_ID)!)?.clients.get(CONNECTION_ID)

const insecureOf = (config: any) => config.advancedConfiguration?.tlsAdvancedConfiguration?.insecure === true

describe("connects with other client settings share no client (#644)", () => {
  let originalStandalone: typeof GlideClient.createClient
  let originalCluster: typeof GlideClusterClient.createClient
  let probe: ReturnType<typeof mockAuthProbe>
  /** Every working client, with the config that made it. */
  let made: Array<{ client: FakeClient; config: any; cluster: boolean }>

  const mockValkey = (clusterEnabled: "0" | "1") => {
    probe = mockAuthProbe(() => fakeClient(clusterEnabled))
    GlideClient.createClient = (async (config: any) => {
      const client = fakeClient(clusterEnabled)
      made.push({ client, config, cluster: false })
      return client
    }) as any
    GlideClusterClient.createClient = (async (config: any) => {
      const client = fakeClient(clusterEnabled)
      made.push({ client, config, cluster: true })
      return client
    }) as any
  }

  beforeEach(() => {
    made = []
    originalStandalone = GlideClient.createClient
    originalCluster = GlideClusterClient.createClient
    _resetAuthLimiter()
    _resetClusterRecords()
    resetNodeWatchers()
    for (const m of ["warn", "log", "debug", "error"] as const) mock.method(console, m, () => {})
  })

  afterEach(() => {
    probe.restore()
    GlideClient.createClient = originalStandalone
    GlideClusterClient.createClient = originalCluster
    for (const state of allOwnerStates()) {
      state.clients.clear()
      state.connectInFlight.clear()
      removeOwnerStateIfUnused(state)
    }
    _resetClusterRecords()
    resetNodeWatchers()
    mock.restoreAll()
  })

  // The trigger in the issue: A connects without verification, then B, the
  // same Valkey user on the same node, connects with verification.
  it("gives a verified connect its own verified client, not the client of an unverified connect", async () => {
    mockValkey("0")
    const a = socket()
    const b = socket()
    await connect(a, details("alice", false))
    await connect(b, details("alice", true))

    assert.strictEqual(made.length, 2, "B gets a new client")
    const [unverified, verified] = made
    assert.strictEqual(insecureOf(unverified.config), true)
    assert.strictEqual(insecureOf(verified.config), false)
    assert.strictEqual(entryOf(a.binding)?.client, unverified.client)
    assert.strictEqual(entryOf(b.binding)?.client, verified.client)
    assert.notStrictEqual(a.binding.connections.get(CONNECTION_ID), b.binding.connections.get(CONNECTION_ID))
    assert.strictEqual(probe.calls[1].verifyTlsCertificate, true, "B's AUTH probe verifies the certificate")
  })

  it("still shares the client between connects with the same settings", async () => {
    mockValkey("0")
    const a = socket()
    const b = socket()
    await connect(a, details("alice", true))
    await connect(b, details("alice", true))

    assert.strictEqual(made.length, 1)
    assert.strictEqual(entryOf(b.binding)?.client, made[0].client)
  })

  it("does not close or replace a verified client when another socket retries without verification", async () => {
    mockValkey("0")
    const a = socket()
    const b = socket()
    await connect(a, details("bob", true))
    const verified = made[0].client
    await connect(b, details("bob", false), { isRetry: true })

    assert.strictEqual(made.length, 2)
    assert.strictEqual(verified.close.mock.calls.length, 0, "the verified client stays open")
    assert.strictEqual(entryOf(a.binding)?.client, verified)
    assert.strictEqual(insecureOf(made[1].config), true)
    assert.strictEqual(entryOf(b.binding)?.client, made[1].client)
  })

  it("does not close or replace an unverified client when another socket retries with verification", async () => {
    mockValkey("0")
    const a = socket()
    const b = socket()
    await connect(a, details("bob", false))
    const unverified = made[0].client
    await connect(b, details("bob", true), { isRetry: true })

    assert.strictEqual(unverified.close.mock.calls.length, 0)
    assert.strictEqual(entryOf(a.binding)?.client, unverified)
    assert.strictEqual(insecureOf(made[1].config), false)
  })

  // The cluster record shares a topology between its members. A verified
  // connection must not join a record whose topology an unverified client read.
  it("gives cluster connections with other settings their own cluster client and their own record", async () => {
    mockValkey("1")
    const a = socket()
    const b = socket()
    await connect(a, details("carol", false))
    await connect(b, details("carol", true))

    const clusters = made.filter((m) => m.cluster)
    assert.strictEqual(clusters.length, 2, "B gets a new cluster client")
    assert.strictEqual(insecureOf(clusters[0].config), true)
    assert.strictEqual(insecureOf(clusters[1].config), false)
    assert.strictEqual(entryOf(a.binding)?.client, clusters[0].client)
    assert.strictEqual(entryOf(b.binding)?.client, clusters[1].client)

    const records = allClusterRecords()
    assert.strictEqual(records.length, 2, "one record for each client profile")
    for (const record of records) assert.strictEqual(record.members.size, 1)
    assert.notStrictEqual(entryOf(a.binding)?.clusterId, entryOf(b.binding)?.clusterId)
  })

  it("puts cluster connections with the same settings in one record", async () => {
    mockValkey("1")
    const a = socket()
    const b = socket()
    await connect(a, details("carol", true))
    await connect(b, details("carol", true))

    assert.strictEqual(allClusterRecords().length, 1)
    assert.strictEqual(entryOf(a.binding)?.clusterId, entryOf(b.binding)?.clusterId)
  })

  it("sends a topology with no TLS settings to the browser", async () => {
    mockValkey("1")
    const a = socket()
    await connect(a, details("dave", false))

    const addCluster = a.messages.find((m) => m.type === VALKEY.CLUSTER.addCluster)
    assert.ok(addCluster)
    for (const node of Object.values(addCluster.payload.clusterNodes) as any[]) {
      assert.strictEqual("tls" in node, false)
      assert.strictEqual("verifyTlsCertificate" in node, false)
    }
  })
})

/**
 * One socket connects a connectionId, then connects it again with other TLS
 * settings and sends no close first. This is the case of the new-connection
 * form, and of any WebSocket client. The second connect is another owner, so
 * `bindConnection` returns the first owner, and `connectPending` releases it.
 * The Edit form does not take this path: it closes the old connection first.
 */
describe("a second connect of a bound connectionId with other settings on the same socket", () => {
  let originalStandalone: typeof GlideClient.createClient
  let originalCluster: typeof GlideClusterClient.createClient
  let probe: ReturnType<typeof mockAuthProbe>
  let made: Array<{ client: FakeClient; cluster: boolean }>

  const mockValkey = (clusterEnabled: "0" | "1") => {
    probe = mockAuthProbe(() => fakeClient(clusterEnabled))
    GlideClient.createClient = (async () => {
      const client = fakeClient(clusterEnabled)
      made.push({ client, cluster: false })
      return client
    }) as any
    GlideClusterClient.createClient = (async () => {
      const client = fakeClient(clusterEnabled)
      made.push({ client, cluster: true })
      return client
    }) as any
  }

  beforeEach(() => {
    made = []
    originalStandalone = GlideClient.createClient
    originalCluster = GlideClusterClient.createClient
    _resetAuthLimiter()
    _resetClusterRecords()
    resetNodeWatchers()
    for (const m of ["warn", "log", "debug", "error"] as const) mock.method(console, m, () => {})
    mock.timers.enable({ apis: ["setTimeout"] })
  })

  afterEach(() => {
    probe.restore()
    GlideClient.createClient = originalStandalone
    GlideClusterClient.createClient = originalCluster
    mock.timers.reset()
    for (const state of allOwnerStates()) {
      state.clients.clear()
      state.connectInFlight.clear()
      removeOwnerStateIfUnused(state)
    }
    _resetClusterRecords()
    resetNodeWatchers()
    mock.restoreAll()
  })

  /** Connect without verification, then again with verification, on one socket. */
  const reconnectWithVerification = async (clusterEnabled: "0" | "1") => {
    mockValkey(clusterEnabled)
    const s = socket()
    await connect(s, details("grace", false))
    const oldOwnerKey = s.binding.connections.get(CONNECTION_ID)!
    const oldOwner = findOwnerState(oldOwnerKey)!
    const oldClient = oldOwner.clients.get(CONNECTION_ID)!.client as unknown as FakeClient
    await connect(s, details("grace", true))
    const newOwnerKey = s.binding.connections.get(CONNECTION_ID)!
    const newOwner = findOwnerState(newOwnerKey)!
    const newClient = newOwner.clients.get(CONNECTION_ID)!.client as unknown as FakeClient
    return { s, oldOwnerKey, oldOwner, oldClient, newOwnerKey, newOwner, newClient }
  }

  it("binds the new owner and releases the old client only after the teardown delay", async () => {
    const { s, oldOwnerKey, oldOwner, oldClient, newOwnerKey, newClient } = await reconnectWithVerification("0")

    assert.notStrictEqual(newOwnerKey, oldOwnerKey)
    assert.strictEqual(s.binding.connections.get(CONNECTION_ID), newOwnerKey, "the binding points at the new owner")
    assert.notStrictEqual(newClient, oldClient)
    assert.strictEqual(getWatcherCount(scopedId(oldOwnerKey, CONNECTION_ID)), 0, "the socket no longer watches the old owner")
    assert.strictEqual(getWatcherCount(scopedId(newOwnerKey, CONNECTION_ID)), 1)

    assert.strictEqual(oldClient.close.mock.calls.length, 0, "the old client is not closed at once")
    assert.strictEqual(findOwnerState(oldOwnerKey), oldOwner)
    mock.timers.tick(CONNECTION_TEARDOWN_DELAY_MS - 1)
    assert.strictEqual(oldClient.close.mock.calls.length, 0, "the old client stays open during the delay")

    mock.timers.tick(1)
    assert.strictEqual(oldClient.close.mock.calls.length, 1, "the old client closes after the delay")
    assert.strictEqual(findOwnerState(oldOwnerKey), undefined, "the old owner state is removed")
    assert.strictEqual(newClient.close.mock.calls.length, 0, "the new client stays open")
    assert.strictEqual(s.binding.connections.get(CONNECTION_ID), newOwnerKey)
  })

  it("moves a cluster connection to a new record, and empties the old record after the delay", async () => {
    const { oldOwner, oldClient, newOwner, newClient } = await reconnectWithVerification("1")
    assert.strictEqual(made.filter((m) => m.cluster).length, 2)
    const oldClusterId = oldOwner.clients.get(CONNECTION_ID)!.clusterId!
    const newClusterId = newOwner.clients.get(CONNECTION_ID)!.clusterId!
    const oldRecord = clusterRecordOf(oldOwner.recordScope, oldClusterId)!
    const newRecord = clusterRecordOf(newOwner.recordScope, newClusterId)!
    assert.notStrictEqual(newRecord, oldRecord)
    assert.strictEqual(newRecord.members.size, 1)
    assert.strictEqual(oldRecord.members.size, 1, "the old record keeps its member during the delay")

    mock.timers.tick(CONNECTION_TEARDOWN_DELAY_MS)
    assert.strictEqual(oldClient.close.mock.calls.length, 1)
    assert.strictEqual(oldRecord.members.size, 0, "the old record has no members")
    assert.strictEqual(clusterRecordOf(oldOwner.recordScope, oldClusterId), undefined, "the old record goes")
    assert.strictEqual(newRecord.members.size, 1, "the new record has one member")
    assert.strictEqual(clusterRecordOf(newOwner.recordScope, newClusterId), newRecord)
    assert.strictEqual(newClient.close.mock.calls.length, 0)
  })
})

/**
 * The IAM transport rule must see the same transport as the client. A
 * request can send a TLS field that is not a boolean, for example the string
 * "true". The rule passed such a value, but the profile reads it as no TLS,
 * so the AUTH probe sent the minted token over a plaintext socket.
 */
describe("the IAM transport rule checks the profile, not the raw details", () => {
  let probe: ReturnType<typeof mockAuthProbe>
  let prior: string | undefined

  beforeEach(() => {
    prior = process.env.VALKEY_CA_CERT_PATH
    process.env.VALKEY_CA_CERT_PATH = "/operator-ca.pem"
    for (const m of ["warn", "log", "error"] as const) mock.method(console, m, () => {})
    probe = mockAuthProbe(() => fakeClient("0"))
    // So a connect that gets past the check ends, and its asserts fail.
    mock.method(GlideClient, "createClient", async () => fakeClient("0") as any)
    mock.method(GlideClusterClient, "createClient", async () => fakeClient("1") as any)
  })

  afterEach(() => {
    probe.restore()
    mock.restoreAll()
    for (const state of allOwnerStates()) {
      state.clients.clear()
      state.connectInFlight.clear()
      removeOwnerStateIfUnused(state)
    }
    if (prior === undefined) delete process.env.VALKEY_CA_CERT_PATH
    else process.env.VALKEY_CA_CERT_PATH = prior
  })

  const gcpWithStringTls = { ...details("ignored", true), authType: "gcp-iam" as const, password: undefined, tls: "true" as unknown as boolean }

  it("rejects a gcp-iam connect with a string tls before a token is minted or a probe opens", async () => {
    const mint = mock.method(GoogleAuth.prototype, "getAccessToken", async () => "secret-gcp-token")
    const s = socket()
    await connect(s, gcpWithStringTls)

    assert.strictEqual(mint.mock.calls.length, 0, "no token is minted")
    assert.strictEqual(probe.calls.length, 0, "no AUTH probe opens")
    const rejected = s.messages.find((m) => m.type === VALKEY.CONNECTION.connectRejected)
    assert.match(rejected?.payload.errorMessage ?? "", /requires TLS/)
  })

  it("rejects a gcp-iam topology discovery with a string tls in the same way", async () => {
    const mint = mock.method(GoogleAuth.prototype, "getAccessToken", async () => "secret-gcp-token")
    const s = socket()
    await discoverTopology(s.ws, { discoveryId: "d-1", connectionDetails: gcpWithStringTls })

    assert.strictEqual(mint.mock.calls.length, 0)
    assert.strictEqual(probe.calls.length, 0)
    const rejected = s.messages.find((m) => m.type === VALKEY.TOPOLOGY.discoveryEndpointRejected)
    assert.match(rejected?.payload.errorMessage ?? "", /requires TLS/)
  })

  it("rejects an ElastiCache IAM connect with a string tls before a token is signed", async () => {
    const s = socket()
    await connect(s, {
      ...details("iam-user", true), authType: "iam", awsRegion: "us-east-1", awsReplicationGroupId: "rg",
      password: undefined, tls: "true" as unknown as boolean,
    })

    assert.strictEqual(probe.calls.length, 0)
    const rejected = s.messages.find((m) => m.type === VALKEY.CONNECTION.connectRejected)
    assert.match(rejected?.payload.errorMessage ?? "", /requires TLS/)
  })
})

describe("a connect whose profile does not match the owner key", () => {
  afterEach(() => mock.restoreAll())

  it("is rejected before any client is made, and the browser gets connectRejected", async () => {
    mock.method(console, "error", () => {})
    const create = mock.method(GlideClient, "createClient", async () => ({}) as any)
    const owner = createOwnerState(
      ownerOf(
        { username: "frank", password: "secret" },
        { host: "127.0.0.1", port: 6379 },
        clientProfileOf({ tls: true, verifyTlsCertificate: true }, undefined),
      ),
    )
    const s = socket()
    const result = await connectToValkey(owner, s.ws, {
      connectionId: CONNECTION_ID,
      connectionDetails: details("frank", false),
    })

    assert.strictEqual(result, undefined)
    assert.strictEqual(create.mock.calls.length, 0)
    const rejected = s.messages.find((m) => m.type === VALKEY.CONNECTION.connectRejected)
    assert.match(rejected?.payload.errorMessage ?? "", /does not match the owner key/)
  })
})

describe("the client factory takes its transport settings only from the profile", () => {
  let original: typeof GlideClient.createClient
  beforeEach(() => {
    original = GlideClient.createClient
    mock.method(console, "warn", () => {})
  })
  afterEach(() => {
    GlideClient.createClient = original
    mock.restoreAll()
  })

  it("makes the TLS options from the profile", async () => {
    const configs: any[] = []
    GlideClient.createClient = (async (config: any) => { configs.push(config); return {} }) as any
    const addresses = [{ host: "h", port: 6379 }]
    await createStandaloneValkeyClient({ addresses, profile: clientProfileOf({ tls: false, verifyTlsCertificate: true }, undefined) })
    await createStandaloneValkeyClient({ addresses, profile: clientProfileOf({ tls: true, verifyTlsCertificate: false }, undefined) })
    // No CA file, so the client uses the OS trust store.
    await createStandaloneValkeyClient({ addresses, profile: clientProfileOf({ tls: true, verifyTlsCertificate: true }, undefined) })

    assert.strictEqual(configs[0].useTLS, false)
    assert.strictEqual(configs[0].advancedConfiguration.tlsAdvancedConfiguration, undefined)
    assert.strictEqual(configs[1].useTLS, true)
    assert.deepStrictEqual(configs[1].advancedConfiguration.tlsAdvancedConfiguration, { insecure: true })
    assert.strictEqual(configs[2].useTLS, true)
    assert.strictEqual(configs[2].advancedConfiguration.tlsAdvancedConfiguration, undefined, "verified, with the OS trust store")
  })
})

/**
 * A collector covers the cluster, so every connection that it binds gets the
 * collector name as its cluster id. Connections with other client settings
 * then have records with the same cluster id in other record scopes. Every
 * lookup must find the record of the connection's own scope.
 */
describe("records with the same cluster id in two record scopes", () => {
  let originalStandalone: typeof GlideClient.createClient
  let originalCluster: typeof GlideClusterClient.createClient
  let probe: ReturnType<typeof mockAuthProbe>
  /** The cluster clients in the order they were made. */
  let clusterClients: FakeClient[]

  const collector = (): CollectorHandle => ({
    name: "prod", state: "ready", metricsURI: "http://127.0.0.1:1", pid: 1, lastSeen: 0, key: "k", config: {} as never,
    everReady: true, firstStartAt: 0,
    topology: {
      name: "prod", mode: "cluster",
      nodes: [NODE_1, NODE_2].map((id, i) => ({ nodeId: `n${i}`, valkeyNodeId: id, collected: true })),
    },
  } as CollectorHandle)

  beforeEach(() => {
    clusterClients = []
    originalStandalone = GlideClient.createClient
    originalCluster = GlideClusterClient.createClient
    _resetAuthLimiter()
    _resetClusterRecords()
    resetNodeWatchers()
    for (const m of ["warn", "log", "debug", "error"] as const) mock.method(console, m, () => {})
    probe = mockAuthProbe(() => fakeClient("1"))
    GlideClient.createClient = (async () => fakeClient("1")) as any
    GlideClusterClient.createClient = (async () => {
      const client = fakeClient("1")
      // A cluster client's INFO with no route answers once for each node.
      const nodeInfo = client.info
      client.info = mock.fn(async (sections?: string[]) =>
        sections === undefined ? { "127.0.0.1:6379": "redis_version:8.0.0\r\n" } : nodeInfo(sections)) as any
      clusterClients.push(client)
      return client
    }) as any
    const bind: CollectorDeps["bind"] = async () => ({ found: true, users: ["erin"] })
    setCollectorDeps({ supervisor: { all: () => [collector()] }, bind })
  })

  afterEach(() => {
    probe.restore()
    GlideClient.createClient = originalStandalone
    GlideClusterClient.createClient = originalCluster
    setCollectorDeps({ supervisor: undefined, bind: async () => ({ found: false, users: [] }) })
    for (const state of allOwnerStates()) {
      state.clients.clear()
      state.connectInFlight.clear()
      removeOwnerStateIfUnused(state)
    }
    _resetClusterRecords()
    resetNodeWatchers()
    mock.restoreAll()
  })

  const ownerOfSocket = (s: Socket) => findOwnerState(s.binding.connections.get(CONNECTION_ID)!)!

  /** A verified and an unverified connection of the same Valkey user to the collector's cluster. */
  const connectBoth = async () => {
    const verified = socket()
    const unverified = socket()
    await connect(verified, details("erin", true))
    await connect(unverified, details("erin", false))
    return { verified, unverified }
  }

  it("binds both connections to the collector, in one record for each scope", async () => {
    const { verified, unverified } = await connectBoth()

    assert.strictEqual(entryOf(verified.binding)?.clusterId, "prod")
    assert.strictEqual(entryOf(unverified.binding)?.clusterId, "prod")
    assert.strictEqual(entryOf(verified.binding)?.collectorName, "prod")
    assert.strictEqual(entryOf(unverified.binding)?.collectorName, "prod")
    assert.strictEqual(clusterClients.length, 2, "each connection has its own cluster client")

    const records = allClusterRecords()
    assert.strictEqual(records.length, 2)
    assert.deepStrictEqual(records.map((r) => r.clusterId), ["prod", "prod"])
    const verifiedRecord = clusterRecordOf(ownerOfSocket(verified).recordScope, "prod")!
    const unverifiedRecord = clusterRecordOf(ownerOfSocket(unverified).recordScope, "prod")!
    assert.notStrictEqual(verifiedRecord, unverifiedRecord)
    assert.deepStrictEqual([...verifiedRecord.members.values()].map((m) => m.owner), [ownerOfSocket(verified)])
    assert.deepStrictEqual([...unverifiedRecord.members.values()].map((m) => m.owner), [ownerOfSocket(unverified)])
  })

  it("refreshes the dashboard topology of the connection's own record only", async () => {
    const { verified, unverified } = await connectBoth()
    const verifiedRecord = clusterRecordOf(ownerOfSocket(verified).recordScope, "prod")!
    const unverifiedRecord = clusterRecordOf(ownerOfSocket(unverified).recordScope, "prod")!
    // The unverified record has a stale topology. A refresh through the
    // verified connection must not read or write it.
    const stale = { "10-9-9-9-7001": { id: NODE_1, host: "10.9.9.9", port: 7001, replicas: [] } }
    setTopology(unverifiedRecord, stale)
    const verifiedTopology = verifiedRecord.topology

    // `resetConnection` makes this call for a cluster client. The fake
    // client is not a GlideClusterClient, so the test calls it directly.
    const owner = ownerOfSocket(verified)
    await setClusterDashboardData("prod", owner.clients.get(CONNECTION_ID)!.client as any, verified.ws, CONNECTION_ID, owner)

    const data = verified.messages.find((m) => m.type === VALKEY.CLUSTER.setClusterData)
    assert.ok(data, "the verified socket gets its dashboard data")
    assert.deepStrictEqual(Object.keys(data.payload.clusterNodes).sort(), Object.keys(verifiedTopology).sort())
    assert.strictEqual(unverifiedRecord.topology, stale, "the other scope's record is not written")
    assert.ok(clusterClients[0].customCommand.mock.calls.length > 0, "the verified client reads the topology")
    assert.ok(
      !clusterClients[1].customCommand.mock.calls.some((c: any) => c.arguments[0]?.[1] === "SLOTS"),
      "the unverified client reads nothing for the verified connection",
    )
  })

  it("checks a node page against the connection's own record", async () => {
    const { verified, unverified } = await connectBoth()
    const unverifiedRecord = clusterRecordOf(ownerOfSocket(unverified).recordScope, "prod")!
    // A node that only the other scope's record lists.
    setTopology(unverifiedRecord, { ...unverifiedRecord.topology, "10-9-9-9-7001": { id: NODE_1, host: "10.9.9.9", port: 7001, replicas: [] } })

    const request = (nodeId: string) => ({
      type: VALKEY.COMMAND.sendRequested, payload: { connectionId: CONNECTION_ID, clusterId: "prod", nodeId },
    })
    const known = Object.keys(clusterRecordOf(ownerOfSocket(verified).recordScope, "prod")!.topology)[0]
    assert.strictEqual(resolveAction(verified.binding, request(known)).ok, true)
    assert.strictEqual(resolveAction(verified.binding, request("10-9-9-9-7001")).ok, false)
    assert.strictEqual(resolveAction(unverified.binding, request("10-9-9-9-7001")).ok, true)
  })

  it("closes one connection without touching the record or the client of the other scope", async () => {
    const { verified, unverified } = await connectBoth()
    const verifiedOwner = ownerOfSocket(verified)
    const unverifiedOwner = ownerOfSocket(unverified)

    await closeConnection({
      ws: unverified.ws, ownerKey: unverifiedOwner.ownerKey, ownerState: unverifiedOwner, binding: unverified.binding,
    } as any)({ type: VALKEY.CONNECTION.closeConnection, payload: { connectionId: CONNECTION_ID } } as any)

    assert.strictEqual(clusterClients[1].close.mock.calls.length, 1, "the unverified client closes")
    assert.strictEqual(clusterClients[0].close.mock.calls.length, 0, "the verified client stays open")
    assert.strictEqual(clusterRecordOf(unverifiedOwner.recordScope, "prod"), undefined)
    const verifiedRecord = clusterRecordOf(verifiedOwner.recordScope, "prod")
    assert.ok(verifiedRecord, "the verified record stays")
    assert.strictEqual(verifiedRecord.members.size, 1)
    assert.strictEqual(verifiedOwner.clients.get(CONNECTION_ID)?.client, clusterClients[0])
  })
})
