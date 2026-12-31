import fs from "node:fs"
import readline from "node:readline"
import path from "node:path"
import { MILLISECONDS_IN_A_DAY } from "valkey-common"
import { getConfig } from "../config.js"
import { EPIC_KINDS } from "../utils/constants.js"
import { dayStr, fileCreatedAt, parseSeq } from "../utils/helpers.js"

// Read per call rather than at import time so a config reload is picked up.
const dataDir = () => getConfig().server.data_dir

// A node directory exists only after the first write for the node, so a
// missing directory means no rows yet.
const readdirOrEmpty = (dir) => fs.promises.readdir(dir).catch((err) => {
  if (err?.code === "ENOENT") return []
  throw err
})

const filePathsFor = async (dir, prefix, dates) => {
  const dayStrs = new Set(dates.map(dayStr))
  const allFiles = (await readdirOrEmpty(dir))
    .filter((file) => file.startsWith(`${prefix}_`) && file.endsWith(".ndjson"))

  const withStatsSeq = await Promise.all(
    allFiles.map(async (file) => {
      const filePath = path.join(dir, file)
      const stat = await fs.promises.stat(filePath)
      return { file, filePath, birthtime: fileCreatedAt(stat), seq: parseSeq(file) }
    }),
  )

  return withStatsSeq
    .filter(({ birthtime }) => dayStrs.has(dayStr(birthtime)))
    .sort((a, b) => a.birthtime - b.birthtime || a.seq - b.seq)
    .map(({ filePath }) => filePath)
}

// Return an array of Date objects for each day in the range [from, to], inclusive of both endpoints
const daysInRange = (from, to) => {
  const dates = []
  for (let ts = from; ts < to; ts += MILLISECONDS_IN_A_DAY) dates.push(new Date(ts))
  dates.push(new Date(to))
  return dates
}

// streamNdjson is a transducer-inspired streaming fold, which means you can apply filter, map, reduce to the stream
// without creating intermediate arrays, so it's faster and more memory-efficient than chaining these functions.
// I.e. if you need to apply transformations to the stream you're reading — supply corresponding functions as arguments
// instead of chaining calls like (await streamNdjson).filter.map.reduce
// If you don't supply filter, map, reduce — the default behavior is to return an array of objects (see default args).
//
// `dir` is the directory to read. The default is the data dir of the config. A
// collector of many nodes passes the directory of one node.
//
// If you pass { reducer, seed }, it will fold matching objects into an accumulator.
// The `finalize` function runs after reduction to flush the last timestamp bucket.
// Without it, the final delta cannot be computed as it requires comparing the last bucket against the one before last.
export async function streamNdjson(
  prefix,
  {
    dir,
    filterFn = () => true,
    finalize = (acc) => acc,
    limit = Infinity,
    mapFn,
    reducer = (acc, curr) => { acc.push(curr); return acc },
    seed = [],
    since,
    until,
  } = {},
) {
  const to = until ?? Date.now()
  const from = since ?? to - MILLISECONDS_IN_A_DAY

  const files = await filePathsFor(dir ?? dataDir(), prefix, daysInRange(from, to))

  let acc = seed
  let count = 0

  for (const file of files) {
    let fileStream
    let rl

    try {
      fileStream = fs.createReadStream(file, { encoding: "utf8" })
      rl = readline.createInterface({ input: fileStream, crlfDelay: Infinity })

      for await (const line of rl) {
        if (count >= limit) {
          break
        }

        if (!line.trim()) continue

        try {
          const obj = JSON.parse(line)
          if (!filterFn(obj)) continue

          acc = reducer(acc, mapFn ? mapFn(obj) : obj)
          count++
        } catch {
          // ignore bad lines
        }
      }
    } finally {
      if (rl) rl.close()
      if (fileStream) fileStream.destroy()
    }
  }

  return finalize(acc)
}

// One streamer per epic kind, keyed by the epic name that also prefixes its
// NDJSON files, so readers and writers cannot drift apart.
const streamerFor = (filePrefix) => (options = {}) => streamNdjson(filePrefix, options)

export const {
  memory,
  cpu,
  slowlog_len,
  commandlog_slow,
  commandlog_large_reply,
  commandlog_large_request,
  monitor,
  bigkeys,
  hotslots,
} = Object.fromEntries(EPIC_KINDS.map((kind) => [kind, streamerFor(kind)]))
