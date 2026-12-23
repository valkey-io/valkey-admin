/* eslint-disable @typescript-eslint/no-explicit-any */
import { afterEach, beforeEach, describe, it, mock } from "node:test"
import assert from "node:assert"
import { GlideClient, GlideClusterClient, InfoOptions } from "@valkey/valkey-glide"
import { buildConnectionId, VALKEY } from "valkey-common"
import { connectPending } from "../actions/connection"
import { _resetClusterRecords, clusterRecordOf } from "../cluster-records"
import { getExistingConnection } from "../connection"
import { _reset as resetNodeWatchers } from "../node-watchers"
import { allOwnerStates, clusterRecordIdentity, findOwnerState, removeOwnerStateIfUnused } from "../owner"
import { createSocketBinding } from "../socket-binding"
import { mockAuthProbe } from "./auth-probe-mock"

const NODE_1 = "1".repeat(40)
const NODE_2 = "2".repeat(40)
const SLOTS_RESPONSE = [
  [0, 8191, ["127.0.0.1", 6379, NODE_1]],
  [8192, 16383, ["127.0.0.1", 6380, NODE_2]],
]

const OPEN = 1
const makeWs = (messages: any[] = []): any => ({
  OPEN,
  readyState: OPEN,
  send: mock.fn((raw: string) => messages.push(JSON.parse(raw))),
})

const makeClientMock = (clusterEnabled: "0" | "1" = "0") => ({
  info: mock.fn(async (sections?: string[]) => {
    if (sections?.includes(InfoOptions.Server)) return "redis_version:8.0.0\r\n"
    if (sections?.includes(InfoOptions.Memory)) return "maxmemory_policy:noeviction"
    return `cluster_enabled:${clusterEnabled}`
  }),
  customCommand: mock.fn(async (args: string[]) => {
    if (args[0] === "CLUSTER" && args[1] === "SLOTS") return SLOTS_RESPONSE
    if (args[0] === "MODULE" && args[1] === "LIST") return []
    if (args[0] === "CONFIG" && args[1] === "GET") return []
    if (Array.isArray(args) && args[0] === "JSON.TYPE") throw new Error("not available")
    return []
  }),
  configGet: mock.fn(async () => ({ databases: "16" })),
  close: mock.fn(),
})

describe("TLS verification isolation (#644)", () => {
  let originalCreateClient: typeof GlideClient.createClient
  let originalCreateClusterClient: typeof GlideClusterClient.createClient
  let probe: ReturnType<typeof mockAuthProbe> | undefined

  beforeEach(() => {
    originalCreateClient = GlideClient.createClient
    originalCreateClusterClient = GlideClusterClient.createClient
    _resetClusterRecords()
    resetNodeWatchers()
    for (const m of ["warn", "log", "debug"] as const) mock.method(console, m, () => {})
  })

  afterEach(() => {
    probe?.restore()
    GlideClient.createClient = originalCreateClient
    GlideClusterClient.createClient = originalCreateClusterClient
    for (const state of allOwnerStates()) {
      state.clients.clear()
      state.connectInFlight.clear()
      removeOwnerStateIfUnused(state)
    }
    _resetClusterRecords()
    resetNodeWatchers()
    mock.restoreAll()
  })

  it("does not hand an unverified standalone client to a connect with verifyTlsCertificate: true", async () => {
    const standaloneConfigs: any[] = []
    const createdClients: ReturnType<typeof makeClientMock>[] = []

    probe = mockAuthProbe(() => makeClientMock("0"))
    GlideClient.createClient = mock.fn(async (config: any) => {
      standaloneConfigs.push(config)
      const c = makeClientMock("0")
      createdClients.push(c)
      return c as any
    }) as any

    const connectionId = buildConnectionId("127.0.0.1", "6379", 0)
    const baseDetails = {
      host: "127.0.0.1",
      port: "6379",
      username: "tls-alice",
      password: "secret",
      tls: true,
      endpointType: "node" as const,
      db: 0,
    }

    const wsUnverified = makeWs()
    const bindingUnverified = createSocketBinding()
    await connectPending({ ws: wsUnverified, binding: bindingUnverified } as any)({
      type: VALKEY.CONNECTION.connectPending,
      payload: {
        connectionId,
        connectionDetails: { ...baseDetails, verifyTlsCertificate: false },
      },
    } as any)

    const wsVerified = makeWs()
    const bindingVerified = createSocketBinding()
    await connectPending({ ws: wsVerified, binding: bindingVerified } as any)({
      type: VALKEY.CONNECTION.connectPending,
      payload: {
        connectionId,
        connectionDetails: { ...baseDetails, verifyTlsCertificate: true },
      },
    } as any)

    assert.strictEqual(createdClients.length, 2, "verified connect must create its own client")
    assert.strictEqual(standaloneConfigs[0].advancedConfiguration?.tlsAdvancedConfiguration?.insecure, true)
    assert.strictEqual(standaloneConfigs[1].advancedConfiguration?.tlsAdvancedConfiguration?.insecure, undefined)

    const unverifiedOwnerKey = bindingUnverified.connections.get(connectionId)!
    const verifiedOwnerKey = bindingVerified.connections.get(connectionId)!
    assert.notStrictEqual(unverifiedOwnerKey, verifiedOwnerKey)
    assert.strictEqual(findOwnerState(unverifiedOwnerKey)?.clients.get(connectionId)?.client, createdClients[0])
    assert.strictEqual(findOwnerState(verifiedOwnerKey)?.clients.get(connectionId)?.client, createdClients[1])
  })

  it("does not close or replace a verified client when another socket retries with verifyTlsCertificate: false", async () => {
    const createdClients: ReturnType<typeof makeClientMock>[] = []

    probe = mockAuthProbe(() => makeClientMock("0"))
    GlideClient.createClient = mock.fn(async () => {
      const c = makeClientMock("0")
      createdClients.push(c)
      return c as any
    }) as any

    const connectionId = buildConnectionId("127.0.0.1", "6379", 0)
    const baseDetails = {
      host: "127.0.0.1",
      port: "6379",
      username: "tls-bob",
      password: "secret",
      tls: true,
      endpointType: "node" as const,
      db: 0,
    }

    const wsVerified = makeWs()
    const bindingVerified = createSocketBinding()
    await connectPending({ ws: wsVerified, binding: bindingVerified } as any)({
      type: VALKEY.CONNECTION.connectPending,
      payload: {
        connectionId,
        connectionDetails: { ...baseDetails, verifyTlsCertificate: true },
      },
    } as any)

    const verifiedClient = createdClients[0]
    const wsUnverifiedRetry = makeWs()
    const bindingUnverified = createSocketBinding()
    await connectPending({ ws: wsUnverifiedRetry, binding: bindingUnverified } as any)({
      type: VALKEY.CONNECTION.connectPending,
      payload: {
        connectionId,
        isRetry: true,
        connectionDetails: { ...baseDetails, verifyTlsCertificate: false },
      },
    } as any)

    assert.strictEqual(createdClients.length, 2)
    assert.strictEqual(verifiedClient.close.mock.calls.length, 0, "verified client must stay open")
    const verifiedOwnerKey = bindingVerified.connections.get(connectionId)!
    assert.strictEqual(findOwnerState(verifiedOwnerKey)?.clients.get(connectionId)?.client, verifiedClient)
  })

  it("isolates cluster clients and cluster topology records by TLS verification setting", async () => {
    const clusterConfigs: any[] = []
    const createdClusters: ReturnType<typeof makeClientMock>[] = []

    probe = mockAuthProbe(() => makeClientMock("1"))
    GlideClient.createClient = mock.fn(async () => makeClientMock("1") as any) as any
    GlideClusterClient.createClient = mock.fn(async (config: any) => {
      clusterConfigs.push(config)
      const c = makeClientMock("1")
      createdClusters.push(c)
      return c as any
    }) as any

    const connectionId = buildConnectionId("127.0.0.1", "6379", 0)
    const baseDetails = {
      host: "127.0.0.1",
      port: "6379",
      username: "tls-cluster",
      password: "secret",
      tls: true,
      endpointType: "cluster-endpoint" as const,
      db: 0,
    }

    const unverifiedMsgs: any[] = []
    const bindingUnverified = createSocketBinding()
    await connectPending({ ws: makeWs(unverifiedMsgs), binding: bindingUnverified } as any)({
      type: VALKEY.CONNECTION.connectPending,
      payload: {
        connectionId,
        connectionDetails: { ...baseDetails, verifyTlsCertificate: false },
      },
    } as any)

    const verifiedMsgs: any[] = []
    const bindingVerified = createSocketBinding()
    await connectPending({ ws: makeWs(verifiedMsgs), binding: bindingVerified } as any)({
      type: VALKEY.CONNECTION.connectPending,
      payload: {
        connectionId,
        connectionDetails: { ...baseDetails, verifyTlsCertificate: true },
      },
    } as any)

    assert.strictEqual(createdClusters.length, 2, "verified cluster connect must create a new cluster client")
    assert.strictEqual(clusterConfigs[0].advancedConfiguration?.tlsAdvancedConfiguration?.insecure, true)
    assert.strictEqual(clusterConfigs[1].advancedConfiguration?.tlsAdvancedConfiguration?.insecure, undefined)

    const unverifiedOwner = findOwnerState(bindingUnverified.connections.get(connectionId)!)!
    const verifiedOwner = findOwnerState(bindingVerified.connections.get(connectionId)!)!
    const unverifiedClusterId = unverifiedOwner.clients.get(connectionId)!.clusterId!
    const verifiedClusterId = verifiedOwner.clients.get(connectionId)!.clusterId!
    assert.notStrictEqual(clusterRecordIdentity(unverifiedOwner), clusterRecordIdentity(verifiedOwner))

    const unverifiedTopo = clusterRecordOf(clusterRecordIdentity(unverifiedOwner), unverifiedClusterId)!.topology
    const verifiedTopo = clusterRecordOf(clusterRecordIdentity(verifiedOwner), verifiedClusterId)!.topology
    assert.strictEqual(Object.values(unverifiedTopo)[0].verifyTlsCertificate, false)
    assert.strictEqual(Object.values(verifiedTopo)[0].verifyTlsCertificate, true)
  })

  it("getExistingConnection refuses reuse when TLS settings differ on the same map", () => {
    const clients = new Map()
    clients.set("c-1", { client: {} as any, tls: true, verifyTlsCertificate: false })
    assert.strictEqual(
      getExistingConnection({ connectionId: "c-1", connectionDetails: { tls: true, verifyTlsCertificate: true } }, clients),
      undefined,
    )
    assert.ok(
      getExistingConnection({ connectionId: "c-1", connectionDetails: { tls: true, verifyTlsCertificate: false } }, clients),
    )
  })
})
