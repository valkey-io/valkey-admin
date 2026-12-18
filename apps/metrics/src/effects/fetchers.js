import * as R from "ramda"
import { Decoder, InfoOptions } from "@valkey/valkey-glide"
import { NONCE_IN_TEXT, NONCE_PREFIX, isLfuPolicy } from "valkey-common"
import { calculateHotKeysFromHotSlots } from "../analyzers/calculate-hot-keys.js"
import { enrichHotKeys } from "../analyzers/enrich-hot-keys.js"
import { scanBigKeys } from "../analyzers/scan-big-keys.js"
import {
  BIGKEYS, COMMANDLOG_LARGE_REQUEST, COMMANDLOG_SLOW, COMMANDLOG_TYPE, COMMANDLOG_LARGE_REPLY, CPU, DEFAULT_TOP_N, HOTSLOTS,
  KEYS_COUNT_PREFIX, MEMORY
} from "../utils/constants.js"
import {
  parseCommandLogs,
  parseInfo,
  parseInfoToPairs,
  parseKeyspace,
  toFiniteNumber
} from "../utils/helpers.js"
import { FeatureUnavailable } from "../utils/errors.js"
import { createLogger } from "../utils/logger.js"
import { toDisplayKey, toDisplayText } from "../utils/valkey-bytes.js"
import { pollInfo } from "./poll-info.js"

// todo a proper schema; all this parsing logic with `kv` and `kvPairsToRows` feels extremely fragile
const kvPairsToRows = R.curry((ts, pairs) =>
  pairs.map(([k, v]) => ({ ts, metric: String(k).replace(/\./g, "_"), value: Number(v) })))
const log = createLogger("fetchers")

// Keeps the pairs whose value is a finite number, with the value as a number.
const finitePairs = (pairs) => R.reduce((acc, [key, value]) => {
  const parsed = toFiniteNumber(value)
  if (parsed !== undefined) acc.push([key, parsed])
  return acc
}, [], pairs)

/**
 * The dashboard memory rows from the parsed `INFO memory` and `INFO keyspace`.
 *
 * `keys_count_db<N>` is the key count of each database in `INFO keyspace`,
 * and the memory read gives the one of the connection's database as
 * `keys_count`. `keys_bytes_per_key` divides the dataset bytes, which cover
 * every database, by the keys of every database.
 */
const memoryRows = (metrics, keyspace, ts) => {
  const keysCount = Object.values(keyspace).reduce((sum, { keys }) => sum + keys, 0)
  const derivedPairs = [
    ["used_memory", metrics.used_memory],
    ["allocator_active", metrics.allocator_active],
    ["allocator_resident", metrics.allocator_resident],
    ["peak_allocated", metrics.used_memory_peak],
    ["dataset_bytes", metrics.used_memory_dataset],
    ["overhead_total", metrics.used_memory_overhead],
    ["dataset_percentage", metrics.used_memory_dataset_perc?.replace("%", "")],
    ["fragmentation", metrics.mem_fragmentation_ratio],
    ["fragmentation_bytes", metrics.mem_fragmentation_bytes],
    ["allocator_rss_ratio", metrics.allocator_rss_ratio],
    ...Object.entries(keyspace).map(([db, { keys }]) => [`${KEYS_COUNT_PREFIX}${db}`, keys]),
    [
      "keys_bytes_per_key",
      keysCount > 0 && metrics.used_memory_dataset
        ? Number(metrics.used_memory_dataset) / keysCount
        : null,
    ],
  ]
  return R.pipe(finitePairs, kvPairsToRows(ts))(derivedPairs)
}

const cpuRows = (raw, ts) => R.pipe(parseInfoToPairs, finitePairs, kvPairsToRows(ts))(raw)

const COMMANDLOG_EPICS = [
  [COMMANDLOG_SLOW, COMMANDLOG_TYPE.SLOW],
  [COMMANDLOG_LARGE_REPLY, COMMANDLOG_TYPE.LARGE_REPLY],
  [COMMANDLOG_LARGE_REQUEST, COMMANDLOG_TYPE.LARGE_REQUEST],
]

/**
 * The client name of a user connection (`valkey_admin_` and 24 hex
 * characters). Command logs are shared by every user who may read them, so the
 * collector masks these names before it stores a row: a name is the binding
 * proof of another user's connection.
 */
const maskClientNames = (text) => text.replace(NONCE_IN_TEXT, `${NONCE_PREFIX}…`)
const toStoredText = (value) => maskClientNames(toDisplayText(value))

const commandLogRow = (epic, type, entries) =>
  ({ ts: Date.now(), metric: epic, values: parseCommandLogs(entries, type, toStoredText) })

/** Whether `INFO memory` has an LFU `maxmemory-policy`, which `OBJECT FREQ` needs. */
const hasLfuPolicy = (raw) => isLfuPolicy(parseInfo(raw).maxmemory_policy)

/**
 * The fetchers of a collector for many nodes.
 *
 * Each fetcher reads every target of the moment and returns `{ nodeId, row }`
 * items. A node that fails gives no rows, and the other nodes are not held
 * back: INFO goes through `pollInfo`, and the other commands through
 * `Promise.allSettled`. A failed node is logged once until it answers again.
 *
 * The key scan epics (`bigkeys`, `hotslots`) scan each database of
 * `databases`, one after another on each node, with the client of that
 * database. They store one row for each node and database.
 *
 * @param {object} client - a `GlideClusterClient`, or a `GlideClient` for a standalone seed
 * @param {object} options
 * @param {() => { nodeId: string, host: string, port: number }[]} options.targets
 * @param {boolean} options.isCluster - send each command with `routeByAddress`
 * @param {number[]} [options.databases] - the databases of the key scan epics
 * @param {(db: number) => Promise<object>} [options.clientOf] - the client of a database
 * @param {Record<string, number>} [options.topN] - the stored keys of each key scan epic
 * @param {(target, kind: string, data: object) => void} [options.onInfo] - the OTel hook
 * @param {(nodeId: string, epic: string, error: string | null, unavailable?: boolean) => void} [options.onNodeResult]
 */
export const makeNodeFetcher = (client, {
  targets, isCluster, databases = [0], clientOf = async () => client, topN = {}, onInfo, onNodeResult,
}) => {
  const failing = new Set()

  const report = (epic, nodeId, error, unavailable = false) => {
    const id = `${epic}|${nodeId}`
    if (error === null) {
      failing.delete(id)
    } else if (!failing.has(id)) {
      failing.add(id)
      log.warn(`[${epic}] ${nodeId} ${unavailable ? "is skipped" : "failed"}: ${error}`)
    }
    onNodeResult?.(nodeId, epic, error, unavailable)
  }

  const notify = (target, kind, buildData) => {
    if (!onInfo) return
    try {
      onInfo(target, kind, buildData())
    } catch (err) {
      log.error(`[${kind}] export hook failed: ${err?.message || err}`)
    }
  }

  const routeFor = ({ host, port }) => (isCluster ? { route: { type: "routeByAddress", host, port } } : {})

  // One INFO with `sections` to each target, through the pollInfo adapter.
  const infoEpic = async (epic, sections, toRows) => {
    const list = targets()
    if (list.length === 0) return []
    const replies = await pollInfo(client, list, sections)
    const ts = Date.now()
    return list.flatMap((target) => {
      const reply = replies.get(`${target.host}:${target.port}`)
      if (typeof reply !== "string") {
        report(epic, target.nodeId, reply?.message ?? "no reply")
        return []
      }
      report(epic, target.nodeId, null)
      return toRows(target, reply, ts).map((row) => ({ nodeId: target.nodeId, row }))
    })
  }

  // One command to each target, with `Promise.allSettled`.
  const perTarget = async (epic, run) => {
    const list = targets()
    const settled = await Promise.allSettled(list.map(run))
    return list.flatMap((target, i) => {
      if (settled[i].status === "rejected") {
        const { reason } = settled[i]
        report(epic, target.nodeId, reason?.message ?? String(reason), reason instanceof FeatureUnavailable)
        return []
      }
      report(epic, target.nodeId, null)
      return settled[i].value.map((row) => ({ nodeId: target.nodeId, row }))
    })
  }

  /**
   * One row for each database, one database after another, so a node gets
   * one scan at a time. A database that fails gives a row with its error, and
   * the other databases still get their scan. When every database fails, the
   * node fails.
   */
  const eachDatabase = async (scan) => {
    const rows = []
    const errors = []
    for (const db of databases) {
      try {
        rows.push({ db, ...await scan(await clientOf(db)) })
      } catch (err) {
        if (err instanceof FeatureUnavailable) throw err
        errors.push(err)
        rows.push({ ts: Date.now(), db, error: err?.message ?? String(err) })
      }
    }
    // No database answered: the node failed.
    if (errors.length === databases.length) throw errors[0]
    return rows
  }

  const hotSlots = (target) => {
    if (!isCluster) throw new FeatureUnavailable("the node is not in cluster mode")
    const route = routeFor(target).route
    return async (dbClient) => {
      const hotKeys = await calculateHotKeysFromHotSlots(dbClient, { count: topN[HOTSLOTS] ?? DEFAULT_TOP_N, route })
        .then(enrichHotKeys(dbClient, { route }))
      return { ts: Date.now(), hotKeys: hotKeys.map(([key, ...rest]) => [toDisplayKey(key), ...rest]) }
    }
  }

  return {
    memory: () => infoEpic(MEMORY, [InfoOptions.Memory, InfoOptions.Keyspace], (target, raw, ts) => {
      const metrics = parseInfo(raw)
      const keyspace = parseKeyspace(parseInfoToPairs(raw))
      notify(target, MEMORY, () => ({ memory: metrics, keyspace }))
      return memoryRows(metrics, keyspace, ts)
    }),

    cpu: () => infoEpic(CPU, [InfoOptions.Cpu], (target, raw, ts) => {
      notify(target, CPU, () => parseInfo(raw))
      return cpuRows(raw, ts)
    }),

    ...Object.fromEntries(COMMANDLOG_EPICS.map(([epic, type]) => [epic, (count = 50) => perTarget(epic, async (target) => {
      const entries = await client.customCommand(
        ["COMMANDLOG", "GET", String(count), type],
        { decoder: Decoder.Bytes, ...routeFor(target) },
      )
      return [commandLogRow(epic, type, entries)]
    })])),

    // Every key of each database: `MEMORY USAGE`, `TYPE` and `TTL` for each key.
    [BIGKEYS]: () => perTarget(BIGKEYS, (target) => eachDatabase(async (dbClient) => {
      const { keys, scanned, totalKeys, scannedAt } = await scanBigKeys(dbClient, {
        topN: topN[BIGKEYS] ?? DEFAULT_TOP_N, route: routeFor(target).route,
      })
      return { ts: scannedAt, keys, scanned, totalKeys }
    })),

    // The keys of the hottest slots by CPU. The node needs slot stats and an LFU policy.
    [HOTSLOTS]: () => perTarget(HOTSLOTS, async (target) => {
      const scan = hotSlots(target)
      const memory = (await pollInfo(client, [target], [InfoOptions.Memory])).get(`${target.host}:${target.port}`)
      if (memory instanceof Error) throw memory
      if (!hasLfuPolicy(String(memory))) throw new FeatureUnavailable("maxmemory-policy is not an LFU policy on this node")
      return eachDatabase(scan)
    }),
  }
}
