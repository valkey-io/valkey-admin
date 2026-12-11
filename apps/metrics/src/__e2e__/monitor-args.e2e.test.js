import net from "node:net"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { calculateHotKeysFromMonitor } from "../analyzers/calculate-hot-keys.js"
import { collectLogs, connectMonitor } from "../effects/monitor-stream.js"
import { toDisplayKey } from "../effects/monitor-args.js"
import { readTestBed } from "./test-bed.js"

const bed = readTestBed()

/** Send commands as raw RESP, so the key bytes reach Valkey with no encoding step. */
const sendRaw = (port, commands) => new Promise((resolve, reject) => {
  const socket = net.connect(port, "127.0.0.1", () => {
    const frames = commands.map((parts) => Buffer.concat([
      Buffer.from(`*${parts.length}\r\n`),
      ...parts.flatMap((part) => {
        const bytes = Buffer.isBuffer(part) ? part : Buffer.from(part)
        return [Buffer.from(`$${bytes.length}\r\n`), bytes, Buffer.from("\r\n")]
      }),
    ]))
    socket.write(Buffer.concat([
      Buffer.from(`*3\r\n$4\r\nAUTH\r\n$5\r\nalice\r\n$${bed.userPassword.length}\r\n${bed.userPassword}\r\n`),
      ...frames,
    ]))
    // The commands are short, so 300 ms is enough for every reply.
    socket.on("data", () => {})
    setTimeout(() => socket.destroy(), 300)
  })
  socket.on("close", resolve)
  socket.on("error", reject)
})

describe.skipIf(!bed)("MONITOR arguments on a real Valkey node", () => {
  const saved = {}
  const env = {
    VALKEY_HOST: "127.0.0.1",
    VALKEY_PORT: String(bed?.standalonePort),
    VALKEY_USERNAME: "va_collector",
    VALKEY_PASSWORD: bed?.collectorPassword,
    VALKEY_AUTH_TYPE: "password",
    VALKEY_TLS: "false",
  }
  let rows

  beforeAll(async () => {
    for (const [name, value] of Object.entries(env)) {
      saved[name] = process.env[name]
      process.env[name] = value
    }
    const handle = await connectMonitor()
    const collected = collectLogs(handle, { monitoringDuration: 1500, maxCommandsPerRun: 1000 })
    await new Promise((r) => setTimeout(r, 200))
    const keys = [Buffer.from("hot key"), Buffer.from("a\nb"), Buffer.from([0xff, 0xfe]), Buffer.from("q\"\\")]
    await sendRaw(bed.standalonePort, keys.flatMap((key) => [["SET", key, "v"], ["GET", key]]))
    rows = await collected
  }, 20_000)

  afterAll(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })

  it("keeps each argument separate, also when it has a space", () => {
    const sets = rows.filter((row) => row.args?.[0] === "SET")
    expect(sets.map((row) => row.args.length)).toEqual([3, 3, 3, 3])
    expect(sets[0].args[1]).toBe("hot key")
  })

  it("counts each key under its exact bytes", () => {
    const hot = calculateHotKeysFromMonitor({ limit: 50, cutoff: 1 })(rows)
    const byHex = new Map(hot.map(([key, count]) => [Buffer.from(key).toString("hex"), count]))
    expect(byHex.get(Buffer.from("hot key").toString("hex"))).toBe(2)
    expect(byHex.get(Buffer.from("a\nb").toString("hex"))).toBe(2)
    expect(byHex.get("fffe")).toBe(2)
    expect(byHex.get(Buffer.from("q\"\\").toString("hex"))).toBe(2)
    expect(hot).toHaveLength(4)
  })

  it("shows a key that is not UTF-8 with \\x escapes", () => {
    const hot = calculateHotKeysFromMonitor({ limit: 50, cutoff: 1 })(rows)
    expect(hot.map(([key]) => toDisplayKey(key))).toEqual(expect.arrayContaining(["\\xff\\xfe", "a\nb", "hot key"]))
  })
})
