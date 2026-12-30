import { hotKeysCount } from "valkey-common"
import { calculateHotKeysFromMonitor } from "../analyzers/calculate-hot-keys.js"
import cpuFold from "../analyzers/calculate-cpu-usage.js"
import { enrichHotKeys } from "../analyzers/enrich-hot-keys.js"
import memoryFold from "../analyzers/memory-metrics.js"
import { cpuQuerySchema, memoryQuerySchema, parseQuery } from "../api-schema.js"
import { toDisplayKey } from "../utils/valkey-bytes.js"
import * as Streamer from "../effects/ndjson-streamer.js"
import {
  BIGKEYS, COMMANDLOG_LARGE_REPLY, COMMANDLOG_LARGE_REQUEST, COMMANDLOG_SLOW, COMMANDLOG_TYPE, DEFAULT_TOP_N, HOTSLOTS, MONITOR
} from "../utils/constants.js"
import { getDashboardInfo } from "./info-handler.js"

/**
 * The data of one node of a collector for a cluster or a standalone node.
 *
 * Every function takes `{ target, query }`, where `target` is a collected
 * node `{ nodeId, host, port }`, and returns the JSON body of the reply.
 * The history comes from the node's own directory.
 *
 * @param {object} deps
 * @param {object} deps.client - the collector's Glide client
 * @param {(db: number) => Promise<object>} [deps.clientOf] - the client of a database
 * @param {boolean} deps.isCluster - send each command to the node with `routeByAddress`
 * @param {(nodeId: string) => string} deps.nodeDir
 * @param {(nodeId: string, epic: string) => object | undefined} deps.nodeMeta
 * @param {() => object} [deps.monitorState] - the state of the shared MONITOR run
 * @param {() => number} deps.retentionStart - the oldest `since` to read
 * @param {object} deps.cfg
 */
export const makeNodeData = ({ client, clientOf = async () => client, isCluster, nodeDir, nodeMeta, monitorState, retentionStart, cfg }) => {
  const routeOf = ({ host, port }) => (isCluster ? { type: "routeByAddress", host, port } : undefined)

  // `since` and `until` stay inside the retention window, from `retentionStart()` to now.
  // No row is outside the window. Without the upper limit, a large `until` makes
  // the streamer build one Date for each day, and the collector runs out of heap.
  const window = (query) => {
    const oldest = retentionStart()
    const newest = Date.now()
    const clamp = (ts) => (ts === undefined ? undefined : Math.min(Math.max(ts, oldest), newest))
    return { since: clamp(query.since), until: clamp(query.until) }
  }

  const memory = async ({ target, query }) => {
    const { maxPoints, db, ...rest } = parseQuery(memoryQuerySchema)(query)
    const { since, until } = window(rest)
    return Streamer.memory({ ...memoryFold({ maxPoints, since, until, db }), since, until, dir: nodeDir(target.nodeId) })
  }

  const cpu = async ({ target, query }) => {
    const { maxPoints, tolerance, ...rest } = parseQuery(cpuQuerySchema)(query)
    const { since, until } = window(rest)
    return Streamer.cpu({ ...cpuFold({ maxPoints, tolerance, since, until }), since, until, dir: nodeDir(target.nodeId) })
  }

  const info = ({ target }) => getDashboardInfo(client, routeOf(target))

  const slowlogLen = async ({ target }) => ({ rows: await Streamer.slowlog_len({ dir: nodeDir(target.nodeId) }) })

  const COMMANDLOG_EPIC = {
    [COMMANDLOG_TYPE.SLOW]: [COMMANDLOG_SLOW, Streamer.commandlog_slow],
    [COMMANDLOG_TYPE.LARGE_REQUEST]: [COMMANDLOG_LARGE_REQUEST, Streamer.commandlog_large_request],
    [COMMANDLOG_TYPE.LARGE_REPLY]: [COMMANDLOG_LARGE_REPLY, Streamer.commandlog_large_reply],
  }

  const latestByTsFold = () => ({
    seed: null,
    reducer: (acc, curr) => (acc == null || curr.ts > acc.ts ? curr : acc),
    finalize: (acc) => (acc ? [acc] : []),
  })

  const epicOf = (name) => cfg.epics.find((e) => e.name === name)

  /** The `db` of a key scan read. A database that the collector does not scan answers 400. */
  const databaseOf = (query) => {
    const db = query.db === undefined ? 0 : Number(query.db)
    if (!cfg.databases.includes(db)) throw new BadRequest(`database ${query.db} is not collected`)
    return db
  }

  /**
   * The latest row of a key scan epic for one node and database, with the
   * settings that the UI shows. `row` is null before the first scan. A node
   * whose scans all failed answers 503.
   *
   * A node where the epic cannot collect answers `unavailable` before the
   * database is checked, because the reason is the same for every database.
   */
  const latestScan = async (epicName, stream, target, query) => {
    const epic = epicOf(epicName)
    if (!epic) return { nodeId: target.nodeId, unavailable: `The ${epicName} epic is not configured` }
    const meta = nodeMeta(target.nodeId, epicName)
    if (meta?.unavailable) return { nodeId: target.nodeId, unavailable: meta.error }
    const db = databaseOf(query)
    const settings = { nodeId: target.nodeId, db, maxTopN: epic.topN ?? DEFAULT_TOP_N, intervalMs: epic.poll_ms }
    if (meta?.error && !meta.lastUpdatedAt) throw new NodeUnavailable(meta.error)
    if (!meta?.lastUpdatedAt) return { ...settings, row: null }
    const [row] = await stream({ ...latestByTsFold(), filterFn: (r) => r.db === db, dir: nodeDir(target.nodeId) })
    if (row?.error) throw new NodeUnavailable(row.error)
    return { ...settings, row: row ?? null }
  }

  /** The stored big keys of one node and database: no command to Valkey. */
  const bigKeys = async ({ target, query }) => {
    const { row, unavailable, ...settings } = await latestScan(BIGKEYS, Streamer.bigkeys, target, query)
    if (unavailable) throw new NodeUnavailable(unavailable)
    return row
      ? { ...settings, keys: row.keys, scanned: row.scanned, totalKeys: row.totalKeys, scannedAt: row.ts }
      : { ...settings, keys: [], scanned: 0, totalKeys: 0, scannedAt: null }
  }

  const commandLog = async ({ target, query }) => {
    const entry = Object.hasOwn(COMMANDLOG_EPIC, query.type ?? "") ? COMMANDLOG_EPIC[query.type] : undefined
    if (!entry) throw new BadRequest("type must be slow, large-request or large-reply")
    const [epic, stream] = entry
    const meta = nodeMeta(target.nodeId, epic)
    if (meta?.error && !meta.lastUpdatedAt) throw new NodeUnavailable(meta.error)
    if (!meta?.lastUpdatedAt) return { checkAt: null, lastUpdatedAt: null, nodeId: target.nodeId }
    const count = Number(query.count) || 100
    const rows = (await stream({ ...latestByTsFold(), dir: nodeDir(target.nodeId) }))
      .map((row) => ({ ...row, values: row.values?.slice(0, count) ?? [] }))
      .filter((row) => row.values.length > 0)
    return { count: Math.max(1, Math.min(500, count)), rows, lastUpdatedAt: meta.lastUpdatedAt, nodeId: target.nodeId }
  }

  /**
   * The stored hot keys from hot slots of one node and database: no command
   * to Valkey. A node with no slot stats or no LFU policy answers
   * `unavailable` with the reason.
   */
  const hotSlotKeys = async ({ target, query }) => {
    const { row, unavailable, ...settings } = await latestScan(HOTSLOTS, Streamer.hotslots, target, query)
    if (unavailable) return { ...settings, source: "hotSlots", unavailable }
    return { ...settings, source: "hotSlots", hotKeys: row?.hotKeys ?? [], lastCollectedAt: row?.ts ?? null }
  }

  /**
   * The MONITOR hot keys of one node and database. The size and the TTL come
   * from the client of that database, so a key of database N is not read in
   * database 0. Only a database of `settings.databases` has a client. For any
   * other database, the counts come with no size and no TTL (`null`), and the
   * collector opens no client. With no counted key, no client is used.
   */
  const hotKeys = async ({ target, query }) => {
    if (query.source === "hotSlots") return hotSlotKeys({ target, query })
    // The same limit as the server, so no caller can make the collector read more keys.
    const count = hotKeysCount(query.count)
    const db = query.db === undefined ? 0 : Number(query.db)
    if (!Number.isInteger(db) || db < 0) throw new BadRequest("db must be a database number")
    const route = routeOf(target)
    const cutoff = cfg.epics.find((e) => e.name === MONITOR)?.cutoffFrequency ?? 100
    const run = monitorState?.() ?? { running: false, willCompleteAt: null, startedAt: null, startedBy: null }
    // The first run of a start has no rows yet, so the caller checks again when it ends.
    if (run.running && run.willCompleteAt && Date.now() <= run.willCompleteAt && !hasRunEnded(run, target.nodeId)) {
      return { source: "monitor", checkAt: run.willCompleteAt, nodeId: target.nodeId }
    }
    const rows = await Streamer.monitor({ dir: nodeDir(target.nodeId) })
    const lastCollectedAt = rows.at(-1)?.ts ? rows.at(-1).ts * 1000 : null
    const counted = calculateHotKeysFromMonitor({ limit: count, cutoff, db })(rows)
    const collected = cfg.databases.includes(db)
    const enriched = !collected || counted.length === 0
      ? counted.map(([key, n, ...rest]) => [key, n, null, null, ...rest])
      : await enrichHotKeys(await clientOf(db), { route })(counted)
    const hotKeys = enriched.map(([key, ...rest]) => [toDisplayKey(key), ...rest])
    return {
      source: "monitor",
      hotKeys,
      nodeId: target.nodeId,
      lastCollectedAt,
      monitorRunning: run.running,
      checkAt: run.running ? run.willCompleteAt : null,
      startedAt: run.running ? run.startedAt : null,
      startedBy: run.running ? run.startedBy : null,
      // The size and the TTL are null because the collector does not scan this database.
      ...(!collected && { sizeUnavailable: `The collector does not scan database ${db}.` }),
    }
  }

  return {
    memory,
    cpu,
    info,
    "slowlog_len": slowlogLen,
    "big-keys": bigKeys,
    "commandlog": commandLog,
    "hot-keys": hotKeys,
  }
}

/** Whether one node has finished a run since the shared run started. */
const hasRunEnded = (run, nodeId) =>
  (run.nodes ?? []).some((n) => n.nodeId === nodeId && n.lastRunAt != null && n.lastRunAt >= run.startedAt)

/** The routes that `GET /cluster/:route` serves, with one `NodeResult` for each collected node. */
export const CLUSTER_ROUTES = ["commandlog", "hot-keys", "big-keys"]

/** A query that is not valid. The route answers 400. */
export class BadRequest extends Error {}

/** A node whose data cannot be read now. The node route answers 503. */
export class NodeUnavailable extends Error {}

/**
 * Run one node handler on every target, at the same time. A failed node
 * gives `{ success: false, message }`, and the others are not held back.
 */
export const forEachNode = async (targets, handler, query) => {
  const settled = await Promise.allSettled(targets.map((target) => handler({ target, query })))
  return targets.map(({ nodeId }, i) => (settled[i].status === "fulfilled"
    ? { nodeId, success: true, message: "", data: settled[i].value }
    : { nodeId, success: false, message: settled[i].reason?.message ?? String(settled[i].reason) }))
}
