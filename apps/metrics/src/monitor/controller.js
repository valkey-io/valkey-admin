import { Subject, timer } from "rxjs"
import { exhaustMap } from "rxjs/operators"
import { collectLogs } from "../effects/monitor-stream.js"

/** A run that has not ended this long after its duration gives up on its node. */
export const RUN_GRACE_MS = 15_000

/** The longest time that a collector stop waits for MONITOR connections to close. */
export const SHUTDOWN_WAIT_MS = 2_000

/** The longest time of a shared MONITOR run when the `monitor` epic sets no `maxRunMs`. */
export const DEFAULT_MAX_RUN_MS = 15 * 60_000

/** No `monitor` epic is configured, so MONITOR cannot start. */
export class MonitorNotConfigured extends Error {}

/**
 * The shared MONITOR run of a collector for a cluster or a standalone node.
 *
 * One controller runs MONITOR on every collected node at the same time. All
 * users share it: any user can start or stop it, and the state records the
 * Valkey user and the time of the last start and stop. The user name comes
 * from the server, which takes it from the user's binding.
 *
 * Each run opens a new MONITOR connection to each node of the moment, so a
 * node restart cannot stall the stream. A node that fails does not hold back
 * the others, and the next run tries it again. A run repeats every
 * `monitoringInterval` until a user stops it, the collector stops, or
 * `maxRunMs` has passed since the start. The last is the only stop when no
 * user is left, so MONITOR does not run on every primary with no end.
 *
 * @param {object} options
 * @param {() => { nodeId: string, host: string, port: number }[]} options.targets
 * @param {(target) => Promise<{ monitor: object }>} options.connect - opens one MONITOR connection
 * @param {(handle, limits, abort$) => Promise<object[]>} [options.collect]
 * @param {(nodeId: string, rows: object[]) => Promise<void>} options.appendRows
 * @param {object | undefined} options.epic - the `monitor` epic of the settings
 */
export const makeMonitorController = ({ targets, connect, collect = collectLogs, appendRows, epic, log }) => {
  let running = false
  let startedBy = null
  let startedAt = null
  let stoppedBy = null
  let stoppedAt = null
  /** Why the last run stopped: `user`, `maxRunMs`, or null before the first stop. */
  let stopReason = null
  let willCompleteAt = null
  /** The timer of `maxRunMs`. */
  let maxRunTimer = null
  /** nodeId -> { nodeId, lastRunAt, rows, error } */
  const runs = new Map()
  /** nodeIds that failed in their last run, so a failure is logged once. */
  const failing = new Set()
  let stop$ = new Subject()
  let subscription = null
  /** The run in progress, so a shutdown can wait for its connections to close. */
  let currentRun = Promise.resolve()

  const limits = epic && { monitoringDuration: epic.monitoringDuration, maxCommandsPerRun: epic.maxCommandsPerRun }
  const maxRunMs = epic?.maxRunMs ?? DEFAULT_MAX_RUN_MS

  const recordRun = (nodeId, patch) => runs.set(nodeId, { nodeId, ...runs.get(nodeId), ...patch })

  /** One run on one node. It never throws. */
  const runOnNode = async (target, abort$) => {
    let handle = null
    let gaveUp = false
    const attempt = (async () => {
      handle = await connect(target)
      if (gaveUp) {
        // The run gave up while the connection opened. Close it now.
        await handle.monitor.disconnect()
        return null
      }
      return collect(handle, limits, abort$)
    })()
    const giveUp = new Promise((resolve) => {
      const timeout = setTimeout(() => resolve("give-up"), limits.monitoringDuration + RUN_GRACE_MS)
      attempt.finally(() => clearTimeout(timeout)).catch(() => {})
    })
    try {
      const result = await Promise.race([attempt, giveUp])
      if (result === "give-up") {
        gaveUp = true
        await handle?.monitor.disconnect()
        throw new Error(`the MONITOR run did not finish in ${limits.monitoringDuration + RUN_GRACE_MS} ms`)
      }
      const rows = result ?? []
      if (rows.length > 0) await appendRows(target.nodeId, rows)
      recordRun(target.nodeId, { lastRunAt: Date.now(), rows: rows.length, error: null })
      failing.delete(target.nodeId)
    } catch (err) {
      const message = err?.message ?? String(err)
      recordRun(target.nodeId, { lastRunAt: Date.now(), rows: 0, error: message })
      if (!failing.has(target.nodeId)) {
        failing.add(target.nodeId)
        log.warn(`[monitor] ${target.nodeId} failed: ${message}`)
      }
    }
  }

  const runOnce = async (abort$) => {
    willCompleteAt = Date.now() + limits.monitoringDuration
    await Promise.all(targets().map((target) => runOnNode(target, abort$)))
  }

  const state = () => ({
    running,
    startedBy,
    startedAt,
    stoppedBy,
    stoppedAt,
    stopReason,
    willCompleteAt: running ? willCompleteAt : null,
    /** When the run stops by itself (`startedAt + maxRunMs`), or null when it is not running. */
    willStopAt: running ? startedAt + maxRunMs : null,
    nodes: [...runs.values()],
  })

  /** Start the shared run. A start while running changes nothing. */
  const start = (user) => {
    if (!epic) throw new MonitorNotConfigured("No \"monitor\" epic is configured, so monitoring cannot start.")
    if (running) return state()
    running = true
    startedBy = user
    startedAt = Date.now()
    willCompleteAt = startedAt + limits.monitoringDuration
    stop$ = new Subject()
    const abort$ = stop$
    subscription = timer(0, epic.monitoringInterval).pipe(exhaustMap(() => {
      currentRun = runOnce(abort$)
      return currentRun
    })).subscribe({
      error: (err) => log.error(`[monitor] ${err?.message ?? err}`),
    })
    maxRunTimer = setTimeout(() => {
      if (!running) return
      log.info(`[monitor] the shared run stopped after maxRunMs (${maxRunMs} ms)`)
      stoppedBy = null
      stoppedAt = Date.now()
      stopReason = "maxRunMs"
      halt()
    }, maxRunMs)
    maxRunTimer.unref?.()
    return state()
  }

  // End the runs, and the MONITOR connections of the current run.
  const halt = () => {
    running = false
    willCompleteAt = null
    clearTimeout(maxRunTimer)
    maxRunTimer = null
    subscription?.unsubscribe()
    subscription = null
    stop$.next()
    stop$.complete()
  }

  /** Stop the shared run for every user. A stop while stopped changes nothing. */
  const stop = (user) => {
    if (!running) return state()
    stoppedBy = user
    stoppedAt = Date.now()
    stopReason = "user"
    halt()
    return state()
  }

  /**
   * Stop MONITOR because the collector stops. Wait for the connections of the
   * current run to close, but not for a connection that does not open.
   */
  const shutdown = async () => {
    if (running) halt()
    let timeout
    await Promise.race([currentRun, new Promise((resolve) => { timeout = setTimeout(resolve, SHUTDOWN_WAIT_MS) })])
    clearTimeout(timeout)
  }

  return { start, stop, state, shutdown }
}
