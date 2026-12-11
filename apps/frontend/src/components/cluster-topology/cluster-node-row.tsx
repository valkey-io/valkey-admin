import { LayoutDashboard, Terminal, PowerIcon, Loader2, Server } from "lucide-react"
import { useNavigate, useParams } from "react-router"
import { useSelector } from "react-redux"
import { CONNECTED, CONNECTING, ERROR } from "@common/src/constants.ts"
import { calculateHitRatio } from "@common/src/cache-hit-ratio.ts"
import { formatBytes } from "@common/src/bytes-conversion.ts"
import { TooltipProvider } from "@radix-ui/react-tooltip"
import { getNodeHealthStatus } from "./node-health"
import { Badge } from "../ui/badge"
import { CustomTooltip } from "../ui/tooltip"
import { Button } from "../ui/button"
import { Typography } from "../ui/typography"
import { HighlightSearchMatch } from "../ui/highlight-search-match"
import { formatRate, formatPercent } from "./node-metrics"
import type { ParsedNodeInfo, NodeUtilization, NodeRole } from "@/state/valkey-features/cluster/clusterSlice"
import { getNodeUtilizationLevel, hasMemoryLimit, type UtilizationLevel } from "@/state/valkey-features/cluster/clusterUtilization"
import { selectStatus } from "@/state/valkey-features/connection/connectionSelectors"
import { cn } from "@/lib/utils"

const UTILIZATION_BADGE: Record<UtilizationLevel, { label: string, variant: "secondary" | "success" | "destructive" }> = {
  low: { label: "Low", variant: "secondary" },
  normal: { label: "Normal", variant: "success" },
  high: { label: "High", variant: "destructive" },
}

interface ClusterNodeRowProps {
  host: string
  port: number
  role: NodeRole
  /** The topology key of the node. For a primary, it is the nodeId of its node pages. */
  dataKey: string
  nodeData?: ParsedNodeInfo
  utilization?: NodeUtilization
  clusterId: string
  highlight?: string
  isGroupEnd?: boolean
}

export function ClusterNodeRow({
  host,
  port,
  role,
  dataKey,
  nodeData,
  utilization,
  clusterId,
  highlight = "",
  isGroupEnd = true,
}: ClusterNodeRowProps) {
  const navigate = useNavigate()
  // `id` is the cluster connection. Node pages use its client.
  const { id: connectionId } = useParams<{ id: string }>()
  const connectionStatus = useSelector(selectStatus(connectionId!))
  const isConnected = connectionStatus === CONNECTED
  const isConnecting = connectionStatus === CONNECTING
  const isError = connectionStatus === ERROR
  const nodePage = (page: "dashboard" | "sendcommand") => `/${clusterId}/${connectionId}/nodes/${dataKey}/${page}`

  const hasLimit = hasMemoryLimit(utilization)
  const memoryLabel = utilization
    ? `${nodeData?.used_memory_human ?? "—"} / ${hasLimit && utilization.memory_limit_bytes ? formatBytes(utilization.memory_limit_bytes) : "∞"}`
    : "—"
  const isHostMemoryBasis = utilization?.memory_basis === "total_system_memory"
  const utilizationLevel = getNodeUtilizationLevel(utilization)
  const isFlagged = role === "primary" && utilizationLevel === "high"

  const memoryTooltip = hasLimit
    ? `${formatPercent(utilization?.memory_utilization_percent)} of configured maxmemory`
    : isHostMemoryBasis
      ? `${formatPercent(utilization?.memory_utilization_percent)} of host RAM — no maxmemory set, not counted`
      : "no maxmemory set, not counted"
  const utilizationTooltip = `Memory: ${memoryTooltip} · CPU: ${formatPercent(utilization?.cpu_utilization_percent)}`

  const hitRatio = nodeData
    ? calculateHitRatio(Number(nodeData.keyspace_hits) || 0, Number(nodeData.keyspace_misses) || 0)
    : "—"

  const nodeHealth = getNodeHealthStatus({
    isConnected,
    isConnecting,
    isError,
    hasNodeData: Boolean(nodeData),
  })
  return (
    <tr
      className={cn(
        "group transition-all duration-200",
        isFlagged ? "bg-destructive/10 hover:bg-destructive/15" : "hover:bg-gray-50 dark:hover:bg-neutral-800/50",
        isGroupEnd ? "border-b dark:border-tw-dark-border" : "border-b border-gray-100 dark:border-neutral-800/50",
      )}
    >
      <td className="px-4 py-3 w-10">
        {role === "primary" && <Server className="text-primary" size={16} />}
      </td>
      <td className="px-4 py-3">
        <div className="flex items-center gap-3 min-w-0">
          <div className="flex flex-col gap-1 min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <Typography variant={role === "primary" ? "label" : "bodySm"}  >
                <HighlightSearchMatch query={highlight} text={`${host}:${port}`} />
              </Typography>
              <Badge className="text-[10px] px-2 py-0" variant={role === "primary" ? "default" : "secondary"}>
                {role === "primary" ? "PRIMARY" : "REPLICA"}
              </Badge>
            </div>
          </div>
        </div>
      </td>
      <td className="px-4 py-3 w-[10%] text-center">
        {role === "primary" && utilizationLevel && (
          <TooltipProvider>
            <CustomTooltip content={utilizationTooltip}>
              <Badge
                className={cn("text-[10px] px-2 py-0", !hasLimit && "border-dashed")}
                variant={UTILIZATION_BADGE[utilizationLevel].variant}
              >
                {UTILIZATION_BADGE[utilizationLevel].label}
              </Badge>
            </CustomTooltip>
          </TooltipProvider>
        )}
      </td>
      <td className="px-2 py-3 w-[10%]">
        {role === "primary" && (
          <Typography variant="bodyXs">
            {memoryLabel}
          </Typography>
        )}
      </td>
      <td className="px-4 py-3 w-[8%] text-center">
        {role === "primary" && (
          <Typography variant="bodyXs">
            {formatPercent(utilization?.cpu_utilization_percent)}
          </Typography>
        )}
      </td>
      <td className="px-4 py-3 w-[10%] text-center">
        {role === "primary" && (
          <Typography variant="bodyXs">
            {nodeData?.instantaneous_ops_per_sec ? formatRate(Number(nodeData.instantaneous_ops_per_sec)) : "—"}
          </Typography>
        )}
      </td>
      <td className="px-4 py-3 w-[10%] text-center">
        {role === "primary" && <Typography variant="bodyXs">{hitRatio}</Typography>}
      </td>
      <td className="px-4 py-3 w-[8%] text-center">
        {role === "primary" && <Typography variant="bodyXs">{nodeData?.connected_clients ?? "—"}</Typography>}
      </td>
      <td className="px-4 py-3 w-[14%]">
        {role === "primary" && (
          <TooltipProvider>
            <div className="flex items-center justify-center gap-2">
              <CustomTooltip content={nodeHealth.label}>
                {isConnecting ? (
                  <Loader2
                    className="animate-spin text-yellow-500"
                    size={21}
                  />
                ) : (
                  <PowerIcon
                    aria-label={nodeHealth.label}
                    className={cn(
                      "rounded-full p-0.5 border-2",
                      nodeHealth.color === "green" && "text-green-500 border-green-500",
                      nodeHealth.color === "red" && "text-red-500 border-red-500",
                      nodeHealth.color === "yellow" && "text-yellow-500 border-yellow-500",
                    )}
                    size={21}
                  />
                )}
              </CustomTooltip>
              <CustomTooltip content="Dashboard">
                <Button
                  aria-label="Dashboard"
                  className="h-8 w-8 p-0"
                  disabled={!isConnected}
                  onClick={() => navigate(nodePage("dashboard"))}
                  size="sm"
                  variant="ghost"
                >
                  <LayoutDashboard size={16} />
                </Button>
              </CustomTooltip>
              <CustomTooltip content="Command">
                <Button
                  aria-label="Command"
                  className="h-8 w-8 p-0"
                  disabled={!isConnected}
                  onClick={() => navigate(nodePage("sendcommand"))}
                  size="sm"
                  variant="ghost"
                >
                  <Terminal size={16} />
                </Button>
              </CustomTooltip>
            </div>
          </TooltipProvider>
        )}
      </td>
    </tr>
  )
}
