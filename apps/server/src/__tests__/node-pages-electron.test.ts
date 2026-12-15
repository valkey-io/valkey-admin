/* eslint-disable @typescript-eslint/no-explicit-any */
// Runs as Electron: `isElectron` is read once when metrics-orchestrator.ts loads.
process.env.DEPLOYMENT_MODE = "Electron"

import { describe, it, mock, beforeEach, afterEach } from "node:test"
import assert from "node:assert"
import { GlideClient, GlideClusterClient, InfoOptions } from "@valkey/valkey-glide"
import { buildConnectionId } from "valkey-common"
import { connectToValkey, teardownConnection } from "../connection"
import { createOwnerState, type OwnerState } from "../owner"
import { _resetClusterRecords } from "../cluster-records"
import { __test__ as orchestrator } from "../metrics-orchestrator"
import { _reset as resetNodeWatchers } from "../node-watchers"
import { mockAuthProbe } from "./auth-probe-mock"

const SLOTS = [
  [0, 8191, ["10.0.0.1", 6379, "1".repeat(40)]],
  [8192, 16383, ["10.0.0.2", 6379, "2".repeat(40)]],
]

const clusterMock = () => ({
  info: mock.fn(async () => ({ n: "maxmemory_policy:allkeys-lfu" })),
  customCommand: mock.fn(async (args: string[]) => (args[0] === "CLUSTER" && args[1] === "SLOTS" ? SLOTS : [])),
  configGet: mock.fn(async () => ({})),
  close: mock.fn(),
})

const discoveryMock = () => ({
  info: mock.fn(async (sections: string[]) =>
    sections?.includes(InfoOptions.Server) ? "redis_version:8.0.0\r\n" : "cluster_enabled:1"),
  customCommand: mock.fn(async (args: string[]) => (args[0] === "CLUSTER" && args[1] === "SLOTS" ? SLOTS : [])),
  configGet: mock.fn(async () => ({})),
  close: mock.fn(),
})

describe("Electron per-user collectors at a cluster connect", () => {
  let owner: OwnerState
  let spawned: { env: Record<string, string | undefined> }[]
  let probe: { restore: () => void }
  const originals = { standalone: GlideClient.createClient, cluster: GlideClusterClient.createClient }

  beforeEach(() => {
    _resetClusterRecords()
    owner = createOwnerState("password~alice@10.0.0.1:6379")
    spawned = []
    for (const m of ["error", "warn", "log", "debug"] as const) mock.method(console, m, () => {})
    mock.method(orchestrator, "spawnProcess", (_cmd: string, _args: string[], options: any) => {
      spawned.push({ env: options.env })
      return { pid: 4000 + spawned.length, stderr: null, on: () => undefined }
    })
    mock.method(process, "kill", () => true)
    GlideClient.createClient = (async () => discoveryMock()) as any
    GlideClusterClient.createClient = (async () => clusterMock()) as any
    probe = mockAuthProbe(() => ({
      info: async () => "cluster_enabled:1",
      customCommand: async (args: string[]) => (args[0] === "CLUSTER" && args[1] === "SLOTS" ? SLOTS : []),
    }) as any)
  })

  afterEach(() => {
    probe.restore()
    GlideClient.createClient = originals.standalone
    GlideClusterClient.createClient = originals.cluster
    mock.restoreAll()
    resetNodeWatchers()
    _resetClusterRecords()
  })

  it("starts a collector for every primary with the stored password, and the last close stops them", async () => {
    const connectionId = buildConnectionId("10.0.0.1", 6379, 0)
    const ws = { OPEN: 1, readyState: 1, send: mock.fn() } as any
    const payload = {
      connectionId,
      connectionDetails: {
        host: "10.0.0.1", port: "6379", username: "alice", password: "pw-alice",
        tls: false, verifyTlsCertificate: false, endpointType: "node" as const, db: 0,
      },
    }
    const client = await connectToValkey(owner, ws, payload)
    assert.ok(client)
    // The reconcile runs after the commit, without a wait on the connect reply.
    await new Promise((r) => setTimeout(r, 50))

    const nodeIds = [...owner.metricsServerMap.keys()].sort()
    assert.deepStrictEqual(nodeIds, ["10-0-0-1-6379", "10-0-0-2-6379"])
    assert.ok(spawned.every((s) => s.env.VALKEY_PASSWORD === "pw-alice"), "every collector gets the user's password")
    const clusterId = owner.clients.get(connectionId)?.clusterId
    assert.ok(clusterId)
    assert.strictEqual(owner.clusterCredentials.get(clusterId), "pw-alice")

    teardownConnection(owner, connectionId)
    await new Promise((r) => setTimeout(r, 50))
    assert.strictEqual(owner.clusterCredentials.has(clusterId), false)
    assert.strictEqual(owner.metricsServerMap.size, 0)
  })
})
