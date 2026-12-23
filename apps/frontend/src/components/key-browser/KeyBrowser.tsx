import { useEffect, useState } from "react"
import { useSelector } from "react-redux"
import * as R from "ramda"
import { useParams } from "react-router"
import { TooltipProvider } from "@radix-ui/react-tooltip"
import { formatBytes } from "@common/src/bytes-conversion"
import { calculateTotalMemoryUsage } from "@common/src/memory-usage-calculation"
import {
  KeyRound,
  RefreshCw,
  ListFilter,
  ChartPie
} from "lucide-react"
import { truncateText } from "@common/src/truncate-text"
import { toScanPattern } from "@common/src/scan-pattern"
import { AppHeader } from "../ui/app-header"
import { ChartModal } from "../ui/chart-modal"
import DonutChart from "../ui/donut-chart"
import AddNewKey from "./add-key"
import { DiscardChangesDialog } from "./DiscardChangesDialog"
import KeyDetails from "./key-details/key-details"
import { KeyTree } from "./key-tree"
import { Button } from "../ui/button"
import { Select } from "../ui/select"
import { StatCard } from "../ui/stat-card"
import { SearchInput } from "../ui/search-input"
import RouteContainer from "../ui/route-container"
import { TooltipIcon } from "../ui/tooltip-icon"
import { Typography } from "../ui/typography"
import { SplitPanel } from "../ui/split-panel"
import { Panel } from "../ui/panel"
import { useAppDispatch } from "@/hooks/hooks"
import {
  selectKeys,
  selectLoading,
  selectError,
  selectTotalKeys
} from "@/state/valkey-features/keys/keyBrowserSelectors"
import {
  getKeysRequested,
  getKeyTypeRequested
} from "@/state/valkey-features/keys/keyBrowserSlice"
import { selectClusterAlias } from "@/state/valkey-features/connection/connectionSelectors"

interface KeyInfo {
  name: string;
  type: string;
  ttl: number;
  size: number;
  collectionSize?: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  elements?: any;
}

export function KeyBrowser() {
  const { id, clusterId } = useParams()
  const dispatch = useAppDispatch()
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const [hasUnsavedChanges, setHasUnsavedChanges] = useState(false)
  const [pendingKey, setPendingKey] = useState<string | null>(null)
  const [isAddKeyOpen, setIsAddKeyOpen] = useState(false)
  const [isDistributionOpen, setIsDistributionOpen] = useState(false)
  const [searchPattern, setSearchPattern] = useState("")
  const [selectedType, setSelectedType] = useState<string>("all")
  const clusterAlias = useSelector(selectClusterAlias(id!))
  const keyTypes = [
    { value: "all", label: "All Key Types" },
    { value: "string", label: "String" },
    { value: "hash", label: "Hash" },
    { value: "list", label: "List" },
    { value: "set", label: "Set" },
    { value: "zset", label: "Zset" },
    { value: "stream", label: "Stream" },
    { value: "rejson-rl", label: "JSON" },
  ]

  const handleSearch = (e: React.FormEvent) => {
    e.preventDefault()
    if (id) {
      dispatch(getKeysRequested({
        connectionId: id,
        pattern: toScanPattern(searchPattern),
      }))
    }
  }

  const handleClearSearch = () => {
    setSearchPattern("")
    if (id) {
      dispatch(getKeysRequested({
        connectionId: id,
        pattern: "*",
      }))
    }
  }

  const handleAddKeyModal = () => {
    setIsAddKeyOpen(!isAddKeyOpen)
  }

  const keys: KeyInfo[] = useSelector(selectKeys(id!))
  const loading = useSelector(selectLoading(id!))
  const error = useSelector(selectError(id!))
  const totalKeys = useSelector(selectTotalKeys(id!))

  useEffect(() => {
    if (id) {
      dispatch(getKeysRequested({ connectionId: id! }))
    }
  }, [id, dispatch])

  useEffect(() => {
    if (!hasUnsavedChanges) return
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault()
    }
    window.addEventListener("beforeunload", handleBeforeUnload)
    return () => window.removeEventListener("beforeunload", handleBeforeUnload)
  }, [hasUnsavedChanges])

  const handleRefresh = () => {
    dispatch(getKeysRequested({ connectionId: id! }))
  }

  const selectKey = (keyName: string) => {
    setSelectedKey(keyName)

    const keyInfo = keys.find((k) => k.name === keyName)
    if (R.isNotEmpty(keyInfo) && !keyInfo!.type) {
      dispatch(getKeyTypeRequested({ connectionId: id!, key: keyName }))
    }
  }

  const handleKeyClick = (keyName: string) => {
    if (loading || keyName === selectedKey) return
    if (hasUnsavedChanges) {
      setPendingKey(keyName)
      return
    }
    selectKey(keyName)
  }

  const handleDiscardPendingKey = () => {
    if (pendingKey === null) return
    const nextKey = pendingKey
    setPendingKey(null)
    setHasUnsavedChanges(false)
    selectKey(nextKey)
  }

  const handleKeepEditing = () => {
    setPendingKey(null)
  }

  // Get selected key info from the keys data
  const selectedKeyInfo = selectedKey
    ? keys.find((k) => k.name === selectedKey)
    : null

  // Calculate total memory usage
  const totalMemoryUsage = calculateTotalMemoryUsage(keys)

  const filteredKeys = selectedType === "all"
    ? keys
    : keys.filter((key) => key.type.toLowerCase() === selectedType.toLowerCase())

  return (
    <RouteContainer title="Key Browser">
      <AppHeader
        description={
          <>
            Add, View and Edit keys of{" "}
            {clusterId ? (
              <>
                cluster{" "} <span className="font-semibold text-primary">{truncateText(clusterAlias || clusterId!)}</span>
              </>
            ) : (
              <>instance <span className="font-semibold text-primary">{truncateText(id!)}</span></>
            )}
          </>
        }
        icon={<KeyRound size={20} />}
        title="Key Browser"
      />

      {error && (
        <Typography className="ml-2" variant="bodySm">
          Error loading keys: {error}
        </Typography>
      )}

      {/* Total Keys and Key Stats */}
      <TooltipProvider>
        <div className="flex justify-between gap-4">
          <StatCard
            className="flex-1"
            label="Total Keys"
            tooltip={
              <TooltipIcon description={`Total number of keys in the ${clusterId ? "cluster" : "instance"} "DBSIZE"`} size={14} />
            }
            value={totalKeys}
          />
          <StatCard
            className="flex-1"
            label="Memory Usage"
            tooltip={
              <TooltipIcon description="Memory used by keys sampled" size={14} />
            }
            value={formatBytes(totalMemoryUsage)}
          />
        </div>
      </TooltipProvider>
      {/* Search and Refresh */}
      <div className="flex items-center w-full gap-2">
        <Select
          className="w-48"
          disabled={loading}
          icon={<ListFilter size={16} />}
          onChange={(e) => setSelectedType(e.target.value)}
          value={selectedType}
        >
          {keyTypes.map((type) => (
            <option key={type.value} value={type.value}>
              {type.label}
            </option>
          ))}
        </Select>

        <Button
          className="font-normal"
          disabled={loading}
          onClick={() => setIsDistributionOpen(true)}
          type="button"
          variant={"outline"}
        >
          <ChartPie className="text-primary" /> Key Distribution Chart
        </Button>

        <form className="flex-1" onSubmit={handleSearch}>
          <SearchInput
            disabled={loading}
            onChange={(e) => setSearchPattern(e.target.value)}
            onClear={handleClearSearch}
            placeholder="Search keys (supports glob: * ? [ ])"
            value={searchPattern}
          />
        </form>

        <Button
          disabled={loading}
          onClick={handleAddKeyModal}
          type="button"
        >
          + Add Key
        </Button>

        <Button
          aria-label="Edit connection settings"
          disabled={loading}
          onClick={handleRefresh}
          size="icon"
          type="button"
        >
          <RefreshCw className={loading ? "animate-spin" : ""} />
        </Button>
      </div>

      {/* Add Key Modal */}
      {isAddKeyOpen && <AddNewKey onClose={handleAddKeyModal} />}

      {/* Key Type Distribution Modal */}
      <ChartModal
        onClose={() => setIsDistributionOpen(false)}
        open={isDistributionOpen}
        subtitle="Memory and count breakdown by key type"
        title="Key Type Distribution"
      >
        <DonutChart />
      </ChartModal>

      {/* Key Viewer */}
      <TooltipProvider>
        <SplitPanel
          left={
            <Panel
              emptyState={selectedType === "all" ? "No keys found" : `No ${selectedType} keys found`}
              isEmpty={filteredKeys.length === 0 && !loading}
              loading={loading}
            >
              <KeyTree
                keys={filteredKeys}
                loading={loading}
                onKeyClick={handleKeyClick}
                selectedKey={selectedKey}
              />
            </Panel>
          }
          right={
            <KeyDetails
              connectionId={id!}
              onDirtyChange={setHasUnsavedChanges}
              readOnly={false}
              selectedKey={selectedKey}
              selectedKeyInfo={selectedKeyInfo}
              setSelectedKey={setSelectedKey}
            />
          }
          rightClassName=""
        />
      </TooltipProvider>

      {pendingKey !== null && selectedKey && (
        <DiscardChangesDialog
          keyName={selectedKey}
          onDiscard={handleDiscardPendingKey}
          onKeepEditing={handleKeepEditing}
        />
      )}
    </RouteContainer>
  )
}
