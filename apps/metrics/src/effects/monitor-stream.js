import { NEVER, Subject, race, firstValueFrom, timer } from "rxjs"
import { defaultIfEmpty, map } from "rxjs"
import Valkey from "iovalkey"

// iovalkey emits this when a reply arrives that no queued command is waiting for.
const QUEUE_STATE_ERROR = "Command queue state error"

/**
 * Phase 1: Connect and issue MONITOR command.
 * Returns the monitor handle for use in Phase 2.
 * Throws immediately if the command is unsupported or the connection fails.
 *
 * The connection is built directly with `monitor: true` instead of through
 * `client.monitor()`, so the error listener is attached before the socket
 * opens. iovalkey only switches to monitoring mode in a `.then()` after
 * MONITOR's OK, so monitor lines that arrive in the same socket read as the
 * OK are treated as unexpected replies and emitted as queue-state errors.
 * Without a listener already in place, the second of those errors is thrown
 * from the socket handler and kills the process. Those few lines are dropped.
 *
 * monitor-stream.race.test.js reproduces this against a real iovalkey
 * connection and a fake server that sends the OK and monitor lines in one write.
 */
export const connectMonitor = async ({ host, port, username, password, tls }) => {
  const monitor = new Valkey({ host, port, username, password, tls, monitor: true, lazyConnect: true })

  let monitoring = false
  const ready = new Promise((resolve, reject) => {
    monitor.on("error", (err) => {
      if (err.message?.startsWith(QUEUE_STATE_ERROR)) {
        console.warn("[monitor] dropped a line received before monitoring started")
        return
      }
      console.error("[monitor] monitor stream error:", err.message)
      // Before monitoring starts this is a connection failure or an unsupported MONITOR.
      if (!monitoring) reject(err)
    })
    monitor.once("monitoring", () => {
      monitoring = true
      resolve()
    })
  })

  try {
    // Promise.all keeps a late rejection from the slower promise handled.
    await Promise.all([monitor.connect(), ready])
  } catch (err) {
    monitor.disconnect()
    throw err
  }
  return { monitor }
}

/**
 * Phase 2: Collect logs from an active monitor handle.
 * Listens for monitoringDuration, until maxLogs is reached, or until `abort$`
 * emits, then disconnects.
 */
export const collectLogs = async ({ monitor }, { monitoringDuration, maxCommandsPerRun: maxLogs }, abort$ = NEVER) => {
  const rows = []
  const overflow$ = new Subject()

  // Keep the argument array. Joining it with spaces loses the boundary of an
  // argument that contains a space. iovalkey gives the database of each line
  // as text after the source address; a row keeps it as a number, so hot keys
  // count each database apart.
  const processEvent = (time, args, _source, database) => {
    const db = Number(database)
    rows.push(Number.isInteger(db) && db >= 0 ? { ts: time, db, args } : { ts: time, args })
    if (rows.length >= maxLogs) overflow$.next()
  }

  monitor.on("monitor", processEvent)

  let monitorCompletionReason

  try {
    monitorCompletionReason = await firstValueFrom(
      race([
        timer(monitoringDuration).pipe(map(() => "Monitor duration completed.")),
        overflow$.pipe(map(() => "Max logs read")),
        // A stop that completes with no value also ends the run.
        abort$.pipe(map(() => "Monitor stopped."), defaultIfEmpty("Monitor stopped.")),
      ]),
    )
  } finally {
    monitor.off("monitor", processEvent)
    await Promise.all([
      monitor.disconnect(),
      (async () => { overflow$.complete() })(),
    ])
    console.debug(`Monitor run complete (${monitorCompletionReason}).`)
  }

  return rows
}
