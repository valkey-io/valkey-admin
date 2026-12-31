import { execFileSync } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { readRows, sleep, startMultiNodeCollector, waitFor } from "./collector-process.js"
import { readTestBed } from "./test-bed.js"

const bed = readTestBed()

const cli = (port, ...args) => execFileSync("valkey-cli", [
  "-p", String(port), "--user", "alice", "--pass", bed.userPassword, "--no-auth-warning", ...args,
], { encoding: "utf8" }).trim()

const primaryPorts = () => cli(bed.clusterPorts[0], "CLUSTER", "NODES").split("\n")
  .filter((line) => line.includes("master") && line.split(" ").length > 8)
  .map((line) => Number(line.split(" ")[1].split(":")[1].split("@")[0]))
  .sort((a, b) => a - b)

/**
 * The port of the primary that serves the slot of `key`. A test bed that
 * was failed over has its primaries in another order of ports, so a test
 * cannot assume that the lowest port serves a slot.
 */
const primaryPortOf = (key) => {
  const slot = Number(cli(bed.clusterPorts[0], "CLUSTER", "KEYSLOT", key))
  const line = cli(bed.clusterPorts[0], "CLUSTER", "NODES").split("\n")
    .filter((l) => l.includes("master"))
    .find((l) => l.split(" ").slice(8).some((range) => {
      const [lo, hi = lo] = range.split("-").map(Number)
      return slot >= lo && slot <= hi
    }))
  return Number(line.split(" ")[1].split(":")[1].split("@")[0])
}

const monitorConfig = {
  server: { port: 0, data_dir: "/unused" },
  collector: { batch_ms: 200, batch_max: 500 },
  epics: [
    { name: "memory", poll_ms: 5000, data_retention_mb: 5, data_retention_days: 5 },
    {
      name: "monitor", monitoringDuration: 1500, monitoringInterval: 2000, maxCommandsPerRun: 100000,
      cutoffFrequency: 1, data_retention_mb: 12, data_retention_days: 5,
    },
  ],
}

describe.skipIf(!bed)("one shared MONITOR run for a whole cluster", () => {
  let collector
  let ports

  beforeAll(async () => {
    ports = primaryPorts()
    expect(ports).toHaveLength(3)
    collector = await startMultiNodeCollector({
      name: "mon", seedPort: bed.clusterPorts[0], password: bed.collectorPassword, config: monitorConfig,
    })
    await waitFor(async () => (await collector.get("/topology")).body.nodes.filter((n) => n.collected).length === 3, 10_000, "topology")
  }, 40_000)

  afterAll(async () => { await collector?.stop() })

  it("is stopped at first", async () => {
    const { status, body } = await collector.get("/monitor")
    expect(status).toBe(200)
    expect(body).toMatchObject({ running: false, startedBy: null, stoppedBy: null })
  })

  it("refuses a start with no valid user name", async () => {
    for (const body of [{}, { user: "" }, { user: "a b" }, { user: 5 }]) {
      expect((await collector.post("/monitor/start", body)).status, JSON.stringify(body)).toBe(400)
    }
    expect((await collector.get("/monitor")).body.running).toBe(false)
  })

  it("runs on every primary, and a second start keeps the first user", async () => {
    const started = await collector.post("/monitor/start", { user: "alice" })
    expect(started.status).toBe(200)
    expect(started.body).toMatchObject({ running: true, startedBy: "alice" })

    const second = await collector.post("/monitor/start", { user: "bob" })
    expect(second.body).toMatchObject({ running: true, startedBy: "alice", startedAt: started.body.startedAt })

    // One MONITOR connection on each primary, as the collector account.
    await waitFor(() => ports.every((port) => cli(port, "CLIENT", "LIST", "TYPE", "normal").split("\n")
      .some((line) => line.includes("user=va_collector") && line.includes("flags=O"))), 10_000, "MONITOR connections")

    // Commands on keys of every primary, in database 0, and on one key in database 1.
    for (let round = 0; round < 6; round++) {
      for (let i = 0; i < 60; i++) {
        execFileSync("valkey-cli", ["-c", "-p", String(bed.clusterPorts[0]), "--user", "alice", "--pass", bed.userPassword,
          "--no-auth-warning", "GET", `mon:${i}`])
      }
      // One key in database 1. The test reads it on the primary that serves its slot.
      execFileSync("valkey-cli", ["-c", "-p", String(bed.clusterPorts[0]), "-n", "1", "--user", "alice", "--pass", bed.userPassword,
        "--no-auth-warning", "GET", "mon:db-1"])
      await sleep(300)
    }
    await waitFor(() => ports.every((port) => readRows(collector.dataDir, `127-0-0-1-${port}`, "monitor")
      .some((row) => row.args?.[0] === "GET" && String(row.args[1]).startsWith("mon:"))), 15_000, "MONITOR rows on every primary")

    // Wait for a run to end, then read the hot keys of the primary of
    // `mon:db-1`: only keys that this primary serves, each counted on its own node.
    const port = primaryPortOf("mon:db-1")
    expect(ports).toContain(port)
    const hot = await waitFor(async () => {
      const res = await collector.get(`/nodes/127-0-0-1-${port}/hot-keys?count=500`)
      return res.body.hotKeys?.length > 0 ? res : null
    }, 10_000, "hot keys")
    expect(hot.body).toMatchObject({ monitorRunning: true, startedBy: "alice" })
    const keys = hot.body.hotKeys.map(([key]) => key).filter((key) => key.startsWith("mon:"))
    expect(keys.length).toBeGreaterThan(0)
    // Each row keeps its database, and each database counts apart.
    expect(keys).not.toContain("mon:db-1")
    const rows = readRows(collector.dataDir, `127-0-0-1-${port}`, "monitor")
    expect(rows.find((row) => row.args?.[1] === "mon:db-1")?.db).toBe(1)
    expect(rows.find((row) => String(row.args?.[1]).startsWith("mon:") && row.args[1] !== "mon:db-1")?.db).toBe(0)
    const db1 = await collector.get(`/nodes/127-0-0-1-${port}/hot-keys?count=500&db=1`)
    expect(db1.body.hotKeys.map(([key]) => key)).toEqual(["mon:db-1"])
    for (const key of keys) expect(primaryPortOf(key), key).toBe(port)
  }, 60_000)

  it("stops for every user, records who stopped it, and closes the MONITOR connections", async () => {
    const stopped = await collector.post("/monitor/stop", { user: "bob" })
    expect(stopped.status).toBe(200)
    expect(stopped.body).toMatchObject({ running: false, startedBy: "alice", stoppedBy: "bob", willCompleteAt: null })
    expect(stopped.body.stoppedAt).toBeGreaterThanOrEqual(stopped.body.startedAt)

    await waitFor(() => ports.every((port) => !cli(port, "CLIENT", "LIST", "TYPE", "normal").split("\n")
      .some((line) => line.includes("user=va_collector") && line.includes("flags=O"))), 5_000, "no MONITOR connection")
    await sleep(2500)
    for (const port of ports) {
      expect(cli(port, "CLIENT", "LIST", "TYPE", "normal")).not.toMatch(/user=va_collector.*flags=O|flags=O.*user=va_collector/)
    }
  }, 20_000)

  it("keeps the other primaries running while one is paused", async () => {
    await collector.post("/monitor/start", { user: "carol" })
    const [a, b, c] = ports
    cli(b, "CLIENT", "PAUSE", "3000", "ALL")
    const since = Date.now()
    for (let round = 0; round < 8; round++) {
      for (let i = 0; i < 40; i++) {
        try {
          execFileSync("valkey-cli", ["-p", String(round % 2 ? a : c), "--user", "alice", "--pass", bed.userPassword,
            "--no-auth-warning", "PING"], { timeout: 1000 })
        } catch { /* a paused node does not answer */ }
      }
      await sleep(250)
    }
    const rowsSince = (port) => readRows(collector.dataDir, `127-0-0-1-${port}`, "monitor").filter((row) => row.ts * 1000 >= since)
    await waitFor(() => rowsSince(a).length > 0 && rowsSince(c).length > 0, 10_000, "rows on the running primaries")
    expect((await collector.post("/monitor/stop", { user: "carol" })).body.running).toBe(false)
  }, 30_000)
})
