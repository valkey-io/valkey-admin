import * as R from "ramda"
import { Heap } from "heap-js"
import { Batch, ClusterBatch, Decoder } from "@valkey/valkey-glide"
import { VALKEY_CLIENT } from "../../../../common/src/constants.js"
import { decodeMonitorArg } from "../effects/monitor-args.js"
import { toValkeyKey } from "../utils/valkey-bytes.js"
import { getHotSlots } from "./get-hot-slots.js"

const ACCESS_COMMANDS = [
  // READ COMMANDS
  // String commands
  "get", "mget", "getrange", "getex", "substr",

  // Hash commands
  "hget", "hgetall", "hmget", "hkeys", "hvals", "hscan",

  // List commands
  "lrange", "lindex", "llen", "lpos",

  // Set commands
  "smembers", "sismember", "scard", "sscan", "srandmember",

  // ZSet (Sorted Set) commands
  "zrange", "zrangebyscore", "zrevrange", "zcard", "zscore",
  "zscan", "zrank", "zrevrank",

  // Stream commands
  "xrange", "xrevrange", "xread", "xlen",

  // JSON commands
  "json.get", "json.mget",

  // WRITE COMMANDS
  // String commands
  "set", "setex", "psetex", "setnx", "mset",
  "incr", "incrby", "decr", "decrby", "append",

  // Hash commands
  "hset", "hmset", "hdel", "hincrby",

  // List commands
  "lpush", "rpush", "lpop", "rpop", "ltrim", "lset",

  // Set commands
  "sadd", "srem", "spop",

  // ZSet (Sorted Set) commands
  "zadd", "zrem", "zincrby",

  // Stream commands
  "xadd", "xdel", "xtrim", "xack",

  // JSON commands
  "json.set", "json.del", "json.numincrby",
]

const MULTI_KEY_COMMANDS = new Set(["mget", "json.mget"])
const INTERLEAVED_KEY_COMMANDS = new Set(["mset"])

/**
 * The command name and the decoded key arguments of one MONITOR row. A row
 * from this version has `args`, the iovalkey argument array. A row from an
 * older version has `command`, the arguments joined with spaces.
 */
const rowArgs = (row) => {
  if (Array.isArray(row.args)) {
    const [cmd = "", ...rest] = row.args
    return [String(cmd), rest.map((arg) => decodeMonitorArg(String(arg)))]
  }
  const [cmd = "", ...rest] = String(row.command ?? "").split(" ").filter(Boolean)
  return [cmd, rest.map((arg) => Buffer.from(arg, "utf8"))]
}

const keysOf = (normalizedCmd, args) => {
  if (MULTI_KEY_COMMANDS.has(normalizedCmd)) return args
  if (INTERLEAVED_KEY_COMMANDS.has(normalizedCmd)) return R.splitEvery(2, args).map(([key]) => key)
  return args.length > 0 ? [args[0]] : []
}

/**
 * Count key accesses in MONITOR rows. Counts are keyed by the hex of the key
 * bytes in a `Map`, so no key name becomes an object key. Each result is
 * `[key, count]`, where `key` is a string for valid UTF-8, else a `Buffer`.
 *
 * With `db`, only the rows of that database count. A row from a version
 * that stored no database counts as database 0, the only database that
 * those versions showed.
 */
export const calculateHotKeysFromMonitor = ({ limit, cutoff, db }) => (rows) => {
  const counts = new Map()
  for (const row of rows) {
    if (db !== undefined && (row.db ?? 0) !== db) continue
    const [cmd, args] = rowArgs(row)
    const normalizedCmd = cmd.trim().toLowerCase()
    if (!ACCESS_COMMANDS.includes(normalizedCmd)) continue
    for (const key of keysOf(normalizedCmd, args)) {
      if (key.length === 0) continue
      const id = key.toString("hex")
      const entry = counts.get(id)
      if (entry) entry.count += 1
      else counts.set(id, { key, count: 1 })
    }
  }
  return R.pipe(
    R.map(({ key, count }) => [toValkeyKey(key), count]),
    R.sort(R.descend(R.last)),
    R.reject(([, count]) => count <= cutoff),
    R.take(limit),
  )([...counts.values()])
}

// Must have maxmemory-policy set to lfu*. With `route`, every command goes to
// that node of a cluster client, and the batches are `ClusterBatch`.
export const calculateHotKeysFromHotSlots = async (client, { count = 50, route } = {}) => {
  const routed = route ? { route } : {}
  const hotSlots = await getHotSlots(client, 50, route)
  const slotPromises = hotSlots.map(async (slot) => {
    const slotId = slot["slotId"]
    const keys = []
    let cursor = slotId
    let cursorToSlot = slotId

    do {
      // Bytes, so a key that is not valid UTF-8 does not fail the scan.
      const [nextCursor, scannedKeys] = await client.customCommand(
        ["SCAN", cursor.toString(), "COUNT", "1"],
        { decoder: Decoder.Bytes, ...routed },
      )
      cursor = Number(nextCursor.toString())
      keys.push(...scannedKeys)
      cursorToSlot = Number(cursor) & 0x3FFF

    } while (cursorToSlot === slotId && cursor !== 0)

    return { slotId, keys }
  })

  const slotEntries = await Promise.all(slotPromises)
  const allKeys = slotEntries.flatMap(({ slotId, keys }) => keys.map((key) => ({ key, slotId })))

  // Pipeline OBJECT FREQ in chunks to avoid overwhelming the server
  const { PIPELINE_CHUNK_SIZE } = VALKEY_CLIENT
  const freqResults = []
  for (let i = 0; i < allKeys.length; i += PIPELINE_CHUNK_SIZE) {
    const chunk = allKeys.slice(i, i + PIPELINE_CHUNK_SIZE)
    const batch = route ? new ClusterBatch(false) : new Batch(false)
    for (const { key } of chunk) {
      batch.customCommand(["OBJECT", "FREQ", key])
    }
    const chunkResults = await client.exec(batch, undefined, route ? routed : undefined)
    freqResults.push(...chunkResults)
  }

  const heap = new Heap((a, b) => a.freq - b.freq)
  for (let i = 0; i < allKeys.length; i++) {
    const freq = parseInt(freqResults[i])
    if (isNaN(freq) || freq <= 1) continue

    const { key, slotId } = allKeys[i]
    if (heap.size() < count) {
      heap.push({ key, freq, slotId })
    } else if (freq > heap.peek().freq) {
      heap.pop()
      heap.push({ key, freq, slotId })
    }
  }

  // A key stays bytes, so the TTL and MEMORY USAGE lookups that follow use the
  // exact key. The HTTP route turns it into display text.
  return heap.toArray().map(({ key, freq, slotId }) => [toValkeyKey(key), freq, slotId])
}
