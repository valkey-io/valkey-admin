import { useState } from "react"
import { AlertCircle, Flame } from "lucide-react"
import * as R from "ramda"
import { EmptyState } from "../../ui/empty-state"
import { LoadingState } from "../../ui/loading-state"
import { Typography } from "../../ui/typography"
import { type SortOrder } from "../../ui/sortable-table-header"
import { HotKeysHeatmapModal } from "./hot-keys-heatmap"
import { MonitorNotRunningBanner, NodeErrorsBanner, SizeUnavailableBanner } from "./hot-keys-banners"
import { HotKeysToolbar } from "./hot-keys-toolbar"
import { HotKeysTable } from "./hot-keys-table"
import type { HotKeyEntry } from "@common/src/hotkeys"

interface HotKeysProps {
  data: HotKeyEntry[] | null
  errorMessage: string | null
  status?: string
  monitorRunning?: boolean
  monitorError?: string | null
  nodeErrors?: { nodeId: string; error: string }[]
  isCluster?: boolean
  onKeyClick?: (keyName: string) => void
  onStartMonitoring?: () => void
  selectedKey?: string | null
  isHotSlots?: boolean
  /** Why the keys have no size and no TTL (MONITOR in a database that the collector does not scan). */
  sizeUnavailable?: string
}

export function HotKeys({
  data, errorMessage, status, monitorRunning, monitorError, nodeErrors,
  isCluster, onKeyClick, onStartMonitoring, selectedKey, isHotSlots, sizeUnavailable,
}: HotKeysProps) {
  const [sortOrder, setSortOrder] = useState<SortOrder>("desc")
  const [searchQuery, setSearchQuery] = useState("")
  const [selectedNode, setSelectedNode] = useState("all")
  const [countMin, setCountMin] = useState<number | null>(null)
  const [countMax, setCountMax] = useState<number | null>(null)
  const [isHeatmapOpen, setIsHeatmapOpen] = useState(false)

  if (status === "Pending") return <LoadingState message="Loading hot keys..." />

  const sorted = R.sort<HotKeyEntry>(
    (sortOrder === "asc" ? R.ascend : R.descend)(R.nth(1) as (t: HotKeyEntry) => number),
    R.defaultTo([], data),
  )

  const uniqueNodes = Array.from(
    new Set(sorted.map(([, , , , nodeId]) => nodeId).filter(Boolean)),
  ) as string[]

  const dataMin = sorted.length > 0 ? Math.min(...sorted.map(([, count]) => count)) : 0
  const dataMax = sorted.length > 0 ? Math.max(...sorted.map(([, count]) => count)) : 0
  const isCountFiltered = countMin !== null || countMax !== null

  const filtered = sorted.filter(([keyName, count, , , nodeId]) => {
    const matchesSearch = !searchQuery || keyName.toLowerCase().includes(searchQuery.toLowerCase())
    const matchesNode = selectedNode === "all" || nodeId === selectedNode
    const matchesMin = countMin === null || count >= countMin
    const matchesMax = countMax === null || count <= countMax
    return matchesSearch && matchesNode && matchesMin && matchesMax
  })

  const banners = (
    <>
      {!monitorRunning && onStartMonitoring && (
        <MonitorNotRunningBanner error={monitorError} />
      )}
      {nodeErrors && nodeErrors.length > 0 && (
        <NodeErrorsBanner nodeErrors={nodeErrors} />
      )}
      {sizeUnavailable && <SizeUnavailableBanner reason={sizeUnavailable} />}
    </>
  )

  if (sorted.length === 0) {
    return (
      <>
        {banners}
        <EmptyState
          action={
            errorMessage && (
              <div className="mt-2 p-3 bg-red-50 dark:bg-red-900/20 rounded-md flex items-center gap-2">
                <AlertCircle className="w-4 h-4 text-red-500 shrink-0" />
                <Typography variant="bodySm">{errorMessage}</Typography>
              </div>
            )
          }
          icon={<Flame size={48} />}
          title="No Hot Keys Found"
        />
      </>
    )
  }

  return (
    <div className="flex flex-col h-full overflow-hidden">
      {banners}
      <HotKeysHeatmapModal
        data={sorted}
        failedNodeCount={nodeErrors?.length ?? 0}
        onClose={() => setIsHeatmapOpen(false)}
        onKeyClick={onKeyClick}
        open={isHeatmapOpen}
        showSlots={!!isHotSlots && sorted.some(([, , , , , slotId]) => slotId !== undefined)}
      />
      <HotKeysToolbar
        countMax={countMax}
        countMin={countMin}
        dataMax={dataMax}
        dataMin={dataMin}
        isCluster={isCluster}
        nodes={uniqueNodes}
        onCountMaxChange={setCountMax}
        onCountMinChange={setCountMin}
        onHeatmapOpen={() => setIsHeatmapOpen(true)}
        onNodeSelect={setSelectedNode}
        onSearchChange={setSearchQuery}
        onSearchClear={() => setSearchQuery("")}
        searchQuery={searchQuery}
        selectedNode={selectedNode}
      />
      <div className="flex-1 min-h-0">
        <HotKeysTable
          dataMax={dataMax}
          dataMin={dataMin}
          isCountFiltered={isCountFiltered}
          isHotSlots={isHotSlots}
          onKeyClick={onKeyClick}
          onToggleSort={() => setSortOrder((prev) => (prev === "asc" ? "desc" : "asc"))}
          parsedCountMax={countMax}
          parsedCountMin={countMin}
          rows={filtered}
          searchQuery={searchQuery}
          selectedKey={selectedKey}
          selectedNode={selectedNode}
          sortOrder={sortOrder}
        />
      </div>
    </div>
  )
}
