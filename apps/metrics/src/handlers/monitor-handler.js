import { getConfig } from "../config.js"
import { getCollectorMeta } from "../init-collectors.js"
import { ACTION, MONITOR } from "../utils/constants.js"
import { calculateHotKeysFromMonitor } from "../analyzers/calculate-hot-keys.js"
import { startMonitor, stopMonitor } from "../init-collectors.js"
import { enrichHotKeys } from "../analyzers/enrich-hot-keys.js"
import { toDisplayKey } from "../effects/monitor-args.js"
import * as Streamer from "../effects/ndjson-streamer.js"

export const readMonitorMetadata = () => getCollectorMeta(MONITOR)

const toResponse = ({ isRunning, willCompleteAt, startedAt }) => ({
  monitorRunning: isRunning,
  checkAt: willCompleteAt,
  startedAt: startedAt ?? null,
})

export const useMonitor = async (res, client, nodeId, limit = 50) => {
  const cutoff = getConfig().epics.find((e) => e.name === "monitor")?.cutoffFrequency ?? 100
  const { isRunning, willCompleteAt: checkAt } = getCollectorMeta(MONITOR)
  try {
    if (isRunning && Date.now() <= checkAt) return res.json({ checkAt })

    const rows = await Streamer.monitor()
    const lastCollectedAt = rows.at(-1)?.ts ? rows.at(-1).ts * 1000 : null
    // Keys stay bytes for TTL and MEMORY USAGE, and become display text for the reply.
    const hotKeys = (await Promise.resolve(rows).then(calculateHotKeysFromMonitor({ limit, cutoff })).then(enrichHotKeys(client)))
      .map(([key, ...rest]) => [toDisplayKey(key), ...rest])
    const monitorMeta = isRunning ? toResponse(getCollectorMeta(MONITOR)) : { monitorRunning: false, checkAt: null, startedAt: null }
    return res.json({ hotKeys, nodeId, lastCollectedAt, ...monitorMeta })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
}
export const monitorHandler = async (action, cfg) => {
  try {
    const meta = readMonitorMetadata()

    switch (action) {
      case ACTION.START:
        if (meta.isRunning) {
          return toResponse(meta)
        }

        await startMonitor(cfg)
        return toResponse(readMonitorMetadata())

      case ACTION.STOP:
        if (!meta.isRunning) {
          return toResponse(meta)
        }

        await stopMonitor()
        return toResponse(readMonitorMetadata())

      case ACTION.STATUS:
        return toResponse(meta)

      default:
        return { error: "Invalid action. Use ?action=start|stop|status" }
    }
  } catch (e) {
    console.error("[monitor] %s error:", e.message)
    return { error: e.message }
  }
}

