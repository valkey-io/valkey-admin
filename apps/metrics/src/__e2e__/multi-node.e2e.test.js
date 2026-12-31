import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { fastConfig, readRows, sleep, startMultiNodeCollector, waitFor } from "./collector-process.js"
import { readTestBed } from "./test-bed.js"

const bed = readTestBed()

/** Run one command on one node as `alice`, who has every permission. */
const cli = (port, ...args) => execFileSync("valkey-cli", [
  "-p", String(port), "--user", "alice", "--pass", bed.userPassword, "--no-auth-warning", ...args,
], { encoding: "utf8" }).trim()

const nodeIdOf = (port) => `127-0-0-1-${port}`

/** Primaries with their slot ranges and replicas, from `CLUSTER NODES`. */
const readLayout = () => {
  const lines = cli(bed.clusterPorts[0], "CLUSTER", "NODES").split("\n")
  const nodes = lines.map((line) => {
    const [id, address, flags, primaryId, , , , , ...slots] = line.split(" ")
    return { id, port: Number(address.split(":")[1].split("@")[0]), primary: flags.includes("master"), primaryId, slots }
  })
  return nodes.filter((n) => n.primary).map((p) => ({
    ...p,
    replicas: nodes.filter((n) => n.primaryId === p.id).map((n) => n.port),
  })).sort((a, b) => a.port - b.port)
}

/** The INFO and CLUSTER SHARDS call counts of one node. This read is one INFO call. */
const callCounts = (port) => {
  const lines = cli(port, "INFO", "commandstats").split("\n")
  const calls = (command) => {
    const line = lines.find((l) => l.startsWith(`cmdstat_${command}:`))
    return line ? Number(/calls=(\d+)/.exec(line)[1]) : 0
  }
  return { info: calls("info"), shards: calls("cluster|shards") }
}

const topologyByPort = async (collector) => {
  const { status, body } = await collector.get("/topology")
  expect(status).toBe(200)
  return new Map(body.nodes.map((n) => [n.port, n]))
}

const waitRoles = (primaryPort, replicaPort) => waitFor(() =>
  cli(primaryPort, "INFO", "replication").includes("role:master")
  && cli(replicaPort, "INFO", "replication").includes("role:slave"), 30_000, `${primaryPort} primary again`)

/** Move slot ranges ("5461-10922" or "42") with atomic slot migration, and wait until the target owns them. */
const migrate = (fromPort, ranges, toId) => {
  const bounds = ranges.flatMap((range) => {
    const [start, end = start] = range.split("-")
    return [start, end]
  })
  cli(fromPort, "CLUSTER", "MIGRATESLOTS", "SLOTSRANGE", ...bounds, "NODE", toId)
  return waitFor(() => {
    const owner = readLayout().find((p) => p.id === toId)
    return ranges.every((range) => owner?.slots.includes(range) || owner?.slots.some((s) => s.includes("-") && covers(s, range)))
  }, 30_000, "slot migration")
}

const covers = (outer, inner) => {
  const [a, b] = outer.split("-").map(Number)
  const [c, d = c] = inner.split("-").map(Number)
  return a <= c && d <= b
}

describe.skipIf(!bed)("one collector for a whole cluster", () => {
  let layout

  beforeAll(() => {
    layout = readLayout()
    expect(layout).toHaveLength(3)
    // Keys on every primary.
    for (let i = 0; i < 300; i++) execFileSync("valkey-cli", ["-c", "-p", String(bed.clusterPorts[0]), "--user", "alice", "--pass", bed.userPassword, "--no-auth-warning", "SET", `key:${i}`, "x".repeat(10 + i)])
  })

  describe("load on each node (default settings)", () => {
    let collector

    afterAll(async () => { await collector?.stop() })

    // The hotslots epic adds 1 INFO memory to each primary for each 60 s, so the bound has 1 more call.
    it("sends at most 2 INFO calls to each primary and 1 CLUSTER SHARDS for each 5 s", async () => {
      collector = await startMultiNodeCollector({ name: "load", seedPort: bed.clusterPorts[0], password: bed.collectorPassword })
      await waitFor(async () => layout.every((p) => readRows(collector.dataDir, nodeIdOf(p.port), "memory").length > 0), 30_000, "first rows")

      const allPorts = bed.clusterPorts
      const before = new Map(allPorts.map((port) => [port, callCounts(port)]))
      const started = Date.now()
      await sleep(30_000)
      const after = new Map(allPorts.map((port) => [port, callCounts(port)]))
      const windows = Math.ceil((Date.now() - started) / 5000)

      for (const { port } of layout) {
        // The first INFO commandstats read of this test is also an INFO call.
        const info = after.get(port).info - before.get(port).info - 1
        expect(info, `INFO calls on ${port}`).toBeLessThanOrEqual(2 * (windows + 1) + 1)
        expect(info, `INFO calls on ${port}`).toBeGreaterThanOrEqual(2 * (windows - 2))
      }
      const shards = allPorts.reduce((sum, port) => sum + after.get(port).shards - before.get(port).shards, 0)
      expect(shards).toBeLessThanOrEqual(windows + 1)
      expect(shards).toBeGreaterThanOrEqual(windows - 2)
      for (const port of layout.flatMap((p) => p.replicas)) {
        expect(after.get(port).info - before.get(port).info - 1, `INFO calls on replica ${port}`).toBe(0)
      }
    }, 90_000)
  })

  describe("key scans are stored, and a read sends no command", () => {
    let collector

    afterAll(async () => { await collector?.stop() })

    it("scans each listed database once for each poll_ms, and a read sends no SCAN", async () => {
      const config = fastConfig(1000)
      config.epics = config.epics.map((e) => (e.name === "bigkeys" ? { ...e, poll_ms: 3_600_000 } : e))
      collector = await startMultiNodeCollector({
        name: "scans", seedPort: bed.clusterPorts[0], password: bed.collectorPassword, config,
        env: { VALKEY_ADMIN_COLLECTOR_SETTINGS: JSON.stringify({ databases: [0, 2] }) },
      })
      await waitFor(() => layout.every(({ port }) => {
        const rows = readRows(collector.dataDir, nodeIdOf(port), "bigkeys")
        return rows.some((r) => r.db === 0) && rows.some((r) => r.db === 2)
      }), 30_000, "a scan of database 0 and 2 on every primary")
      const scans = () => layout.map(({ port }) => cli(port, "INFO", "commandstats").split("\n")
        .find((l) => l.startsWith("cmdstat_scan:"))?.match(/calls=(\d+)/)?.[1])
      const before = scans()
      for (let i = 0; i < 3; i++) {
        const { body } = await collector.get("/cluster/big-keys?db=2")
        for (const r of body.nodeResults) expect(r.data).toMatchObject({ db: 2, keys: [], totalKeys: 0 })
      }
      expect(scans()).toEqual(before)
    }, 60_000)
  })

  describe("collection, routes and topology changes", () => {
    let collector

    beforeAll(async () => {
      collector = await startMultiNodeCollector({
        name: "e2e", seedPort: bed.clusterPorts[0], password: bed.collectorPassword, config: fastConfig(1000),
      })
    }, 40_000)

    afterAll(async () => {
      await collector?.stop()
    })

    it("lists every node, and collects each primary and no replica", async () => {
      const topology = await waitFor(async () => {
        const byPort = await topologyByPort(collector)
        return byPort.size === 6 ? byPort : null
      }, 10_000, "topology")
      for (const { port, id, replicas } of layout) {
        expect(topology.get(port)).toMatchObject({
          nodeId: nodeIdOf(port), valkeyNodeId: id, role: "primary", collected: true, health: "online",
        })
        for (const replica of replicas) expect(topology.get(replica)).toMatchObject({ role: "replica", collected: false })
      }

      await waitFor(() => layout.every(({ port }) =>
        readRows(collector.dataDir, nodeIdOf(port), "memory").length > 0
        && readRows(collector.dataDir, nodeIdOf(port), "cpu").length > 0), 15_000, "memory and cpu rows on every primary")
      for (const port of layout.flatMap((p) => p.replicas)) {
        expect(fs.existsSync(path.join(collector.dataDir, nodeIdOf(port)))).toBe(false)
      }
      // The rows of each node are its own: each primary has its own key count.
      const lastKeyCount = (port) => readRows(collector.dataDir, nodeIdOf(port), "memory").findLast((r) => r.metric === "keys_count_db0")?.value
      const keyCounts = layout.map(({ port }) => lastKeyCount(port))
      expect(keyCounts.reduce((a, b) => a + b, 0)).toBe(300)
    }, 30_000)

    it("serves node routes only for a collected node", async () => {
      const [{ port }] = layout
      const memory = await collector.get(`/nodes/${nodeIdOf(port)}/memory`)
      expect(memory.status).toBe(200)
      const info = await collector.get(`/nodes/${nodeIdOf(port)}/info`)
      expect(info.status).toBe(200)
      expect(info.body.info.tcp_port).toBe(String(port))
      for (const nodeId of ["__proto__", "constructor", nodeIdOf(layout[0].replicas[0]), "127-0-0-1-1"]) {
        const res = await collector.get(`/nodes/${nodeId}/memory`)
        expect(res.status, nodeId).toBe(404)
      }
      expect((await collector.get("/memory")).status).toBe(404)
    })

    it("returns big keys from every primary, each from its own node, from stored scans", async () => {
      await waitFor(() => layout.every(({ port }) =>
        readRows(collector.dataDir, nodeIdOf(port), "bigkeys").some((r) => r.db === 0 && r.keys?.length > 0)), 15_000, "big keys rows")
      const { status, body } = await collector.get("/cluster/big-keys?db=0")
      expect(status).toBe(200)
      expect(body.nodeResults.map((r) => r.nodeId).sort()).toEqual(layout.map((p) => nodeIdOf(p.port)).sort())
      const keySets = body.nodeResults.map((r) => {
        expect(r.success, r.message).toBe(true)
        expect(r.data.keys.length).toBeGreaterThan(0)
        return new Set(r.data.keys.map((k) => k.key))
      })
      const all = keySets.flatMap((set) => [...set])
      expect(new Set(all).size).toBe(all.length)
      expect(all.length).toBe(300)
      for (const r of body.nodeResults) expect(r.data).toMatchObject({ db: 0, maxTopN: 500, intervalMs: 1000, scanned: r.data.totalKeys })
    })

    it("refuses a database that the collector does not scan", async () => {
      const { status, body } = await collector.get("/cluster/big-keys?db=1")
      expect(status).toBe(200)
      for (const r of body.nodeResults) expect(r).toMatchObject({ success: false, message: "database 1 is not collected" })
    })

    it("returns hot keys from the hot slots of every primary", async () => {
      const saved = layout.map(({ port }) => ({
        port,
        policy: cli(port, "CONFIG", "GET", "maxmemory-policy").split("\n")[1],
        stats: cli(port, "CONFIG", "GET", "cluster-slot-stats-enabled").split("\n")[1],
      }))
      try {
        for (const { port } of layout) {
          cli(port, "CONFIG", "SET", "maxmemory-policy", "allkeys-lfu")
          cli(port, "CONFIG", "SET", "cluster-slot-stats-enabled", "yes")
        }
        for (let round = 0; round < 3; round++) {
          for (let i = 0; i < 300; i++) execFileSync("valkey-cli", ["-c", "-p", String(bed.clusterPorts[0]), "--user", "alice", "--pass", bed.userPassword, "--no-auth-warning", "GET", `key:${i}`])
        }
        const read = () => collector.get("/cluster/hot-keys?source=hotSlots&db=0")
        const { status, body } = await waitFor(async () => {
          const reply = await read()
          return reply.body.nodeResults?.every((r) => r.data?.hotKeys?.length > 0) ? reply : null
        }, 15_000, "stored hot slot scans")
        expect(status).toBe(200)
        expect(body.nodeResults).toHaveLength(3)
        const keySets = body.nodeResults.map((r) => {
          expect(r.success, r.message).toBe(true)
          expect(r.data).toMatchObject({ source: "hotSlots", db: 0, maxTopN: 50 })
          return r.data.hotKeys.map(([key]) => key)
        })
        const all = keySets.flat()
        expect(new Set(all).size).toBe(all.length)
        // With slot stats off, each node answers the reason, not an error.
        for (const { port } of layout) cli(port, "CONFIG", "SET", "cluster-slot-stats-enabled", "no")
        const off = await waitFor(async () => {
          const reply = await read()
          return reply.body.nodeResults?.every((r) => r.data?.unavailable) ? reply : null
        }, 15_000, "unavailable after slot stats off")
        for (const r of off.body.nodeResults) expect(r.data.unavailable).toBe("cluster-slot-stats-enabled is not yes on this node")
      } finally {
        for (const { port, policy, stats } of saved) {
          cli(port, "CONFIG", "SET", "maxmemory-policy", policy)
          cli(port, "CONFIG", "SET", "cluster-slot-stats-enabled", stats)
        }
      }
    }, 120_000)

    it("keeps collecting from the other primaries while one is paused", async () => {
      const [a, b, c] = layout
      const pausedAt = Date.now()
      cli(b.port, "CLIENT", "PAUSE", "4000", "ALL")
      await sleep(4500)
      const during = (port) => readRows(collector.dataDir, nodeIdOf(port), "memory")
        .filter((r) => r.ts >= pausedAt + 500 && r.ts <= pausedAt + 3500)
      expect(during(a.port).length).toBeGreaterThan(0)
      expect(during(c.port).length).toBeGreaterThan(0)
      expect(during(b.port)).toHaveLength(0)
      const resumed = () => readRows(collector.dataDir, nodeIdOf(b.port), "memory").some((r) => r.ts > pausedAt + 4000)
      await waitFor(resumed, 10_000, "rows after the pause")
    }, 30_000)

    it("follows a failover: the new primary is collected, the old one is not", async () => {
      const [a] = layout
      const replica = a.replicas[0]
      const failedAt = Date.now()
      cli(replica, "CLUSTER", "FAILOVER")
      try {
        await waitRoles(replica, a.port)
        await waitFor(async () => {
          const topology = await topologyByPort(collector)
          return topology.get(replica)?.collected === true && topology.get(a.port)?.collected === false
        }, 60_000, "topology after the failover")
        const newPrimaryRows = () => readRows(collector.dataDir, nodeIdOf(replica), "memory").some((r) => r.ts > failedAt)
        await waitFor(newPrimaryRows, 60_000, "rows from the new primary")
      } finally {
        cli(a.port, "CLUSTER", "FAILOVER")
        await waitRoles(a.port, replica)
      }
      await waitFor(async () => (await topologyByPort(collector)).get(a.port)?.collected === true, 60_000, "old primary collected again")
    }, 180_000)

    it("follows scale-in and scale-out with no restart", async () => {
      const [a, b] = layout
      const ranges = b.slots
      const savedMigration = cli(b.port, "CONFIG", "GET", "cluster-allow-replica-migration").split("\n")[1]
      cli(b.port, "CONFIG", "SET", "cluster-allow-replica-migration", "no")
      let movedBack = false
      try {
        await migrate(b.port, ranges, a.id)
        await waitFor(async () => {
          const node = (await topologyByPort(collector)).get(b.port)
          return node?.role === "primary" && node.collected === false
        }, 60_000, "empty primary not collected")

        await migrate(a.port, ranges, b.id)
        movedBack = true
        const backAt = Date.now()
        await waitFor(async () => (await topologyByPort(collector)).get(b.port)?.collected === true, 60_000, "primary collected again")
        await waitFor(() => readRows(collector.dataDir, nodeIdOf(b.port), "memory").some((r) => r.ts > backAt), 30_000, "rows after scale-out")
      } finally {
        // Give the slots back, so a failed run leaves the test bed as it was.
        if (!movedBack && readLayout().find((p) => p.id === b.id)?.slots.length === 0) await migrate(a.port, ranges, b.id)
        cli(b.port, "CONFIG", "SET", "cluster-allow-replica-migration", savedMigration)
      }
      expect(readLayout().map((p) => p.slots.join(","))).toEqual(layout.map((p) => p.slots.join(",")))
    }, 180_000)
  })
})

describe.skipIf(!bed)("one collector for a standalone node", () => {
  let collector

  beforeAll(async () => {
    collector = await startMultiNodeCollector({
      name: "solo", seedPort: bed.standalonePort, password: bed.collectorPassword, config: fastConfig(1000),
    })
  }, 40_000)

  afterAll(async () => { await collector?.stop() })

  it("collects the seed only, and reports its run_id", async () => {
    const runId = /run_id:([0-9a-f]{40})/.exec(cli(bed.standalonePort, "INFO", "server"))[1]
    const { status, body } = await collector.get("/topology")
    expect(status).toBe(200)
    expect(body).toMatchObject({ name: "solo", mode: "standalone" })
    // The topology interval: the shortest poll_ms of the epics (fastConfig gives 1000 ms).
    expect(body.intervalMs).toBe(1000)
    expect(body.nodes).toEqual([expect.objectContaining({
      nodeId: nodeIdOf(bed.standalonePort), runId, role: "primary", collected: true,
    })])
    await waitFor(() => readRows(collector.dataDir, nodeIdOf(bed.standalonePort), "memory").length > 0, 15_000, "standalone rows")
    const info = await collector.get(`/nodes/${nodeIdOf(bed.standalonePort)}/info`)
    expect(info.body.info.tcp_port).toBe(String(bed.standalonePort))
    expect(collector.register.nodeId).toBe("collector:solo")
  }, 30_000)

  it("answers 401 to an unsigned request on every route, /health included", async () => {
    for (const route of ["/health", "/topology", "/settings", `/nodes/${nodeIdOf(bed.standalonePort)}/memory`, "/cluster/big-keys"]) {
      expect((await fetch(new URL(route, collector.base))).status, route).toBe(401)
    }
    expect((await collector.get("/health")).status).toBe(200)
  })

  it("shows the effective settings with no path", async () => {
    const { status, body } = await collector.get("/settings")
    expect(status).toBe(200)
    expect(body.epics.memory).toMatchObject({ poll_ms: 1000 })
    expect(body.databases).toEqual([0])
    expect(JSON.stringify(body)).not.toContain(collector.dataDir)
  })

  it("stores big keys, and records hot slots as unavailable on a standalone node", async () => {
    const node = nodeIdOf(bed.standalonePort)
    await waitFor(() => readRows(collector.dataDir, node, "bigkeys").length > 0, 15_000, "standalone big keys")
    const big = await collector.get(`/nodes/${node}/big-keys?db=0`)
    expect(big.status).toBe(200)
    expect(big.body).toMatchObject({ db: 0, nodeId: node })
    expect(big.body.scannedAt).toBeGreaterThan(0)
    const hot = await waitFor(async () => {
      const reply = await collector.get(`/nodes/${node}/hot-keys?source=hotSlots&db=0`)
      return reply.body.unavailable ? reply : null
    }, 15_000, "hot slots unavailable")
    expect(hot.body.unavailable).toBe("the node is not in cluster mode")
  })
})

describe.skipIf(!bed)("a collector whose server is gone", () => {
  it("exits when its IPC channel to the server closes, and closes its Valkey connection", async () => {
    const collector = await startMultiNodeCollector({ name: "orphan", seedPort: bed.standalonePort, password: bed.collectorPassword, ipc: true })
    const clientNames = () => execFileSync("valkey-cli", ["-p", String(bed.standalonePort), "--user", "alice", "--pass", bed.userPassword,
      "--no-auth-warning", "CLIENT", "LIST"], { encoding: "utf8" })
    try {
      expect(clientNames()).toContain("valkey_admin_collector_orphan")
      // A server that dies closes the channel. `disconnect` closes it the same way.
      collector.child.disconnect()
      const code = await Promise.race([collector.exited, sleep(10_000).then(() => "still running")])
      expect(code).toBe(0)
      await waitFor(() => !clientNames().includes("valkey_admin_collector_orphan"), 5_000, "the Valkey connection to close")
    } finally {
      await collector.stop()
    }
  }, 30_000)
})
