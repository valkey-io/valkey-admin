/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, beforeEach, afterEach, mock } from "node:test"
import assert from "node:assert"
import { GlideClient, GlideClusterClient } from "@valkey/valkey-glide"
import { VALKEY, gcpTokenRefreshInternals as refreshInternals, registerGcpTokenRefresh, unregisterGcpTokenRefresh } from "valkey-common"
import { GoogleAuth } from "google-auth-library"
import { connectToValkey, teardownConnection } from "../connection"
import { createOwnerState, type ClientEntry, type OwnerState } from "../owner"
import { _resetClusterRecords as resetClusterRecords, allClusterRecords, clusterRecordOf } from "../cluster-records"
import { setCollectorDeps } from "../cluster-id"
import { featureGate, setUserCollectorSupervisor } from "../user-collectors"
import { computeNodeUtilization, clearCpuSamples } from "../node-utilization"
import { _reset as resetNodeWatchers } from "../node-watchers"
import { mockAuthProbe } from "./auth-probe-mock"
import type { ConnectionDetails } from "../actions/connection"

/**
 * Replacement of a connection's client: a retry (`isRetry`), or a connect
 * whose probe proved another client address (a moved connect).
 *
 * The rules under test:
 * 1. Until the commit, the connection's entry is the old entry, unchanged.
 * 2. A failed replacement closes only what it made. The old entry, its
 *    client, its record membership and its access sessions do not change.
 * 3. A committed replacement writes the new entry, ends the access sessions,
 *    leaves the old cluster record when the cluster id changes, and closes the
 *    old client and its token refresh unless another entry uses it.
 * 4. A reuse (same address, no retry) changes nothing of the above.
 */

const NODE_A = "a".repeat(40)
const NODE_B = "b".repeat(40)
const CONN = "cache-internal-6379-db0"
const PEER_A = { address: "10.0.0.7", port: 6379 }
const PEER_B = { address: "10.0.0.8", port: 6379 }

const DETAILS: ConnectionDetails = {
  host: "cache.internal",
  port: "6379",
  username: "carol",
  password: "pw",
  tls: false,
  verifyTlsCertificate: false,
  endpointType: "node",
  db: 0,
}

/** What the node behind the probe and the new clients looks like. Tests change it between connects. */
type Node = {
  peer: { address: string; port: number }
  cluster: boolean
  /** The node id of the one primary in `CLUSTER SLOTS`. */
  nodeId: string
  runId: string
  databases: string
  version: string
  /** Throws from `GlideClient.createClient` on this call number (1-based), once. */
  failStandaloneCreate?: number
  failClusterCreate?: boolean
  /** Throws from the probe's AUTH. */
  wrongPassword?: boolean
  /** A cluster client's first `INFO memory` (the first connect reply read) waits for this promise. */
  holdReply?: Promise<void>
}

const nodeA = (): Node => ({ peer: PEER_A, cluster: false, nodeId: NODE_A, runId: "1".repeat(40), databases: "16", version: "9.0.0" })
const nodeB = (): Node => ({ peer: PEER_B, cluster: false, nodeId: NODE_B, runId: "2".repeat(40), databases: "16", version: "9.0.0" })

type Made = { client: any; kind: "standalone" | "cluster"; config: any }

/** A Glide client mock of the right class, so `instanceof` checks in the code see it as Glide. */
const glideClient = (kind: "standalone" | "cluster", node: () => Node) => {
  // Each client keeps the hold of the node at its creation, so a later client does not wait on it.
  const hold = kind === "cluster" ? node().holdReply : undefined
  return Object.assign(
    Object.create(kind === "cluster" ? GlideClusterClient.prototype : GlideClient.prototype),
    {
      close: mock.fn(),
      info: mock.fn(async (sections: string[]) => {
        const n = node()
        if (String(sections).toLowerCase().includes("server")) return `valkey_version:${n.version}\r\nrun_id:${n.runId}\r\n`
        if (hold) await hold
        return kind === "cluster" ? { a: "maxmemory_policy:allkeys-lru" } : "maxmemory_policy:allkeys-lru"
      }),
      customCommand: mock.fn(async (args: string[]) => {
        if (args[0] === "CLUSTER" && args[1] === "SLOTS") return [[0, 16383, [node().peer.address, 6379, node().nodeId]]]
        if (args[0] === "COMMAND") return [null]
        throw new Error("not available")
      }),
      configGet: mock.fn(async (keys: string[]) => (keys.includes("cluster-databases") ? {} : { databases: node().databases })),
    },
  )
}

/** A promise and the function that resolves it. */
const deferred = () => {
  let resolve!: () => void
  const promise = new Promise<void>((r) => { resolve = r })
  return { promise, resolve }
}

/** Let pending promise callbacks run. */
const flush = async () => { for (let i = 0; i < 50; i++) await Promise.resolve() }

describe("replacing a connection's client", () => {
  let owner: OwnerState
  let node: Node
  let made: Made[]
  let messages: any[]
  let ws: any
  let restoreProbe: () => void
  let standaloneCalls: number
  const originals = { standalone: GlideClient.createClient, cluster: GlideClusterClient.createClient }

  beforeEach(() => {
    resetClusterRecords()
    resetNodeWatchers()
    clearCpuSamples()
    owner = createOwnerState("password~carol@cache.internal:6379")
    node = nodeA()
    made = []
    messages = []
    standaloneCalls = 0
    ws = { OPEN: 1, readyState: 1, send: (m: string) => messages.push(JSON.parse(m)) }
    GlideClient.createClient = (async (config: any) => {
      standaloneCalls++
      if (node.failStandaloneCreate === standaloneCalls) throw new Error("standalone create failed")
      const client = glideClient("standalone", () => node)
      made.push({ client, kind: "standalone", config })
      return client
    }) as any
    GlideClusterClient.createClient = (async (config: any) => {
      if (node.failClusterCreate) throw new Error("cluster create failed")
      const client = glideClient("cluster", () => node)
      made.push({ client, kind: "cluster", config })
      return client
    }) as any
    restoreProbe = mockAuthProbe(() => {
      if (node.wrongPassword) throw Object.assign(new Error("WRONGPASS invalid username-password pair"), { name: "ReplyError" })
      const probeClient = glideClient("standalone", () => node)
      return {
        info: async (sections: any) => String(sections).toLowerCase().includes("cluster")
          ? `cluster_enabled:${node.cluster ? 1 : 0}`
          : `run_id:${node.runId}\r\n`,
        customCommand: probeClient.customCommand,
      }
    }, () => node.peer).restore
    for (const m of ["log", "warn", "error"] as const) mock.method(console, m, () => {})
  })

  afterEach(() => {
    restoreProbe()
    GlideClient.createClient = originals.standalone
    GlideClusterClient.createClient = originals.cluster
    setCollectorDeps({ supervisor: undefined, bind: async () => ({ found: false, users: [] }) })
    setUserCollectorSupervisor(undefined)
    mock.restoreAll()
  })

  const connect = (overrides: Partial<ConnectionDetails> = {}, extra: { isRetry?: boolean; connectionId?: string } = {}) =>
    connectToValkey(owner, ws, {
      connectionDetails: { ...DETAILS, ...overrides },
      connectionId: extra.connectionId ?? (overrides.db ? `cache-internal-6379-db${overrides.db}` : CONN),
      ...(extra.isRetry && { isRetry: true }),
    })

  const lastType = () => messages.at(-1)?.type
  const closes = (client: any) => client.close.mock.calls.length
  const memberOf = (clusterId: string | undefined) =>
    clusterId !== undefined && clusterRecordOf(owner.recordScope, clusterId)?.members.has(`${owner.ownerKey}|${CONN}`) === true

  /** Connect once, and return the entry and the client it committed. */
  const first = async (n: Partial<Node> = {}, overrides: Partial<ConnectionDetails> = {}) => {
    node = { ...node, ...n }
    await connect(overrides)
    const id = overrides.db ? `cache-internal-6379-db${overrides.db}` : CONN
    const entry = owner.clients.get(id)
    assert.ok(entry, "the first connect commits an entry")
    return entry
  }

  // ---------------------------------------------------------------- moved and retry: what starts a replacement

  describe("which connects replace the client", () => {
    it("reuses the client when the probe proves the same address", async () => {
      const old = await first()
      const result = await connect()
      assert.strictEqual(result, old.client)
      assert.strictEqual(owner.clients.get(CONN), old, "the same entry object")
      assert.strictEqual(made.length, 1, "no new client")
      assert.strictEqual(closes(old.client), 0)
    })

    it("replaces the client when the probe proves another address", async () => {
      const old = await first()
      node = nodeB()
      const result = await connect()
      assert.notStrictEqual(result, old.client)
      assert.strictEqual(owner.clients.get(CONN)?.client, result)
      assert.deepStrictEqual(owner.clients.get(CONN)?.address, { host: "10.0.0.8", port: 6379 })
      assert.strictEqual(closes(old.client), 1)
    })

    it("replaces the client on a retry to the same address", async () => {
      const old = await first()
      const result = await connect({}, { isRetry: true })
      assert.notStrictEqual(result, old.client)
      assert.strictEqual(closes(old.client), 1)
    })

    it("reuses a client with no address (made before the address was kept) on a plain connect", async () => {
      const legacy = glideClient("standalone", () => node)
      owner.clients.set(CONN, { client: legacy, valkeyUser: "carol" })
      const result = await connect()
      assert.strictEqual(result, legacy, "an entry with no address is not treated as moved")
      assert.strictEqual(closes(legacy), 0)
    })

    it("keeps the host name in the entry for verified TLS, and reuses it whatever IP the probe reached", async () => {
      // Verified TLS gives Glide the host name, and the certificate check protects the reuse.
      owner = createOwnerState("password~carol@cache.internal:6379")
      const old = await first({}, { tls: true, verifyTlsCertificate: true })
      assert.deepStrictEqual(old.address, { host: "cache.internal", port: 6379 })
      node = nodeB()
      const result = await connect({ tls: true, verifyTlsCertificate: true })
      assert.strictEqual(result, old.client)
      assert.strictEqual(closes(old.client), 0)
    })
  })

  // ---------------------------------------------------------------- commit: what the new entry holds

  describe("a committed replacement", () => {
    for (const isRetry of [false, true]) {
      const how = isRetry ? "a retry" : "a moved connect"

      it(`standalone to standalone (${how}): one new client, the old one closed, the entry complete`, async () => {
        const old = await first()
        node = isRetry ? nodeA() : nodeB()
        await connect({}, { isRetry })
        const entry = owner.clients.get(CONN)!
        assert.strictEqual(made.length, 2)
        assert.strictEqual(entry.client, made[1].client)
        assert.match(entry.clientName ?? "", /^valkey_admin_[0-9a-f]{24}$/)
        assert.notStrictEqual(entry.clientName, old.clientName, "a new nonce")
        assert.strictEqual(entry.valkeyUser, "carol")
        assert.strictEqual(entry.clusterId, undefined)
        assert.strictEqual(closes(old.client), 1)
        assert.strictEqual(closes(entry.client), 0)
        assert.strictEqual(lastType(), VALKEY.CONNECTION.standaloneConnectFulfilled)
      })

      it(`cluster to standalone (${how}): closes the old cluster client and leaves its record`, async () => {
        const old = await first({ cluster: true })
        assert.ok(old.clusterId)
        assert.ok(memberOf(old.clusterId), "the first connect joined the record")
        node = { ...(isRetry ? nodeA() : nodeB()), cluster: false }
        await connect({}, { isRetry })
        const entry = owner.clients.get(CONN)!
        assert.ok(entry.client instanceof GlideClient && !(entry.client instanceof GlideClusterClient))
        assert.strictEqual(entry.clusterId, undefined)
        assert.strictEqual(closes(old.client), 1, "the old cluster client is closed")
        assert.strictEqual(memberOf(old.clusterId), false, "the old record has no member for this connection")
        assert.strictEqual(clusterRecordOf(owner.recordScope, old.clusterId!), undefined, "an empty record goes")
      })

      it(`standalone to cluster (${how}): closes the old client and joins the new record`, async () => {
        const old = await first()
        node = { ...(isRetry ? nodeA() : nodeB()), cluster: true }
        await connect({}, { isRetry })
        const entry = owner.clients.get(CONN)!
        assert.ok(entry.client instanceof GlideClusterClient)
        assert.ok(memberOf(entry.clusterId))
        assert.strictEqual(closes(old.client), 1)
        assert.strictEqual(lastType(), VALKEY.CONNECTION.clusterConnectFulfilled)
      })

      it(`cluster to another cluster (${how}): leaves the old record and joins the new one`, async () => {
        const old = await first({ cluster: true })
        node = { ...nodeB(), cluster: true, ...(isRetry && { peer: PEER_A }) }
        await connect({}, { isRetry })
        const entry = owner.clients.get(CONN)!
        assert.notStrictEqual(entry.clusterId, old.clusterId)
        assert.strictEqual(memberOf(old.clusterId), false)
        assert.ok(memberOf(entry.clusterId))
        assert.strictEqual(closes(old.client), 1)
        assert.deepStrictEqual(allClusterRecords().map((r) => r.clusterId), [entry.clusterId], "only the new record is left")
      })
    }

    it("cluster to the same cluster on a retry: keeps the record and its membership", async () => {
      const old = await first({ cluster: true })
      await connect({}, { isRetry: true })
      const entry = owner.clients.get(CONN)!
      assert.strictEqual(entry.clusterId, old.clusterId, "the same cluster id")
      assert.ok(memberOf(entry.clusterId), "still a member")
      assert.strictEqual(allClusterRecords().length, 1)
      assert.strictEqual(closes(old.client), 1)
    })

    it("clears the CPU baselines of the old cluster's nodes when the cluster changes", async () => {
      const old = await first({ cluster: true })
      const oldNodeId = Object.keys(clusterRecordOf(owner.recordScope, old.clusterId!)!.topology)[0]
      const scope = owner.ownerKey
      computeNodeUtilization(oldNodeId, { CPU: { used_cpu_sys: "1", used_cpu_user: "1" } }, 1_000, scope)
      const before = computeNodeUtilization(oldNodeId, { CPU: { used_cpu_sys: "2", used_cpu_user: "2" } }, 5_000, scope)
      assert.notStrictEqual(before.cpu_utilization_percent, null, "a baseline exists")
      node = { ...nodeB(), cluster: true }
      await connect()
      const after = computeNodeUtilization(oldNodeId, { CPU: { used_cpu_sys: "3", used_cpu_user: "3" } }, 9_000, scope)
      assert.strictEqual(after.cpu_utilization_percent, null, "the old node's baseline is cleared")
    })

    it("keeps the CPU baselines when a retry stays on the same cluster", async () => {
      const old = await first({ cluster: true })
      const nodeId = Object.keys(clusterRecordOf(owner.recordScope, old.clusterId!)!.topology)[0]
      const scope = owner.ownerKey
      computeNodeUtilization(nodeId, { CPU: { used_cpu_sys: "1", used_cpu_user: "1" } }, 1_000, scope)
      await connect({}, { isRetry: true })
      const after = computeNodeUtilization(nodeId, { CPU: { used_cpu_sys: "2", used_cpu_user: "2" } }, 5_000, scope)
      assert.notStrictEqual(after.cpu_utilization_percent, null, "the baseline is kept")
    })

    it("sends the browser the host name it entered, not the proven IP", async () => {
      await first({ cluster: true })
      node = { ...nodeB(), cluster: true }
      await connect()
      const reply = messages.filter((m) => m.type === VALKEY.CONNECTION.clusterConnectFulfilled).at(-1)
      assert.deepStrictEqual(reply.payload.address, { host: "cache.internal", port: 6379 })
    })

    it("stops the token refresh of the old client", async () => {
      const old = await first({ cluster: true })
      registerGcpTokenRefresh(old.client, "old", true, true, "/ca.pem")
      try {
        node = { ...nodeB(), cluster: true }
        await connect()
        assert.strictEqual(refreshInternals.isRegistered(old.client), false)
      } finally {
        unregisterGcpTokenRefresh(old.client)
      }
    })

    it("keeps the old client open when another connection of the owner uses it", async () => {
      const old = await first({ cluster: true })
      owner.clients.set("sibling", { ...old })
      node = { ...nodeB(), cluster: true }
      await connect()
      assert.strictEqual(closes(old.client), 0, "the sibling still uses it")
      assert.strictEqual(owner.clients.get("sibling")?.client, old.client)
    })

    it("registers the token refresh of the new GCP IAM client, and stops the old one", async () => {
      mock.method(GoogleAuth.prototype, "getAccessToken", async () => "token")
      const prior = process.env.VALKEY_CA_CERT_PATH
      process.env.VALKEY_CA_CERT_PATH = new URL(import.meta.url).pathname
      const gcp = { authType: "gcp-iam" as const, tls: true, verifyTlsCertificate: true, username: undefined, password: undefined }
      owner = createOwnerState("gcp-iam~default@cache.internal:6379")
      try {
        const old = await first({}, gcp)
        assert.ok(refreshInternals.isRegistered(old.client), "the first client refreshes")
        await connect(gcp, { isRetry: true })
        const entry = owner.clients.get(CONN)!
        assert.notStrictEqual(entry.client, old.client)
        assert.ok(refreshInternals.isRegistered(entry.client), "the new client refreshes")
        assert.strictEqual(refreshInternals.isRegistered(old.client), false, "the old client does not")
        unregisterGcpTokenRefresh(entry.client)
      } finally {
        if (prior === undefined) delete process.env.VALKEY_CA_CERT_PATH
        else process.env.VALKEY_CA_CERT_PATH = prior
      }
    })
  })

  // ---------------------------------------------------------------- failures: the old entry survives

  describe("a failed replacement keeps the old entry", () => {
    /** Run `fail` as the second connect and check that nothing of the old entry changed. */
    const assertKept = async (
      start: Partial<Node>,
      fail: () => Promise<unknown>,
      startDetails: Partial<ConnectionDetails> = {},
    ): Promise<void> => {
      const old = await first(start, startDetails)
      const id = startDetails.db ? `cache-internal-6379-db${startDetails.db}` : CONN
      const snapshot = { ...old }
      const recordsBefore = allClusterRecords().map((r) => `${r.clusterId}:${[...r.members.keys()].join(",")}`)
      const madeBefore = made.length
      const result = await fail()
      assert.strictEqual(result, undefined, "the connect fails")
      assert.strictEqual(lastType(), VALKEY.CONNECTION.connectRejected)
      assert.strictEqual(owner.clients.get(id), old, "the same entry object is in place")
      assert.deepStrictEqual({ ...owner.clients.get(id) }, snapshot, "no field of the entry changed")
      assert.strictEqual(closes(old.client), 0, "the old client stays open")
      assert.deepStrictEqual(allClusterRecords().map((r) => `${r.clusterId}:${[...r.members.keys()].join(",")}`), recordsBefore,
        "no record or membership changed")
      for (const m of made.slice(madeBefore)) assert.strictEqual(closes(m.client), 1, `the new ${m.kind} client is closed`)
    }

    for (const isRetry of [false, true]) {
      const how = isRetry ? "retry" : "moved connect"
      const target = () => (isRetry ? nodeA() : nodeB())

      it(`when the new standalone client cannot be made (${how})`, () =>
        assertKept({}, () => { node = { ...target(), failStandaloneCreate: standaloneCalls + 1 }; return connect({}, { isRetry }) }))

      it(`when the database is out of range on the new node (${how})`, () =>
        assertKept({}, () => { node = { ...target(), databases: "2" }; return connect({ db: 5 }, { isRetry, connectionId: CONN }) }))

      it(`when the client of the final database cannot be made (${how})`, () =>
        assertKept({}, () => {
          node = { ...target(), failStandaloneCreate: standaloneCalls + 2 }
          return connect({ db: 3 }, { isRetry, connectionId: CONN })
        }))

      it(`when the new cluster client cannot be made (${how})`, () =>
        assertKept({ cluster: true }, () => { node = { ...target(), cluster: true, failClusterCreate: true }; return connect({}, { isRetry }) }))

      it(`when the new cluster's version does not support the database (${how})`, () =>
        assertKept({ cluster: true }, () => {
          node = { ...target(), cluster: true, version: "8.1.0" }
          return connect({ db: 2 }, { isRetry, connectionId: CONN })
        }))

      it(`when the cluster discovery client cannot be made (${how})`, () =>
        assertKept({ cluster: true }, () => {
          node = { ...target(), cluster: true, failStandaloneCreate: standaloneCalls + 1 }
          return connect({}, { isRetry })
        }))

      it(`when Valkey rejects the password (${how})`, () =>
        assertKept({}, () => { node = { ...target(), wrongPassword: true }; return connect({}, { isRetry }) }))
    }

    it("keeps the old cluster entry when a cluster becomes standalone and the new client fails", () =>
      assertKept({ cluster: true }, () => { node = { ...nodeB(), failStandaloneCreate: standaloneCalls + 1 }; return connect() }))

    it("closes the discovery client when the cluster version check fails", async () => {
      await first({ cluster: true })
      node = { ...nodeB(), cluster: true, version: "8.1.0" }
      await connect({ db: 2 }, { connectionId: CONN })
      const discovery = made.at(-1)!
      assert.strictEqual(discovery.kind, "standalone")
      assert.strictEqual(closes(discovery.client), 1, "closed once, not twice")
    })

    it("lets other actions see the old entry, never no entry, while the replacement runs", async () => {
      const old = await first({ cluster: true })
      let seenDuring: ClientEntry | undefined | "unset" = "unset"
      const realCluster = GlideClusterClient.createClient
      GlideClusterClient.createClient = (async (config: any) => {
        seenDuring = owner.clients.get(CONN)
        return realCluster(config)
      }) as any
      node = { ...nodeB(), cluster: true }
      await connect()
      assert.strictEqual(seenDuring, old, "the old entry, not the discovery client, during the replacement")
      assert.notStrictEqual(owner.clients.get(CONN), old, "the new entry after it")
    })
  })

  // ---------------------------------------------------------------- access sessions

  describe("access sessions", () => {
    const collector = (name: string, runId: string) => ({
      name, state: "ready", metricsURI: `http://${name}.test`, key: "k".repeat(64), pid: 1, lastSeen: 0, config: {},
      topology: { name, mode: "standalone", nodes: [{ nodeId: `${name}-n`, host: name, port: 6379, collected: true, runId }] },
    }) as any
    let accessCalls: string[]
    /** When set, collector `one`'s `/access` reply waits for this promise. */
    let holdOne: Promise<void> | undefined
    const originalFetch = globalThis.fetch

    beforeEach(() => {
      const one = collector("one", nodeA().runId)
      const two = collector("two", nodeB().runId)
      setUserCollectorSupervisor({ get: (n) => ({ one, two } as any)[n], all: () => [one, two] })
      setCollectorDeps({ supervisor: { all: () => [one, two] } as any, bind: async () => ({ found: true, users: ["carol"] }) })
      accessCalls = []
      holdOne = undefined
      // Collector `one` allows the feature, collector `two` denies it.
      globalThis.fetch = (async (url: any) => {
        const host = new URL(String(url)).host
        accessCalls.push(host)
        if (host === "one.test" && holdOne) await holdOne
        const state = host === "one.test" ? "allowed" : "denied"
        const features = Object.fromEntries(["commandLogs", "bigKeys", "hotKeysSlots", "hotKeysMonitor", "monitor"].map((f) => [f, { state }]))
        return { ok: true, status: 200, json: async () => ({ binding: { bound: true, users: ["carol"] }, features }) } as any
      }) as any
    })

    afterEach(() => { globalThis.fetch = originalFetch })

    const gate = () => featureGate(ws, owner, CONN, "commandLogs")

    for (const isRetry of [false, true]) {
      it(`checks the user again on the new collector after ${isRetry ? "a retry" : "a moved connect"}`, async () => {
        await first()
        assert.strictEqual(owner.clients.get(CONN)?.collectorName, "one")
        assert.ok("handle" in await gate(), "allowed on collector one")
        node = { ...nodeB(), ...(isRetry && { peer: PEER_A }) }
        await connect({}, { isRetry })
        assert.strictEqual(owner.clients.get(CONN)?.collectorName, "two")
        const callsBefore = accessCalls.length
        const after = await gate()
        assert.deepStrictEqual(after, { denied: { state: "denied" } }, "collector two denies, and the old verdict is gone")
        assert.strictEqual(accessCalls.length - callsBefore, 1, "a new access check ran")
      })
    }

    it("keeps the verdict when the connect reuses the client", async () => {
      await first()
      assert.ok("handle" in await gate())
      await connect()
      const callsBefore = accessCalls.length
      assert.ok("handle" in await gate(), "still allowed")
      assert.strictEqual(accessCalls.length - callsBefore, 0, "no new check for a reuse")
    })

    it("keeps the verdict when the replacement fails", async () => {
      await first()
      assert.ok("handle" in await gate())
      node = { ...nodeB(), failStandaloneCreate: standaloneCalls + 1 }
      await connect()
      const callsBefore = accessCalls.length
      assert.ok("handle" in await gate(), "the old client and its verdict stay")
      assert.strictEqual(accessCalls.length - callsBefore, 0)
    })

    // A data request that already waits for the access check of the old
    // collector when a connect commits a new client.
    describe("a request that waits for the access check during a connect", () => {
      /** Start a gate on collector `one` and hold its access reply. Returns the gate and the release. */
      const waitingGate = async () => {
        const held = deferred()
        holdOne = held.promise
        const pending = gate()
        await flush()
        assert.ok(accessCalls.includes("one.test"), "the check on collector one started")
        return { pending, release: () => { holdOne = undefined; held.resolve() } }
      }

      for (const isRetry of [false, true]) {
        it(`refuses the verdict of the old collector when ${isRetry ? "a retry" : "a moved connect"} commits another one`, async () => {
          await first()
          const { pending, release } = await waitingGate()
          node = { ...nodeB(), ...(isRetry && { peer: PEER_A }) }
          await connect({}, { isRetry })
          assert.strictEqual(owner.clients.get(CONN)?.collectorName, "two")
          release()
          assert.deepStrictEqual(await pending, { denied: { state: "not-verified" } }, "no data with collector one's verdict")
          assert.deepStrictEqual(await gate(), { denied: { state: "denied" } }, "the next request checks collector two")
        })
      }

      it("refuses the verdict when a retry keeps the collector but makes a new client (new nonce)", async () => {
        await first()
        const oldNonce = owner.clients.get(CONN)!.clientName
        const { pending, release } = await waitingGate()
        await connect({}, { isRetry: true })
        assert.strictEqual(owner.clients.get(CONN)?.collectorName, "one", "the same collector")
        assert.notStrictEqual(owner.clients.get(CONN)?.clientName, oldNonce, "a new nonce")
        release()
        assert.deepStrictEqual(await pending, { denied: { state: "not-verified" } })
        assert.ok("handle" in await gate(), "the next request checks the new client and allows it")
      })

      it("refuses the verdict when the connection is torn down during the wait", async () => {
        await first()
        const { pending, release } = await waitingGate()
        teardownConnection(owner, CONN)
        release()
        assert.deepStrictEqual(await pending, { denied: { state: "not-verified" } })
      })

      it("keeps the verdict when a connect reuses the client during the wait", async () => {
        await first()
        const { pending, release } = await waitingGate()
        await connect()
        release()
        const result = await pending
        assert.ok("handle" in result, "allowed")
        assert.strictEqual((result as any).handle.name, "one")
      })

      it("keeps the verdict when nothing changes during the wait", async () => {
        await first()
        const { pending, release } = await waitingGate()
        release()
        const result = await pending
        assert.ok("handle" in result)
        assert.strictEqual((result as any).handle.name, "one")
      })

      it("keeps the verdict when a failed replacement leaves the entry as it was", async () => {
        await first()
        const { pending, release } = await waitingGate()
        node = { ...nodeB(), failStandaloneCreate: standaloneCalls + 1 }
        await connect()
        release()
        assert.ok("handle" in await pending)
      })
    })
  })

  describe("a cluster reuse during an access check", () => {
    const CLUSTER_COLLECTOR = {
      name: "prod", state: "ready", metricsURI: "http://prod.test", key: "k".repeat(64), pid: 1, lastSeen: 0, config: {},
      topology: {
        name: "prod", mode: "cluster",
        nodes: [{ nodeId: "prod-n", host: "10.0.0.7", port: 6379, collected: true, valkeyNodeId: NODE_A }],
      },
    } as any
    const originalFetch = globalThis.fetch
    let holdProd: Promise<void> | undefined

    beforeEach(() => {
      setUserCollectorSupervisor({ get: (n) => (n === "prod" ? CLUSTER_COLLECTOR : undefined), all: () => [CLUSTER_COLLECTOR] })
      setCollectorDeps({ supervisor: { all: () => [CLUSTER_COLLECTOR] } as any, bind: async () => ({ found: true, users: ["carol"] }) })
      holdProd = undefined
      globalThis.fetch = (async () => {
        if (holdProd) await holdProd
        const features = Object.fromEntries(
          ["commandLogs", "bigKeys", "hotKeysSlots", "hotKeysMonitor", "monitor"].map((f) => [f, { state: "allowed" }]),
        )
        return { ok: true, status: 200, json: async () => ({ binding: { bound: true, users: ["carol"] }, features }) } as any
      }) as any
    })

    afterEach(() => { globalThis.fetch = originalFetch })

    it("keeps the verdict when a cluster reuse writes a new entry object for the same client", async () => {
      const old = await first({ cluster: true })
      assert.strictEqual(old.collectorName, "prod")
      const held = deferred()
      holdProd = held.promise
      const pending = featureGate(ws, owner, CONN, "commandLogs")
      await flush()
      await connect()
      const now = owner.clients.get(CONN)!
      assert.notStrictEqual(now, old, "the reuse wrote a new entry object")
      assert.strictEqual(now.client, old.client, "for the same client")
      held.resolve()
      const result = await pending
      assert.ok("handle" in result, "a reuse does not refuse the waiting request")
    })
  })

  // ---------------------------------------------------------------- the cluster record and slow reply reads

  describe("the cluster record, when the connect reply reads are slow", () => {
    const OTHER = "cache-internal-6379-other"
    const registered = (id: string | undefined) => id !== undefined && clusterRecordOf(owner.recordScope, id) !== undefined
    const isMember = (id: string | undefined, connectionId: string) =>
      id !== undefined && clusterRecordOf(owner.recordScope, id)?.members.has(`${owner.ownerKey}|${connectionId}`) === true

    for (const replace of [false, true]) {
      const how = replace ? "a replacement" : "a new connection"

      it(`joins a registered record when the record's last member leaves during the reads (${how})`, async () => {
        // The other connection is the record's only member.
        node = { ...nodeA(), cluster: true }
        await connect({}, { connectionId: OTHER })
        const id = owner.clients.get(OTHER)!.clusterId
        if (replace) {
          // This connection starts on a standalone node, then a retry makes it a cluster connection.
          node = { ...nodeA(), cluster: false }
          await connect()
        }
        const held = deferred()
        node = { ...nodeA(), cluster: true, holdReply: held.promise }
        const connecting = connect({}, replace ? { isRetry: true } : {})
        await flush()
        teardownConnection(owner, OTHER)
        assert.strictEqual(registered(id), false, "the record went with its last member")
        held.resolve()
        await connecting
        const entry = owner.clients.get(CONN)!
        assert.ok(entry.clusterId)
        assert.ok(registered(entry.clusterId), "the connection's record is in the registry")
        assert.ok(isMember(entry.clusterId, CONN), "and the connection is its member")
        assert.ok(clusterRecordOf(owner.recordScope, entry.clusterId)?.topology, "so node pages find the topology")
      })

      it(`gives two connects to one cluster one cluster id when the first one's reads are slow (${how})`, async () => {
        if (replace) {
          node = { ...nodeA(), cluster: false }
          await connect()
        }
        const held = deferred()
        node = { ...nodeA(), cluster: true, holdReply: held.promise }
        const slow = connect({}, replace ? { isRetry: true } : {})
        await flush()
        // The second connect starts while the first one waits for its reply reads.
        node = { ...nodeA(), cluster: true }
        const fast = connect({}, { connectionId: OTHER })
        await flush()
        held.resolve()
        await Promise.all([slow, fast])
        const ids = [owner.clients.get(CONN)?.clusterId, owner.clients.get(OTHER)?.clusterId]
        assert.ok(ids[0] && ids[1])
        assert.strictEqual(ids[0], ids[1], "one cluster, one id")
        assert.strictEqual(allClusterRecords().length, 1, "one record")
        assert.ok(isMember(ids[0], CONN) && isMember(ids[0], OTHER), "both are members")
      })
    }

    it("reuses a cluster client and keeps it in its record when the record's other member leaves during the reads", async () => {
      node = { ...nodeA(), cluster: true }
      await connect()
      await connect({}, { connectionId: OTHER })
      const id = owner.clients.get(CONN)!.clusterId
      const entry = owner.clients.get(CONN)!
      // The reuse reads the reply on the existing client. Hold that read.
      const held = deferred()
      const realInfo = entry.client.info
      ;(entry.client as any).info = async (sections: unknown) => { await held.promise; return realInfo(sections as any) }
      const reusing = connect()
      await flush()
      teardownConnection(owner, OTHER)
      held.resolve()
      await reusing
      assert.strictEqual(owner.clients.get(CONN)?.clusterId, id)
      assert.ok(registered(id), "the record stays, because this connection is still a member")
      assert.ok(isMember(id, CONN))
    })
  })

  // ---------------------------------------------------------------- teardown during a connect

  describe("teardown during a replacement", () => {
    it("does not close or release anything twice when the old entry was torn down during the connect", async () => {
      const old = await first({ cluster: true })
      const realCluster = GlideClusterClient.createClient
      GlideClusterClient.createClient = (async (config: any) => {
        teardownConnection(owner, CONN)
        return realCluster(config)
      }) as any
      node = { ...nodeB(), cluster: true }
      const result = await connect()
      assert.ok(result, "the replacement still commits")
      assert.strictEqual(owner.clients.get(CONN)?.client, result)
      assert.strictEqual(closes(old.client), 1, "closed once, by the teardown")
      assert.strictEqual(memberOf(old.clusterId), false)
      assert.ok(memberOf(owner.clients.get(CONN)?.clusterId), "the new entry is a member of its record")
    })
  })
})
