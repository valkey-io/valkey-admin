import * as R from "ramda"
import { Decoder, InfoOptions } from "@valkey/valkey-glide"
import { COMMANDLOG_LARGE_REQUEST, COMMANDLOG_SLOW, COMMANDLOG_TYPE, COMMANDLOG_LARGE_REPLY, CPU, MEMORY } from "../utils/constants.js"
import {
  normalizeNodeScopedResponse,
  parseCommandLogs,
  parseInfo,
  parseInfoToPairs,
  parseKeyspace,
  toFiniteNumber
} from "../utils/helpers.js"
import { createLogger } from "../utils/logger.js"
import { toDisplayText } from "../utils/valkey-bytes.js"
import { pollInfo } from "./poll-info.js"

// todo a proper schema; all this parsing logic with `kv` and `kvPairsToRows` feels extremely fragile
const kvPairsToRows = R.curry((ts, pairs) =>
  pairs.map(([k, v]) => ({ ts, metric: String(k).replace(/\./g, "_"), value: Number(v) })))
const log = createLogger("fetchers")
const debugMetrics = process.env.DEBUG_METRICS === "1"

// Keeps the pairs whose value is a finite number, with the value as a number.
const finitePairs = (pairs) => R.reduce((acc, [key, value]) => {
  const parsed = toFiniteNumber(value)
  if (parsed !== undefined) acc.push([key, parsed])
  return acc
}, [], pairs)

/** The dashboard memory rows from the parsed `INFO memory` and `INFO keyspace`. */
const memoryRows = (metrics, keyspace, ts) => {
  // The dashboard reads the default database only.
  const keysCount = keyspace["0"]?.keys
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
    ["keys_count", keysCount],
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

const commandLogRow = (epic, type, entries) =>
  ({ ts: Date.now(), metric: epic, values: parseCommandLogs(entries, type, toDisplayText) })

export const makeFetcher = (client, { onInfo } = {}) => {
  // Hands the parsed INFO maps to the OTel export. The hook must never cost a
  // collection cycle, so an error in it is logged and the rows are still returned.
  const notify = (kind, buildData) => {
    if (!onInfo) return
    try {
      onInfo(kind, buildData())
    } catch (err) {
      log.error(`[${kind}] export hook failed: ${err?.message || err}`)
    }
  }

  return {
    memory: async () => {
      const memoryInfo = normalizeNodeScopedResponse(
        await client.info([InfoOptions.Memory]),
      )
      const keyspaceInfo = normalizeNodeScopedResponse(
        await client.info([InfoOptions.Keyspace]),
      )
      if (debugMetrics) {
        log.info("[memory] raw info preview", String(memoryInfo).split(/\r?\n/).slice(0, 20).join("\n"))
        log.info("[memory] raw keyspace preview", String(keyspaceInfo).split(/\r?\n/).slice(0, 10).join("\n"))
      }
      const ts = Date.now()
      const metrics = parseInfo(memoryInfo)
      const keyspace = parseKeyspace(parseInfoToPairs(keyspaceInfo))
      notify("memory", () => ({ memory: metrics, keyspace }))
      const rows = memoryRows(metrics, keyspace, ts)
      if (debugMetrics) {
        log.info("[memory] normalized row count", rows.length)
        log.info("[memory] normalized row preview", rows.slice(0, 10))
      }
      return rows
    },

    cpu: async () => {
      const raw = normalizeNodeScopedResponse(
        await client.info([InfoOptions.Cpu]),
      )
      const ts = Date.now()
      notify("cpu", () => parseInfo(raw))

      return cpuRows(raw, ts)
    },

    commandlog_slow: async (count = 50) => {
      const entries = normalizeNodeScopedResponse(
        await client.customCommand(["COMMANDLOG", "GET", String(count), COMMANDLOG_TYPE.SLOW], { decoder: Decoder.Bytes }),
      )
      const values = parseCommandLogs(entries, COMMANDLOG_TYPE.SLOW, toDisplayText)
      return [{ ts: Date.now(), metric: COMMANDLOG_SLOW, values }]
    },

    commandlog_large_reply: async (count = 50) => {
      const entries = normalizeNodeScopedResponse(
        await client.customCommand(["COMMANDLOG", "GET", String(count), COMMANDLOG_TYPE.LARGE_REPLY], { decoder: Decoder.Bytes }),
      )
      const values = parseCommandLogs(entries, COMMANDLOG_TYPE.LARGE_REPLY, toDisplayText)
      return [{ ts: Date.now(), metric: COMMANDLOG_LARGE_REPLY, values }]
    },

    commandlog_large_request: async (count = 50) => {
      const entries = normalizeNodeScopedResponse(
        await client.customCommand(["COMMANDLOG", "GET", String(count), COMMANDLOG_TYPE.LARGE_REQUEST], { decoder: Decoder.Bytes }),
      )
      const values = parseCommandLogs(entries, COMMANDLOG_TYPE.LARGE_REQUEST, toDisplayText)
      return [{ ts: Date.now(), metric: COMMANDLOG_LARGE_REQUEST, values }]
    },
  }
}

/**
 * The fetchers of a collector for many nodes.
 *
 * Each fetcher reads every target of the moment and returns `{ nodeId, row }`
 * items. A node that fails gives no rows, and the other nodes are not held
 * back: INFO goes through `pollInfo`, and the other commands through
 * `Promise.allSettled`. A failed node is logged once until it answers again.
 *
 * @param {object} client - a `GlideClusterClient`, or a `GlideClient` for a standalone seed
 * @param {object} options
 * @param {() => { nodeId: string, host: string, port: number }[]} options.targets
 * @param {boolean} options.isCluster - send each command with `routeByAddress`
 * @param {(target, kind: string, data: object) => void} [options.onInfo] - the OTel hook
 * @param {(nodeId: string, epic: string, error: string | null) => void} [options.onNodeResult]
 */
export const makeNodeFetcher = (client, { targets, isCluster, onInfo, onNodeResult }) => {
  const failing = new Set()

  const report = (epic, nodeId, error) => {
    const id = `${epic}|${nodeId}`
    if (error === null) {
      failing.delete(id)
    } else if (!failing.has(id)) {
      failing.add(id)
      log.warn(`[${epic}] ${nodeId} failed: ${error}`)
    }
    onNodeResult?.(nodeId, epic, error)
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
        report(epic, target.nodeId, settled[i].reason?.message ?? String(settled[i].reason))
        return []
      }
      report(epic, target.nodeId, null)
      return settled[i].value.map((row) => ({ nodeId: target.nodeId, row }))
    })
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
  }
}
