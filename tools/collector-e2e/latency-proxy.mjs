#!/usr/bin/env node
// TCP proxy that adds a fixed delay in each direction, for the collector
// end-to-end tests.
//
//   node latency-proxy.mjs --listen PORT --target PORT --delay MS [--stats FILE]
//
// A round trip through the proxy takes at least 2 * MS.
//
// The proxy counts request bursts on each client connection. A burst is the
// bytes that the client sends with no reply byte from the server in between.
// Commands that a client pipelines in one round are one burst. A command that
// the client sends after a reply is a new burst. The stats file has, for each
// connection, the bursts with the command names in each burst (never the
// arguments), and the bytes in each direction.
import fs from "node:fs"
import net from "node:net"

const args = Object.fromEntries(
  process.argv.slice(2).reduce((pairs, value, index, all) =>
    index % 2 === 0 ? [...pairs, [value.replace(/^--/, ""), all[index + 1]]] : pairs, []),
)
const listenPort = Number(args.listen)
const targetPort = Number(args.target)
const delayMs = Number(args.delay ?? 0)
const statsFile = args.stats
if (!listenPort || !targetPort) {
  console.error("Usage: latency-proxy.mjs --listen PORT --target PORT --delay MS [--stats FILE]")
  process.exit(2)
}

const connections = new Map()
let nextId = 1
let writeTimer = null

const writeStats = () => {
  if (!statsFile || writeTimer) return
  writeTimer = setTimeout(() => {
    writeTimer = null
    const tmp = `${statsFile}.tmp`
    fs.writeFileSync(tmp, JSON.stringify({ connections: [...connections.values()] }))
    fs.renameSync(tmp, statsFile)
  }, 10)
}

/** The upper-case names of the RESP commands in a chunk, with no argument. */
const commandNames = (chunk) => {
  const names = []
  const text = chunk.toString("latin1")
  const pattern = /\*(\d+)\r\n\$(\d+)\r\n/g
  let match
  while ((match = pattern.exec(text)) !== null) {
    const start = match.index + match[0].length
    const name = text.slice(start, start + Number(match[2])).toUpperCase()
    if (/^[A-Z|]+$/.test(name)) names.push(name)
    pattern.lastIndex = start + Number(match[2])
  }
  return names
}

const later = (fn) => (delayMs > 0 ? setTimeout(fn, delayMs) : setImmediate(fn))

const server = net.createServer((client) => {
  const stats = { id: nextId++, openedAt: Date.now(), bursts: [], bytesIn: 0, bytesOut: 0, closed: false }
  connections.set(stats.id, stats)
  let sawReply = true
  const upstream = net.connect(targetPort, "127.0.0.1")

  client.on("data", (chunk) => {
    stats.bytesIn += chunk.length
    if (sawReply) {
      stats.bursts.push({ at: Date.now(), commands: [] })
      sawReply = false
    }
    stats.bursts.at(-1).commands.push(...commandNames(chunk))
    writeStats()
    later(() => upstream.write(chunk))
  })
  upstream.on("data", (chunk) => {
    stats.bytesOut += chunk.length
    sawReply = true
    writeStats()
    later(() => client.write(chunk))
  })

  const close = () => {
    stats.closed = true
    writeStats()
    client.destroy()
    upstream.destroy()
  }
  client.on("close", close)
  upstream.on("close", () => later(close))
  client.on("error", close)
  upstream.on("error", close)
})

server.listen(listenPort, "127.0.0.1", () => {
  console.log(`latency proxy 127.0.0.1:${listenPort} -> 127.0.0.1:${targetPort}, ${delayMs} ms each way`)
  writeStats()
})
