import fs from "node:fs"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { GlideClusterClient } from "@valkey/valkey-glide"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { sleep, startMultiNodeCollector, waitFor } from "./collector-process.js"
import { readLatencyTestBed, readTestBed } from "./test-bed.js"

const bed = readTestBed()
const latency = readLatencyTestBed()

const newNonce = () => `valkey_admin_${randomBytes(12).toString("hex")}`

/** A user's cluster client with a nonce client name, as the server opens it. */
const userClient = async (port, username, password) => {
  const nonce = newNonce()
  const client = await GlideClusterClient.createClient({
    addresses: [{ host: "127.0.0.1", port }],
    credentials: { username, password },
    clientName: nonce,
    requestTimeout: 5000,
  })
  // A key command on every primary, so the client has a connection on each.
  await client.customCommand(["PING"], { route: "allPrimaries" })
  return { client, nonce }
}

const cli = (port, ...args) => execFileSync("valkey-cli", [
  "-p", String(port), "--user", "alice", "--pass", bed.userPassword, "--no-auth-warning", ...args,
], { encoding: "utf8" }).trim()

const statesOf = (verdict) => Object.fromEntries(Object.entries(verdict.features).map(([name, f]) => [name, f.state]))

/**
 * The expected state of each Activity feature for each test bed user
 * (`tools/collector-e2e/start.sh`).
 */
const ACTIVITY = {
  alice: { commandLogs: "allowed", bigKeys: "allowed", hotKeysSlots: "allowed", hotKeysMonitor: "allowed", monitor: "allowed" },
  bob: { commandLogs: "allowed", bigKeys: "denied", hotKeysSlots: "denied", hotKeysMonitor: "denied", monitor: "allowed" },
  carol: { commandLogs: "allowed", bigKeys: "denied", hotKeysSlots: "denied", hotKeysMonitor: "denied", monitor: "allowed" },
  dave: { commandLogs: "allowed", bigKeys: "denied", hotKeysSlots: "denied", hotKeysMonitor: "denied", monitor: "allowed" },
  erin: { commandLogs: "denied", bigKeys: "allowed", hotKeysSlots: "allowed", hotKeysMonitor: "denied", monitor: "denied" },
  rdb: { commandLogs: "allowed", bigKeys: "allowed", hotKeysSlots: "allowed", hotKeysMonitor: "allowed", monitor: "allowed" },
  frank: { commandLogs: "allowed", bigKeys: "allowed", hotKeysSlots: "allowed", hotKeysMonitor: "allowed", monitor: "allowed" },
}

describe.skipIf(!bed)("the access check on a real cluster", () => {
  let collector
  const clients = []

  beforeAll(async () => {
    collector = await startMultiNodeCollector({
      name: "acc", seedPort: bed.clusterPorts[0], password: bed.collectorPassword,
      env: { LOG_LEVEL: "debug" },
    })
    await waitFor(async () => (await collector.get("/topology")).body.nodes.filter((n) => n.collected).length === 3, 10_000, "topology")
  }, 40_000)

  afterAll(async () => {
    clients.forEach(({ client }) => client.close())
    await collector?.stop()
  })

  const open = async (user) => {
    const entry = await userClient(bed.clusterPorts[0], user, bed.userPassword)
    clients.push(entry)
    return entry
  }

  it.each(Object.keys(ACTIVITY))("gives %s the expected Activity states", async (user) => {
    const { nonce } = await open(user)
    const { status, body } = await collector.post("/access", { nonce, expectedUser: user, page: "activity" })
    expect(status).toBe(200)
    expect(body.binding).toEqual({ bound: true, users: [user] })
    expect(statesOf(body)).toEqual(ACTIVITY[user])
    expect(body.nodeIds).toHaveLength(3)
  })

  it("checks the key gate for the database of the connection, and is not-collected for a database that is not scanned", async () => {
    const { nonce } = await open("frank")
    const states = async (db) => {
      const { status, body } = await collector.post("/access", { nonce, expectedUser: "frank", page: "activity", db })
      expect(status).toBe(200)
      return body.features
    }
    // The collector scans database 0 only (the default).
    expect((await states(0)).bigKeys.state).toBe("allowed")
    const db1 = await states(1)
    expect(db1.bigKeys).toEqual({ state: "not-collected", reason: "The collector does not scan database 1." })
    expect(db1.hotKeysSlots.state).toBe("not-collected")
    expect(db1.commandLogs.state).toBe("allowed")
  })

  it("names the missing permission and the node in a denial", async () => {
    const { nonce } = await open("erin")
    const { body } = await collector.post("/access", { nonce, expectedUser: "erin", page: "activity" })
    expect(body.features.commandLogs.reasons).toHaveLength(3)
    expect(body.features.commandLogs.reasons[0].reason).toContain("commandlog|get")
    expect(body.features.bigKeys.state).toBe("allowed")
  })

  it("gives the key gate reason to a user with a key pattern", async () => {
    const { nonce } = await open("bob")
    const { body } = await collector.post("/access", { nonce, expectedUser: "bob", page: "activity" })
    expect(body.features.bigKeys.reasons[0].reason).toMatch(/all keys|no permissions to access the/)
  })

  it("allows the dashboard for every test user", async () => {
    for (const user of Object.keys(ACTIVITY)) {
      const { nonce } = await open(user)
      const { body } = await collector.post("/access", { nonce, expectedUser: user, page: "dashboard" })
      expect(body.features.dashboard.state, user).toBe("allowed")
    }
  })

  it("is not-bound for a nonce that no node has, and for the wrong expected user", async () => {
    expect((await collector.post("/access", { nonce: newNonce(), expectedUser: "alice", page: "dashboard" })).body.features.dashboard.state)
      .toBe("not-bound")
    const { nonce } = await open("bob")
    const wrong = await collector.post("/access", { nonce, expectedUser: "alice", page: "dashboard" })
    expect(wrong.body.binding).toEqual({ bound: false, users: ["bob"] })
    expect(wrong.body.features.dashboard.state).toBe("not-bound")
  })

  it("binds a nonce through POST /bind", async () => {
    const { nonce } = await open("alice")
    const { status, body } = await collector.post("/bind", { nonce })
    expect(status).toBe(200)
    expect(body).toMatchObject({ found: true, users: ["alice"] })
    expect(body.nodeIds).toHaveLength(3)
  })

  it("refuses a bad nonce, a bad user and an unknown page with 400", async () => {
    const { nonce } = await open("alice")
    for (const body of [
      { nonce: "x", expectedUser: "alice", page: "dashboard" },
      { nonce, expectedUser: "", page: "dashboard" },
      { nonce, expectedUser: "alice", page: "__proto__" },
    ]) {
      expect((await collector.post("/access", body)).status, JSON.stringify(body)).toBe(400)
    }
  })

  // CLIENT PAUSE does not hold ACL and CLIENT commands back, so the node
  // process is stopped: it does not answer, as a node that is down.
  it("gives not-verified, with the node, while one primary does not answer", async () => {
    const { nonce } = await open("alice")
    const topology = (await collector.get("/topology")).body.nodes.filter((n) => n.collected)
    const stopped = topology[1]
    const pid = Number(cli(stopped.port, "INFO", "server").match(/process_id:(\d+)/)[1])
    process.kill(pid, "SIGSTOP")
    try {
      const { body } = await collector.post("/access", { nonce, expectedUser: "alice", page: "dashboard" })
      expect(body.features.dashboard).toMatchObject({ state: "not-verified", nodeIds: [stopped.nodeId] })
      expect(body.binding.bound).toBe(true)
    } finally {
      process.kill(pid, "SIGCONT")
    }
    await waitFor(async () => (await collector.post("/access", { nonce, expectedUser: "alice", page: "dashboard" }))
      .body.features.dashboard.state === "allowed", 20_000, "allowed again")
  }, 40_000)

  // A node page checks only its node: the other primaries get no command, and
  // a stopped primary does not slow the check of another node's page.
  it("checks a node page on its node only", async () => {
    const { nonce } = await open("alice")
    const topology = (await collector.get("/topology")).body.nodes.filter((n) => n.collected)
    const [page, stopped, other] = topology
    const calls = (port) => {
      const stats = cli(port, "INFO", "commandstats")
      return ["acl|dryrun", "client|list"].map((cmd) => Number(stats.match(new RegExp(`cmdstat_${cmd.replace("|", "\\|")}:calls=(\\d+)`))?.[1] ?? 0))
    }
    const before = topology.map((n) => calls(n.port))
    const { status, body } = await collector.post("/access", { nonce, expectedUser: "alice", page: "nodeDashboard", nodeId: page.nodeId })
    expect(status).toBe(200)
    expect(statesOf(body)).toEqual({ nodeDashboard: "allowed", dashboard: "allowed" })
    const after = topology.map((n) => calls(n.port))
    // INFO commandstats itself is not ACL DRYRUN or CLIENT LIST, so the deltas are the check only.
    expect(after[0][0] - before[0][0]).toBe(5)
    expect(after[0][1] - before[0][1]).toBe(1)
    for (const i of [1, 2]) expect(after[i].map((n, j) => n - before[i][j]), topology[i].nodeId).toEqual([0, 0])

    const pid = Number(cli(stopped.port, "INFO", "server").match(/process_id:(\d+)/)[1])
    process.kill(pid, "SIGSTOP")
    try {
      const started = performance.now()
      const stoppedCheck = await collector.post("/access", { nonce, expectedUser: "alice", page: "nodeDashboard", nodeId: other.nodeId })
      expect(performance.now() - started).toBeLessThan(1000)
      expect(statesOf(stoppedCheck.body)).toEqual({ nodeDashboard: "allowed", dashboard: "allowed" })
    } finally {
      process.kill(pid, "SIGCONT")
    }
    expect((await collector.post("/access", { nonce, expectedUser: "alice", page: "activity", nodeId: page.nodeId })).status).toBe(400)
  }, 30_000)

  it("puts no nonce and no password hash in a reply or in the collector log", async () => {
    const { nonce } = await open("bob")
    const hash = cli(bed.clusterPorts[0], "ACL", "GETUSER", "bob").split("\n")[3]
    expect(hash).toMatch(/^[0-9a-f]{64}$/)
    const replies = [
      await collector.post("/access", { nonce, expectedUser: "bob", page: "activity" }),
      await collector.post("/bind", { nonce }),
      await collector.post("/access", { nonce, expectedUser: "alice", page: "activity" }),
    ]
    expect(replies.map((reply) => reply.status)).toEqual([200, 200, 200])
    expect(replies[0].body.features.bigKeys.state).toBe("denied")
    expect(replies[1].body.found).toBe(true)
    for (const reply of replies) {
      expect(JSON.stringify(reply.body)).not.toContain(nonce)
      expect(JSON.stringify(reply.body)).not.toContain(hash)
      expect(JSON.stringify(reply.body)).not.toMatch(/passwords/)
    }
    expect(collector.output()).not.toContain(nonce)
    expect(collector.output()).not.toContain(hash)
  })
})

describe.skipIf(!bed)("the key gate on a collector that scans databases 0 and 2", () => {
  let collector
  let entry

  beforeAll(async () => {
    collector = await startMultiNodeCollector({
      name: "accdb", seedPort: bed.clusterPorts[0], password: bed.collectorPassword,
      env: { VALKEY_ADMIN_COLLECTOR_SETTINGS: JSON.stringify({ databases: [0, 2] }) },
    })
    await waitFor(async () => (await collector.get("/topology")).body.nodes.filter((n) => n.collected).length === 3, 10_000, "topology")
    entry = await userClient(bed.clusterPorts[0], "frank", bed.userPassword)
  }, 40_000)

  afterAll(async () => {
    entry?.client.close()
    await collector?.stop()
  })

  it("denies a user whose database rule does not have the connection's database", async () => {
    const { body } = await collector.post("/access", { nonce: entry.nonce, expectedUser: "frank", page: "activity", db: 2 })
    for (const feature of ["bigKeys", "hotKeysSlots"]) {
      expect(body.features[feature].state, feature).toBe("denied")
      expect(body.features[feature].reasons[0].reason).toBe("The user needs access to database 2.")
    }
    expect(body.features.commandLogs.state).toBe("allowed")
  })
})

describe.skipIf(!latency)("the access check in two rounds of node commands", () => {
  let collector
  let user

  const readStats = () => latency.proxyPorts.map((port) => {
    const file = path.join(latency.stateDir, `proxy-${port}.json`)
    return JSON.parse(fs.readFileSync(file, "utf8"))
  })

  // The ACL and CLIENT bursts on each proxy since `since`, of the collector's connections only.
  const accessBursts = (stats, since) => stats.map(({ connections }) => connections
    .flatMap((c) => c.bursts)
    .filter((b) => b.at >= since && b.commands.some((cmd) => cmd === "ACL" || cmd === "CLIENT"))
    .length)

  beforeAll(async () => {
    collector = await startMultiNodeCollector({
      name: "lat", seedPort: latency.proxyPorts[0], password: latency.collectorPassword,
      config: {
        server: { port: 0, data_dir: "/unused" },
        collector: { batch_ms: 200, batch_max: 500 },
        // A long poll interval, so no collection runs during the measured call.
        epics: [{ name: "memory", poll_ms: 3600000, data_retention_mb: 5, data_retention_days: 5 }],
      },
    })
    await waitFor(async () => (await collector.get("/topology")).body.nodes.filter((n) => n.collected).length === 3, 20_000, "topology")
    user = await userClient(latency.proxyPorts[0], "alice", latency.userPassword)
    // A first check opens the routed connections of the collector client.
    await collector.post("/access", { nonce: user.nonce, expectedUser: "alice", page: "activity" })
    await sleep(500)
  }, 60_000)

  afterAll(async () => {
    user?.client.close()
    await collector?.stop()
  })

  it("sends at most 2 bursts to each node, and takes less than 550 ms", async () => {
    const since = Date.now()
    const started = performance.now()
    const { status, body } = await collector.post("/access", { nonce: user.nonce, expectedUser: "alice", page: "activity" })
    const elapsed = performance.now() - started
    expect(status).toBe(200)
    expect(body.features.bigKeys.state).toBe("allowed")
    await sleep(100)

    const stats = readStats()
    for (const s of stats) expect(s.connections.some((c) => c.bytesIn > 0), "the proxy carried bytes").toBe(true)
    const bursts = accessBursts(stats, since)
    expect(bursts, `bursts on each proxy: ${bursts}`).toEqual(bursts.map((n) => Math.min(n, 2)))
    expect(bursts.every((n) => n >= 1)).toBe(true)
    expect(elapsed).toBeLessThan(550)
    expect(elapsed).toBeGreaterThan(2 * 2 * latency.delayMs - 50)
  }, 20_000)
})
