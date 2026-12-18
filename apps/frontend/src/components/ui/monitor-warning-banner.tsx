import { useEffect, useState } from "react"
import { useSelector } from "react-redux"
import { AlertTriangle, Minimize2, Settings } from "lucide-react"
import { MONITOR_ACTION } from "@common/src/constants"
import { formatDuration } from "@common/src/time-utils"
import { Button } from "./button"
import { Typography } from "./typography"
import { HotKeysParamsModal } from "../activity-view/hotkeys/hot-keys-params-modal"
import { useAppDispatch } from "@/hooks/hooks"
import {
  monitorRequested,
  selectRunningMonitorConnections,
  type RunningMonitor
} from "@/state/valkey-features/monitor/monitorSlice"

// Target of the settings modal opened from a banner row.
interface SettingsTarget {
  connectionId: string
  clusterId?: string
}

const timeOf = (ms: number) => new Date(ms).toLocaleTimeString()

interface MonitorRowProps {
  run: RunningMonitor
  now: number
  onOpenSettings: (target: SettingsTarget) => void
}

/** One shared MONITOR run: a cluster, or a standalone node. */
function MonitorRow({ run, now, onOpenSettings }: MonitorRowProps) {
  const dispatch = useAppDispatch()
  const { connectionId, clusterId, startedAt, startedBy, stoppedAt, stoppedBy, stopReason, willStopAt, nodeCount } = run

  const handleStop = () => {
    if (!connectionId) return
    dispatch(monitorRequested({ connectionId, ...(clusterId && { clusterId }), monitorAction: MONITOR_ACTION.STOP }))
  }

  const handleOpenSettings = () => {
    if (!connectionId) return
    onOpenSettings({ connectionId, ...(clusterId && { clusterId }) })
  }

  return (
    <li className="flex flex-col border-b last:border-b-0 p-2 mt-2">
      <div className="flex items-center justify-between gap-2">
        <span className="font-mono text-xs truncate flex-1">{clusterId ?? run.nodeId}</span>
        <Button aria-label="Monitor settings" onClick={handleOpenSettings} size="sm" variant="ghost">
          <Settings size={16} />
        </Button>
        <Button onClick={handleStop} size="sm" variant="destructive">
          Stop
        </Button>
      </div>

      {startedAt != null && (
        <span className="text-xs text-destructive">
          Started by {startedBy ?? "an unknown user"} at {timeOf(startedAt)}. Running for: {formatDuration(Math.max(0, now - startedAt))}
        </span>
      )}
      {willStopAt != null && (
        <span className="text-xs text-gray-400">Stops by itself at {timeOf(willStopAt)}</span>
      )}
      {stoppedAt != null && stopReason === "maxRunMs" && (
        <span className="text-xs text-gray-400">Last run stopped at its maximum run time, at {timeOf(stoppedAt)}</span>
      )}
      {stoppedAt != null && stopReason !== "maxRunMs" && stoppedBy && (
        <span className="text-xs text-gray-400">Last stopped by {stoppedBy} at {timeOf(stoppedAt)}</span>
      )}
      {clusterId && nodeCount > 0 && (
        <span className="text-xs text-gray-400">Nodes: {nodeCount}</span>
      )}
    </li>
  )
}

/** The running shared MONITOR runs, with who started them and the last stop. */
export function MonitorWarningBanner() {
  const runs = useSelector(selectRunningMonitorConnections)
  const [expanded, setExpanded] = useState(true)
  const [now, setNow] = useState(Date.now())
  // Rendered conditionally, so each open remounts the modal for its target.
  const [settingsTarget, setSettingsTarget] = useState<SettingsTarget | null>(null)

  const hasContent = runs.length > 0

  // A clock for the "Running for" text. It changes no application state.
  useEffect(() => {
    if (!hasContent) return
    setNow(Date.now())
    const interval = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(interval)
  }, [hasContent])

  if (!hasContent) return null

  return (
    // z-20 keeps the banner above page content but below modal overlays
    // (z-30/z-40), so an open dialog dims it instead of it floating on top.
    <div className="fixed bottom-16 right-2 z-20 pointer-events-auto animate-in fade-in duration-300">
      {settingsTarget && (
        <HotKeysParamsModal
          clusterId={settingsTarget.clusterId}
          connectionId={settingsTarget.connectionId}
          onClose={() => setSettingsTarget(null)}
          open
        />
      )}
      {expanded ? (
        <section className="border border-destructive rounded-md shadow-xs w-84 max-h-58 flex flex-col overflow-hidden">
          <header className="flex items-center justify-between border-b bg-destructive text-white">
            <div className="flex items-center gap-2 ml-2">
              <AlertTriangle className="shrink-0" size={18} />
              <Typography variant="bodySm">
                MONITOR Active <span className="text-white">({runs.length})</span>
              </Typography>
            </div>
            <Button onClick={() => setExpanded(false)} size={"sm"} variant={"ghost"}>
              <Minimize2 size={16} />
            </Button>
          </header>

          <div className="flex-1 flex flex-col p-2 bg-white dark:bg-gray-800 overflow-y-auto min-h-0">
            <Typography variant="bodyXs">
              Running MONITOR may impact server performance. All users of a collector share one run.
            </Typography>
            <ul>
              {runs.map((run) => (
                <MonitorRow key={run.nodeId} now={now} onOpenSettings={setSettingsTarget} run={run} />
              ))}
            </ul>
          </div>
        </section>
      ) : (
        <Button
          className="w-10 h-10 bg-destructive hover:bg-destructive/70 text-white rounded-full shadow-xl animate-pulse"
          onClick={() => setExpanded(true)}
        >
          <AlertTriangle size={20} />
        </Button>
      )}
    </div>
  )
}
