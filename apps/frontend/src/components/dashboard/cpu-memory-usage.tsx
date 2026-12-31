import { useEffect, useState } from "react"
import { useSelector } from "react-redux"
import { useParams } from "react-router"
import { formatBytes } from "@common/src/bytes-conversion"
import { Search, Maximize2 } from "lucide-react"
import AreaChartComponent from "../ui/area-chart"
import { ChartTile } from "../ui/chart-tile"
import { ChartModal } from "../ui/chart-modal"
import { Input } from "../ui/input"
import { TimeRangePicker } from "../ui/time-range-picker"
import { Typography } from "../ui/typography"
import { CollectorAccessNotice } from "../ui/collector-access-notice"
import { cpuUsageRequested, selectCpuUsage, selectCpuUsageLoading } from "@/state/valkey-features/cpu/cpuSlice.ts"
import { useAppDispatch } from "@/hooks/hooks"
import { memoryUsageRequested, selectMemoryUsage, selectMemoryUsageLoading } from "@/state/valkey-features/memory/memorySlice"
import { timeRangeToMs, type TimeRange } from "@/utils/timeRange"
import { nodeDataKey } from "@/state/valkey-features/node-data-key"
import { selectFeatureAccess } from "@/state/valkey-features/collectorAccess/collectorAccessSlice"

type ChartType = "cpu" | { type: "memory"; key: string }

export default function CpuMemoryUsage() {
  const { id, clusterId, nodeId } = useParams()
  const dispatch = useAppDispatch()
  // A node dashboard shows the history of its own node only.
  const dataKey = nodeDataKey({ connectionId: id ?? "", clusterId, nodeId })
  const cpuUsageData = useSelector(selectCpuUsage(dataKey))
  const memoryUsageData = useSelector(selectMemoryUsage(dataKey))
  const cpuUsageLoading = useSelector(selectCpuUsageLoading(dataKey))
  const memoryUsageLoading = useSelector(selectMemoryUsageLoading(dataKey))
  // The history has its own feature on the dashboard page (the Dashboard opens the session).
  const historyAccess = useSelector(selectFeatureAccess({ connectionId: id, page: "nodeDashboard", nodeId, feature: "dashboard" }))
  const [cpuTimeRange, setCpuTimeRange] = useState<TimeRange>({ amount: 1, unit: "h" })
  const [memoryTimeRange, setMemoryTimeRange] = useState<TimeRange>({ amount: 1, unit: "h" })
  const [openChart, setOpenChart] = useState<ChartType | null>(null)
  const [searchQuery, setSearchQuery] = useState("")

  // for cpu
  useEffect(() => {
    if (id) {
      const node = clusterId && nodeId ? { clusterId, nodeId } : {}
      dispatch(cpuUsageRequested({ connectionId: id, ...node, timeRange: timeRangeToMs(cpuTimeRange) }))
    }
  }, [id, clusterId, nodeId, dispatch, cpuTimeRange])

  // for memory
  useEffect(() => {
    if (id) {
      const node = clusterId && nodeId ? { clusterId, nodeId } : {}
      dispatch(memoryUsageRequested({ connectionId: id, ...node, timeRange: timeRangeToMs(memoryTimeRange) }))
    }
  }, [id, clusterId, nodeId, dispatch, memoryTimeRange])

  const memoryMetrics = memoryUsageData ? Object.entries(memoryUsageData) : []

  // format metric name
  const formatMetricName = (key: string) => {
    const formatted = key
      .split("_")
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
      .join(" ")

    // Replace outdated terminology
    return formatted.replace(/\bSlave(s)?\b/g, "Replica$1")
  }

  // format metric unit
  const formatMetricUnit = (key: string) => {
    const k = key.toLowerCase()
    return k.includes("bytes") ? "(bytes)"
      : k.includes("percentage") ? "(%)"
        : k.includes("ratio") ? "(ratio)"
          : "count"
  }

  // format y-axis value
  const getValueFormatter = (key: string) => {
    if (key.toLowerCase().includes("bytes")) {
      return (value: number) => formatBytes(value)
    }
    return undefined
  }

  // filtering charts based on search
  const filteredCharts: Array<{ id: string; title: string; subtitle: string; chartType: ChartType }> = []

  // for cpu chart
  if ("cpu usage".includes(searchQuery.toLowerCase()) || searchQuery === "") {
    filteredCharts.push({
      id: "cpu",
      title: "CPU Usage Over Time",
      subtitle: "Real-time CPU utilization monitoring",
      chartType: "cpu",
    })
  }

  // for memory chart
  memoryMetrics.forEach(([key, metric]) => {
    const title = formatMetricName(key)
    if (
      title.toLowerCase().includes(searchQuery.toLowerCase()) ||
      metric?.description?.toLowerCase().includes(searchQuery.toLowerCase()) ||
      searchQuery === ""
    ) {
      filteredCharts.push({
        id: key,
        title,
        subtitle: metric?.description || "Memory usage monitoring",
        chartType: { type: "memory", key },
      })
    }
  })

  const openMemorySeries = openChart && typeof openChart === "object"
    ? memoryMetrics.find(([key]) => key === openChart.key)?.[1]?.series || []
    : []

  const hasNoData = (!cpuUsageData || cpuUsageData.length === 0) && memoryMetrics.length === 0

  if (historyAccess && historyAccess.state !== "allowed" && historyAccess.state !== "not-ready") {
    return (
      <section className="flex-1 border border-input rounded-md shadow-xs p-4 mt-4">
        <Typography variant="subheading">Metrics and Anomaly Detection</Typography>
        <CollectorAccessNotice access={historyAccess} className="mt-2 w-auto" />
      </section>
    )
  }

  return (
    <div className="flex-1 border border-input rounded-md shadow-xs p-4 mt-4">
      <div className="flex items-center justify-between mb-4">
        <div className="flex gap-1">
          <Typography variant="subheading">Metrics and Anomaly Detection</Typography>
          {!hasNoData &&
            <Typography className="flex items-center gap-1" variant="caption">
              (Click <Maximize2 size={12} /> to view chart)
            </Typography>
          }
        </div>
        <div className="relative w-1/3">
          <Search className="absolute left-3 top-1/2 transform -translate-y-1/2 text-gray-400 z-10" size={18} />
          <Input
            className="pl-10"
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search charts..."
            type="text"
            value={searchQuery}
          />
        </div>
      </div>

      {hasNoData ? (
        <div className="text-center py-12">
          <Typography variant="caption">
            CPU and memory usage data charts will appear here
          </Typography>
        </div>
      ) : filteredCharts.length === 0 ? (
        <div className="text-center py-12">
          <Typography variant="caption">
            No charts found matching "{searchQuery}"
          </Typography>
        </div>
      ) : (
        <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-4 gap-4">
          {filteredCharts.map((chart) => (
            <ChartTile
              chartData={
                chart.chartType === "cpu"
                  ? cpuUsageData || []
                  : memoryMetrics.find(([key]) => key === chart.id)?.[1]?.series || []
              }
              key={chart.id}
              onClick={() => setOpenChart(chart.chartType)}
              subtitle={chart.subtitle}
              title={chart.title}
            />
          ))}
        </div>
      )}

      {/* cpu chart in the modal */}
      {openChart === "cpu" && (
        <ChartModal
          action={
            <TimeRangePicker
              data={cpuUsageLoading ? undefined : cpuUsageData}
              onChange={setCpuTimeRange}
              value={cpuTimeRange}
            />
          }
          onClose={() => setOpenChart(null)}
          open={true}
          subtitle="Real-time CPU utilization monitoring"
          title="CPU Usage Over Time"
        >
          <AreaChartComponent
            color="var(--chart-1)"
            data={cpuUsageData}
            label="CPU Usage"
            loading={cpuUsageLoading}
            unit=" (%)"
          />
        </ChartModal>
      )}

      {/* memory charts in the modal */}
      {openChart && typeof openChart === "object" && openChart.type === "memory" && (
        <ChartModal
          action={
            <TimeRangePicker
              data={memoryUsageLoading ? undefined : openMemorySeries}
              onChange={setMemoryTimeRange}
              value={memoryTimeRange}
            />
          }
          onClose={() => setOpenChart(null)}
          open={true}
          subtitle={
            memoryMetrics.find(([key]) => key === openChart.key)?.[1]?.description ||
            "Memory usage monitoring"
          }
          title={formatMetricName(openChart.key)}
        >
          <AreaChartComponent
            data={openMemorySeries}
            label={formatMetricName(openChart.key)}
            loading={memoryUsageLoading}
            unit={formatMetricUnit(openChart.key)}
            valueFormatter={getValueFormatter(openChart.key)}
          />
        </ChartModal>
      )}
    </div>
  )
}
