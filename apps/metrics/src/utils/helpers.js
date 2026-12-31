import * as R from "ramda"
import { COMMANDLOG_TYPE } from "../utils/constants.js"

export const dayStr = (d) => new Date(d).toISOString().slice(0, 10).replace(/-/g, "")

// Some filesystems, such as Docker's, record no creation time, so Node reports 0 (1970).
// Fall back to the last write time there, or every data file looks expired.
export const fileCreatedAt = (stat) => (stat.birthtime?.getTime() > 0 ? stat.birthtime : stat.mtime)

export const parseSeq = (fileName) => {
  const match = fileName.match(/_(\d+)\.ndjson$/)
  return match ? Number(match[1]) : 0
}

/**
 * @param {Function} [toText] - turns one reply value into text. The fetchers
 *   read `COMMANDLOG GET` as bytes and pass `toDisplayText`, so an argument
 *   that is not UTF-8 shows with `\x` escapes.
 */
export const parseCommandLogs = (entries, commandLogType, toText = String) =>
  entries.map(([
    id,
    tsSec,
    metricValue, // duration or size
    argv = [],
    addr = "unknown",
    name = "unknown",
  ] = []) => ({
    id: toText(id),
    ts: Number(tsSec) * 1000,
    ...(commandLogType === COMMANDLOG_TYPE.SLOW
      ? { duration_us: Number(metricValue) }
      : { size: Number(metricValue) }),
    argv: Array.isArray(argv) ? argv.map(toText) : [],
    addr: toText(addr),
    client: toText(name),
  }))

// Min–max downsampling reduces a time series to at most `maxPoints` by splitting the time range into equal buckets
// and keeping only the minimum and maximum value from each bucket to preserve spikes.
export const downsampleMinMaxOrdered = R.curry(({ maxPoints }, series) => {
  if (!series?.length) return []
  if (series.length <= maxPoints) return series // no need to downsample

  const [first, last] = R.juxt([R.head, R.last])(series)

  // Validate timestamps : bucketIndex becomes NaN (due to invalid timestamp calculations)
  if (!first?.timestamp || !last?.timestamp) return series

  // Total duration of the time range
  const timespan = last.timestamp - first.timestamp || 1 // so it's not 0 just in case

  // Output size is: 2 + 2 * bucketCount (first + last + min/max per bucket)
  const bucketCount = Math.max(1, Math.floor((maxPoints - 2) / 2))

  // Silly micro-optimization: inverted bucket size to perform "cheaper" multiplication instead of "expensive" division
  const invBucketSize = bucketCount / timespan

  // Pre-allocating buckets
  const buckets = Array.from({ length: bucketCount }, () => ({ min: null, max: null }))

  for (const currentDataPoint of series) {

    if (!currentDataPoint?.timestamp || typeof currentDataPoint.value === "undefined") {
      continue // Skip invalid data points
    }

    // Calculating to which bucketIndex currentDataPoint belongs to
    const bucketIndex = Math.floor((currentDataPoint.timestamp - first.timestamp) * invBucketSize)

    // safety check
    if (bucketIndex < 0 || !Number.isFinite(bucketIndex)) continue

    // And we need to make sure that the right-edge timestamp goes into the very last bucket (hence, Math.min)
    const bucket = buckets[Math.min(bucketIndex, bucketCount - 1)]

    // Track the extrema values in this time bucket, i.e. set an extremum from the currentDataPoint if it's
    // an uninitialized bucket or the currentDataPoint's value is more extreme than the one already in the bucket
    if (!bucket.min || currentDataPoint.value < bucket.min.value) bucket.min = currentDataPoint // i.e. downward spikes
    if (!bucket.max || currentDataPoint.value > bucket.max.value) bucket.max = currentDataPoint // i.e. upward spikes
  }

  const out = buckets.reduce((acc, b) => {
    if (!b.min) return acc

    if (b.min === b.max) acc.push(b.min) // just pick any

    // Emit extrema in timestamp order (min/max are value-based, not time-based).
    else if (b.min.timestamp <= b.max.timestamp) acc.push(b.min, b.max)

    else acc.push(b.max, b.min)

    return acc
  }, [first])

  out.push(last)

  return out
})

export const sanitizeUrl = (input) => input.replace(/[^a-zA-Z0-9_-]/g, "-")

// Cluster responses may be keyed by node address; this builds the expected key for the local Valkey node.
const getPreferredNodeKey = () => {
  const host = process.env.VALKEY_HOST
  const port = process.env.VALKEY_PORT
  return host && port ? `${host}:${port}` : null
}

// Cluster clients may return a per-node map; pick the entry for this sidecar's local Valkey node.
export const normalizeNodeScopedResponse = (result) => {
  if (Array.isArray(result) || typeof result === "string" || result == null) {
    return result
  }

  if (typeof result === "object") {
    const preferredNodeKey = getPreferredNodeKey()
    if (preferredNodeKey && preferredNodeKey in result) {
      return result[preferredNodeKey]
    }

    // If the local node key is missing, keep going with the first node entry instead of pushing the map downstream.
    const firstValue = Object.values(result)[0]
    return firstValue ?? result
  }

  return result
}

/**
 * An INFO reply to `[field, value]` pairs. Blank lines and `#` section headers
 * are skipped. The value is everything after the first `:`, so a value that
 * holds a colon (a path or an IPv6 address) stays whole.
 */
export const parseInfoToPairs = (raw) =>
  R.pipe(
    R.defaultTo(""),
    String,
    R.split(/\r?\n/),
    R.chain((line) => {
      const trimmed = line.trim()
      const idx = trimmed.indexOf(":")
      if (!trimmed || trimmed.startsWith("#") || idx === -1) return []
      return [[trimmed.slice(0, idx), trimmed.slice(idx + 1)]]
    }),
  )(raw)

/** An INFO reply to `{ field: value }`, with the values as strings. */
export const parseInfo = (raw) => Object.fromEntries(parseInfoToPairs(raw))

// INFO values are strings. An absent or empty value must not become 0, so it is undefined.
export const toFiniteNumber = (raw) => {
  if (raw == null || String(raw).trim() === "") return undefined
  const value = Number(raw)
  return Number.isFinite(value) ? value : undefined
}

const DB_ROW = /^db(\d+)$/

/**
 * `INFO KEYSPACE` pairs (`["db0", "keys=1,expires=0,avg_ttl=0"]`) to
 * `{ "0": { keys, expires } }`. Rows that are not `db<N>`, or that have no
 * numeric `keys` and `expires`, are skipped.
 */
export const parseKeyspace = (pairs = []) =>
  R.reduce((acc, [key, value]) => {
    const match = DB_ROW.exec(String(key))
    if (!match) return acc
    const fields = Object.fromEntries(String(value).split(",").map((part) => part.split("=", 2)))
    const keys = toFiniteNumber(fields.keys)
    const expires = toFiniteNumber(fields.expires)
    if (keys === undefined || expires === undefined) return acc
    acc[String(Number(match[1]))] = { keys, expires }
    return acc
  }, {}, pairs)
