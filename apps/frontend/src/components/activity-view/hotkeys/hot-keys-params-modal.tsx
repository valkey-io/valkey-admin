import { useEffect } from "react"
import { useSelector } from "react-redux"
import { AlertTriangle } from "lucide-react"
import { TooltipProvider } from "@radix-ui/react-tooltip"
import { MONITOR_ACTION } from "@common/src/constants"
import { toNodeId } from "@common/src/connection-id.ts"
import { formatDuration } from "@common/src/time-utils"
import { ChartModal } from "../../ui/chart-modal"
import { Button } from "../../ui/button"
import { Typography } from "../../ui/typography"
import { TooltipIcon } from "../../ui/tooltip-icon"
import type { ReactNode } from "react"
import { useAppDispatch } from "@/hooks/hooks"
import { collectorSettingsRequested, selectConfig } from "@/state/valkey-features/config/configSlice"
import { monitorRequested, selectMonitorRunning, selectClusterMonitorRunning } from "@/state/valkey-features/monitor/monitorSlice"

interface HotKeysConfigModalProps {
  open: boolean
  onClose: () => void
  // The connectionId of a connection that this tab opened. The server rejects
  // any other id. The monitor warning banner passes the connectionId of the
  // monitor reply.
  connectionId: string
  clusterId?: string
}

const seconds = (ms: number | undefined) => (ms === undefined ? "—" : `${(ms / 1000).toLocaleString()} s`)
const count = (n: number | undefined) => (n === undefined ? "—" : n.toLocaleString())
const duration = (ms: number | undefined) => (ms === undefined ? "—" : formatDuration(ms))

function SettingRow({ label, description, value }: { label: string; description: string; value: ReactNode }) {
  return (
    <div className="flex items-center justify-between">
      <dt className="flex items-center gap-2">
        <Typography variant="bodySm">{label}</Typography>
        <TooltipIcon description={description} size={16} />
      </dt>
      <dd>
        <Typography variant="bodySm">{value}</Typography>
      </dd>
    </div>
  )
}

/**
 * The MONITOR settings of the collector, read only, and the Start and Stop
 * buttons of the shared MONITOR run. The operator sets the values in the
 * collector file.
 */
export function HotKeysParamsModal({ open, onClose, connectionId, clusterId }: HotKeysConfigModalProps) {
  const dispatch = useAppDispatch()
  const targetId = clusterId ?? toNodeId(connectionId)
  const config = useSelector(selectConfig(targetId))
  const monitorRunning = useSelector(clusterId ? selectClusterMonitorRunning(clusterId) : selectMonitorRunning(targetId))
  const settings = config?.monitoring

  // The dialog asks for the settings each time it opens. The epic sends the request.
  useEffect(() => {
    if (open) dispatch(collectorSettingsRequested({ connectionId, ...(clusterId && { clusterId }) }))
  }, [open, connectionId, clusterId, dispatch])

  const handleStart = () => {
    dispatch(monitorRequested({ connectionId, clusterId, monitorAction: MONITOR_ACTION.START }))
    onClose()
  }

  const handleStop = () => {
    dispatch(monitorRequested({ connectionId, clusterId, monitorAction: MONITOR_ACTION.STOP }))
    onClose()
  }

  return (
    <ChartModal
      onClose={onClose}
      open={open}
      subtitle="Alternative method based on MONITOR command that enables capturing Hot Keys"
      title="Monitoring"
    >
      <TooltipProvider>
        <div className="flex flex-col gap-4">
          <div className="flex items-center gap-2 p-2 bg-primary/20 border border-primary/50 rounded">
            <AlertTriangle className="text-amber-600 shrink-0" size={18} />
            <Typography variant="bodySm">
              Running{" "}
              <Typography variant="code">MONITOR</Typography>{" "}
              can impact performance. We recommend testing with your workload before production use.
              {clusterId && (
                <>
                  {" "}For lower overhead in <Typography variant="code">Valkey 8.0+</Typography>,
                  consider using the Cluster Slot Stats approach by running{" "}
                  <Typography variant="code">CONFIG SET cluster-slot-stats-enabled yes</Typography>{" "}
                  and{" "}
                  <Typography variant="code">CONFIG SET maxmemory-policy allkeys-lfu</Typography>{" "}
                  on every node, then reconnect.
                </>
              )}
            </Typography>
          </div>

          <dl className="flex flex-col gap-3">
            <SettingRow
              description="Duration during which monitoring data is collected."
              label="Monitor Duration"
              value={seconds(settings?.monitoringDuration)}
            />
            <SettingRow
              description="Delay between consecutive monitoring cycles."
              label="Monitor Interval"
              value={seconds(settings?.monitoringInterval)}
            />
            <SettingRow
              description="Maximum number of commands captured during each monitoring cycle."
              label="Max Commands Per Run"
              value={count(settings?.maxCommandsPerRun)}
            />
            <SettingRow
              description={"Minimum number of times a key must be accessed during a monitoring cycle"
                + " to be considered hot. Keys accessed fewer times are filtered out."}
              label="Cutoff Frequency"
              value={count(settings?.cutoffFrequency)}
            />
            <SettingRow
              description="The collector stops the shared run this long after its start, also when no user stops it."
              label="Max Run Time"
              value={duration(settings?.maxRunMs)}
            />
          </dl>

          <Typography className="text-muted-foreground" variant="bodyXs">
            Set in the collector file by the operator.
            {config?.errorMessage && <> {config.errorMessage}</>}
          </Typography>

          <div className="flex justify-end mt-2 gap-2">
            <Button disabled={!monitorRunning} onClick={handleStop} size="sm" type="button" variant="ghost">
              Stop
            </Button>
            <Button disabled={monitorRunning} onClick={handleStart} size="sm" type="button" variant="default">
              {monitorRunning ? "Started" : "Start"}
            </Button>
          </div>
        </div>
      </TooltipProvider>
    </ChartModal>
  )
}
