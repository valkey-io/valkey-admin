import path from "node:path"
import { computeCapacity } from "./effects/capacity.js"
import { makeNdjsonWriter } from "./effects/ndjson-writer.js"
import { startCollector } from "./epics/collector-rx.js"
import { KEY_SCAN_EPICS, MONITOR } from "./utils/constants.js"

/**
 * The epics of a collector for a cluster or a standalone node.
 *
 * Each epic polls every target on its own interval, with one fetch for all
 * nodes. The rows are written by node: one writer for each node and epic,
 * under `<dataDir>/<nodeId>/`. A writer opens with the first rows of its
 * node. `removeNode` closes the writers of a node that is no longer
 * collected. Its files stay until retention deletes them.
 *
 * State is kept in `Map`s keyed by `nodeId`, then by epic name.
 *
 * @param {object} options
 * @param {object} options.cfg - the collector config
 * @param {Record<string, () => Promise<{ nodeId: string, row: object }[]>>} options.fetcher
 * @param {(dir: string, epic: object) => { appendRows: Function, close: Function }} [options.makeWriter]
 */
export const makeNodeCollectors = ({ cfg, fetcher, makeWriter = defaultWriter }) => {
  const dataDir = cfg.server.data_dir
  /** nodeId -> epic name -> writer */
  const writers = new Map()
  /** epic name -> { lastUpdatedAt, nextCycleAt, isRunning } */
  const epicState = new Map()
  /** nodeId -> epic name -> { lastUpdatedAt, error, unavailable } */
  const nodeState = new Map()
  const stoppers = []

  const epics = cfg.epics.filter((epic) => epic.name !== MONITOR && fetcher[epic.name])

  /** The directory of one node. `nodeId` comes from the topology, which validated the address. */
  const nodeDir = (nodeId) => path.join(dataDir, nodeId)

  const writerFor = (nodeId, epic) => {
    let byEpic = writers.get(nodeId)
    if (!byEpic) {
      byEpic = new Map()
      writers.set(nodeId, byEpic)
    }
    let writer = byEpic.get(epic.name)
    if (!writer) {
      writer = makeWriter(nodeDir(nodeId), epic)
      byEpic.set(epic.name, writer)
    }
    return writer
  }

  const setNodeState = (nodeId, epicName, patch) => {
    let byEpic = nodeState.get(nodeId)
    if (!byEpic) {
      byEpic = new Map()
      nodeState.set(nodeId, byEpic)
    }
    byEpic.set(epicName, { ...byEpic.get(epicName), ...patch })
  }

  /** Write a batch of `{ nodeId, row }` items, one append for each node. */
  const sinkFor = (epic) => ({
    appendRows: async (items) => {
      const byNode = new Map()
      for (const { nodeId, row } of items) {
        if (!byNode.has(nodeId)) byNode.set(nodeId, [])
        byNode.get(nodeId).push(row)
      }
      for (const [nodeId, rows] of byNode) {
        await writerFor(nodeId, epic).appendRows(rows)
        setNodeState(nodeId, epic.name, { lastUpdatedAt: Date.now() })
      }
      epicState.set(epic.name, { isRunning: true, lastUpdatedAt: Date.now(), nextCycleAt: Date.now() + epic.poll_ms })
    },
  })

  /**
   * Start every epic. The first fetch is written at once, as in the one-node
   * collector, so the pages have data before the first batch of
   * `batch_ms`. A failed first fetch does not stop the epic.
   *
   * A key scan epic writes each scan at once (`batchMax` 1), because a scan
   * is one row for each node and database. Its first scan is not awaited
   * here: a full scan can take seconds, and the collector registers after
   * `start`.
   */
  const start = async () => {
    await Promise.all(epics.map(async (epic) => {
      const keyScan = KEY_SCAN_EPICS.includes(epic.name)
      epicState.set(epic.name, { isRunning: true, lastUpdatedAt: null, nextCycleAt: Date.now() + epic.poll_ms })
      if (!keyScan) {
        try {
          const items = await fetcher[epic.name]()
          if (Array.isArray(items) && items.length > 0) await sinkFor(epic).appendRows(items)
        } catch (err) {
          console.warn(`[${epic.name}] first fetch failed: ${err?.message ?? err}`)
        }
      }
      stoppers.push(startCollector({
        name: epic.name,
        pollMs: epic.poll_ms,
        fetch: fetcher[epic.name],
        writer: sinkFor(epic),
        batchMs: cfg.collector.batch_ms,
        batchMax: keyScan ? 1 : cfg.collector.batch_max,
      }))
    }))
  }

  /** Close the writers of one node. */
  const removeNode = async (nodeId) => {
    const byEpic = writers.get(nodeId)
    writers.delete(nodeId)
    nodeState.delete(nodeId)
    if (byEpic) await Promise.all([...byEpic.values()].map((writer) => writer.close()))
  }

  const stop = async () => {
    stoppers.splice(0).forEach((stop) => stop())
    await Promise.all([...writers.keys()].map(removeNode))
  }

  return {
    start,
    stop,
    removeNode,
    nodeDir,
    /** The state of one epic: `{ isRunning, lastUpdatedAt, nextCycleAt }`. */
    epicMeta: (epicName) => epicState.get(epicName),
    /** The state of one epic on one node: `{ lastUpdatedAt, error, unavailable }`. */
    nodeMeta: (nodeId, epicName) => nodeState.get(nodeId)?.get(epicName),
    /**
     * Record the result of one node, from the fetcher. `unavailable` marks a
     * node where the epic cannot collect because of its settings or mode.
     */
    onNodeResult: (nodeId, epicName, error, unavailable = false) =>
      setNodeState(nodeId, epicName, { error, unavailable: error !== null && unavailable }),
  }
}

const defaultWriter = (dir, epic) => {
  const { maxFiles, maxFileSize } = computeCapacity(epic.data_retention_mb)
  return makeNdjsonWriter({ dataDir: dir, filePrefix: epic.name, maxFiles, maxFileSize })
}
