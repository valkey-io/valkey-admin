import net from "node:net"
import { GlideClient } from "@valkey/valkey-glide"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { scanBigKeys } from "../analyzers/scan-big-keys.js"
import { calculateHotKeysFromHotSlots } from "../analyzers/calculate-hot-keys.js"
import { makeNodeFetcher } from "../effects/fetchers.js"
import { readTestBed } from "./test-bed.js"

const bed = readTestBed()
const BAD_KEY = Buffer.from([0xff, 0xfe])

/** Send one command as raw RESP as `alice`, so the bytes reach Valkey as they are. */
const sendRaw = (port, password, parts) => new Promise((resolve, reject) => {
  const frame = (items) => Buffer.concat([
    Buffer.from(`*${items.length}\r\n`),
    ...items.flatMap((item) => {
      const bytes = Buffer.isBuffer(item) ? item : Buffer.from(item)
      return [Buffer.from(`$${bytes.length}\r\n`), bytes, Buffer.from("\r\n")]
    }),
  ])
  const socket = net.connect(port, "127.0.0.1", () => {
    socket.write(Buffer.concat([frame(["AUTH", "alice", password]), frame(parts)]))
    setTimeout(() => socket.destroy(), 200)
  })
  socket.on("data", () => {})
  socket.on("close", resolve)
  socket.on("error", reject)
})

describe.skipIf(!bed)("command logs and scans with a key that is not UTF-8", () => {
  let client
  let admin
  let previousThreshold

  beforeAll(async () => {
    const addresses = [{ host: "127.0.0.1", port: bed.standalonePort }]
    admin = await GlideClient.createClient({ addresses, credentials: { username: "alice", password: bed.userPassword } })
    previousThreshold = (await admin.customCommand(["CONFIG", "GET", "commandlog-execution-slower-than"]))
    // Log every command, so the SET of the bad key is in the slow log.
    await admin.customCommand(["CONFIG", "SET", "commandlog-execution-slower-than", "0"])
    await sendRaw(bed.standalonePort, bed.userPassword, ["SET", BAD_KEY, "x".repeat(2000)])
    await sendRaw(bed.standalonePort, bed.userPassword, ["GET", BAD_KEY])
    client = await GlideClient.createClient({
      addresses, credentials: { username: "va_collector", password: bed.collectorPassword },
    })
  }, 20_000)

  afterAll(async () => {
    const value = Array.isArray(previousThreshold) ? previousThreshold[1] : previousThreshold?.["commandlog-execution-slower-than"]
    if (value !== undefined) await admin?.customCommand(["CONFIG", "SET", "commandlog-execution-slower-than", String(value)])
    client?.close()
    admin?.close()
  })

  it("reads the slow log, and shows the key with \\x escapes", async () => {
    const target = { nodeId: "solo", host: "127.0.0.1", port: bed.standalonePort }
    const [{ row }] = await makeNodeFetcher(client, { targets: () => [target], isCluster: false }).commandlog_slow(100)
    expect(row.values.length).toBeGreaterThan(0)
    const entry = row.values.find((value) => value.argv[0] === "SET" && value.argv[1] === "\\xff\\xfe")
    expect(entry, JSON.stringify(row.values.map((value) => value.argv))).toBeDefined()
    expect(typeof entry.addr).toBe("string")
    expect(typeof entry.client).toBe("string")
    expect(entry.argv.every((arg) => typeof arg === "string")).toBe(true)
  })

  it("scans big keys, and returns the key with \\x escapes and its size, type and TTL", async () => {
    const result = await scanBigKeys(client, { scanLimit: 100000, topN: 1000 })
    const entry = result.keys.find((key) => key.key === "\\xff\\xfe")
    expect(entry, JSON.stringify(result.keys.map((key) => key.key))).toBeDefined()
    expect(entry.sizeBytes).toBeGreaterThan(2000)
    expect(entry.type).toBe("string")
    expect(entry.ttl).toBe(-1)
    expect(result.keys.every((key) => typeof key.key === "string" && typeof key.type === "string")).toBe(true)
  })

  it("finds hot keys from slots with no decoding error", async () => {
    // A standalone node has no slot stats, so this checks only that the call
    // does not throw on the bad key.
    await expect(calculateHotKeysFromHotSlots(client, { count: 10 }).catch((err) => {
      if (/utf-8/i.test(err.message)) throw err
      return []
    })).resolves.toBeDefined()
  })
})
