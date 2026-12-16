import { useEffect, useState } from "react"
import { useSelector } from "react-redux"
import { Activity, Play, RefreshCcw, ScanSearch, Settings } from "lucide-react"
import { useParams } from "react-router"
import { COMMANDLOG_TYPE, PENDING } from "@common/src/constants"
import { truncateText } from "@common/src/truncate-text"
import { MONITOR_ACTION } from "@common/src/constants"
import { toNodeId } from "@common/src/connection-id.ts"
import { isLfuPolicy } from "@common/src/hotkeys.ts"
import { AppHeader } from "../ui/app-header"
import { TabGroup } from "../ui/tab-group"
import { ButtonGroup } from "../ui/button-group"
import { HotKeys } from "./hotkeys/hot-keys"
import { HotKeysParamsModal } from "./hotkeys/hot-keys-params-modal"
import { HotSlotsParamsModal } from "./hotkeys/hot-slots-params-modal"
import { BigKeys } from "./bigkeys/big-keys"
import { BigKeysParamsModal } from "./bigkeys/big-keys-params-modal"
import { CommandLogTable } from "./command-log-table"
import { CommandLogsParamsModal } from "./command-logs-params-modal"
import KeyDetails from "../key-browser/key-details/key-details"
import RouteContainer from "../ui/route-container"
import { Button } from "../ui/button"
import { Typography } from "../ui/typography"
import { CollectorAccessNotice } from "../ui/collector-access-notice"
import type { RootState } from "@/store"
import { commandLogsRequested, selectCommandLogs, selectCommandLogsNodeErrors } from "@/state/valkey-features/commandlogs/commandLogsSlice"
import { useAppDispatch } from "@/hooks/hooks"
import {
  hotKeysRequested, selectHotKeys, selectHotKeysStatus, selectHotKeysError,
  selectHotKeysNodeErrors, selectHotKeysLastCollectedAt
} from "@/state/valkey-features/hotkeys/hotKeysSlice"
import {
  bigKeysRequested, selectBigKeys, selectBigKeysStatus, selectBigKeysError,
  selectBigKeysNodeErrors, selectBigKeysScanned, selectBigKeysTotalKeys, selectBigKeysLastScannedAt
} from "@/state/valkey-features/bigkeys/bigKeysSlice"
import {
  monitorRequested,
  selectMonitorRunning,
  selectClusterMonitorRunning,
  selectMonitorError
} from "@/state/valkey-features/monitor/monitorSlice"
import { selectConnectionDetails, selectClusterAlias } from "@/state/valkey-features/connection/connectionSelectors"
import { getKeyTypeRequested } from "@/state/valkey-features/keys/keyBrowserSlice"
import { selectFeatureAccess } from "@/state/valkey-features/collectorAccess/collectorAccessSlice"
import { useCollectorAccess } from "@/hooks/useCollectorAccess"
import { selectKeys } from "@/state/valkey-features/keys/keyBrowserSelectors"

type TabType = "hot-keys" | "big-keys" | "command-logs"
type CommandLogSubTab = "slow" | "large-request" | "large-reply"

interface KeyInfo {
  name: string;
  type: string;
  ttl: number;
  size: number;
  collectionSize?: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  elements?: any;
}

export const ActivityView = () => {
  const dispatch = useAppDispatch()
  const { id, clusterId } = useParams()
  const [activeTab, setActiveTab] = useState<TabType>("hot-keys")
  const [commandLogSubTab, setCommandLogSubTab] = useState<CommandLogSubTab>("slow")
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const [configOpen, setConfigOpen] = useState(false)
  const [hotSlotsConfigOpen, setHotSlotsConfigOpen] = useState(false)
  const [hotKeysTopN, setHotKeysTopN] = useState(50)
  const [bigKeysConfigOpen, setBigKeysConfigOpen] = useState(false)
  // config values for big keys scan settings, which can be adjusted in the modal
  const [bigKeysScanLimit, setBigKeysScanLimit] = useState(10000)
  const [bigKeysTopN, setBigKeysTopN] = useState(50)
  const [commandLogsConfigOpen, setCommandLogsConfigOpen] = useState(false)
  const [commandLogsTopN, setCommandLogsTopN] = useState(100)

  // `targetId` keys node-level metrics state: `clusterId` for a cluster, else
  // the db-less `nodeId`. (Connection-scoped state below still uses `id`, the
  // db-suffixed connectionId.)
  const nodeId = toNodeId(id!)
  const targetId = clusterId ?? nodeId
  useCollectorAccess({ connectionId: id, clusterId, page: "activity" })
  const accessOf = (feature: string) => selectFeatureAccess({ connectionId: id, page: "activity", feature })
  const commandLogsAccess = useSelector(accessOf("commandLogs"))
  const bigKeysAccess = useSelector(accessOf("bigKeys"))
  const hotKeysSlotsAccess = useSelector(accessOf("hotKeysSlots"))
  const hotKeysMonitorAccess = useSelector(accessOf("hotKeysMonitor"))
  const monitorAccess = useSelector(accessOf("monitor"))
  const commandLogsSlowData = useSelector((state: RootState) => selectCommandLogs(targetId, COMMANDLOG_TYPE.SLOW)(state))
  const commandLogsLargeRequestData = useSelector((state: RootState) => selectCommandLogs(targetId, COMMANDLOG_TYPE.LARGE_REQUEST)(state))
  const commandLogsLargeReplyData = useSelector((state: RootState) => selectCommandLogs(targetId, COMMANDLOG_TYPE.LARGE_REPLY)(state))
  const commandLogsNodeErrors = useSelector((state: RootState) => selectCommandLogsNodeErrors(targetId)(state))
  const hotKeysData = useSelector((state: RootState) => selectHotKeys(targetId)(state))
  const hotKeysStatus = useSelector((state: RootState) => selectHotKeysStatus(targetId)(state))
  const hotKeysErrorMessage = useSelector((state: RootState) => selectHotKeysError(targetId)(state))
  const hotKeysNodeErrors = useSelector((state: RootState) => selectHotKeysNodeErrors(targetId)(state))
  const hotKeysLastCollectedAt = useSelector((state: RootState) => selectHotKeysLastCollectedAt(targetId)(state))
  const bigKeysData = useSelector((state: RootState) => selectBigKeys(targetId)(state))
  const bigKeysStatus = useSelector((state: RootState) => selectBigKeysStatus(targetId)(state))
  const bigKeysErrorMessage = useSelector((state: RootState) => selectBigKeysError(targetId)(state))
  const bigKeysNodeErrors = useSelector((state: RootState) => selectBigKeysNodeErrors(targetId)(state))
  const bigKeysScanned = useSelector((state: RootState) => selectBigKeysScanned(targetId)(state))
  const bigKeysTotalKeys = useSelector((state: RootState) => selectBigKeysTotalKeys(targetId)(state))
  const bigKeysLastScannedAt = useSelector((state: RootState) => selectBigKeysLastScannedAt(targetId)(state))
  const monitorRunning = useSelector((state: RootState) =>
    clusterId ? selectClusterMonitorRunning(clusterId)(state) : selectMonitorRunning(nodeId)(state),
  )
  const monitorError = useSelector(selectMonitorError(targetId))
  const connectionDetails = useSelector((state: RootState) => selectConnectionDetails(id!)(state))
  const clusterAlias = useSelector(selectClusterAlias(id!))
  const useHotSlots = isLfuPolicy(connectionDetails?.keyEvictionPolicy) && connectionDetails?.clusterSlotStatsEnabled
  const keys: KeyInfo[] = useSelector(selectKeys(id!))
  const hotKeysAccess = useHotSlots ? hotKeysSlotsAccess : hotKeysMonitorAccess
  // A notice for a feature that is not allowed. `not-ready` keeps the normal loading view.
  const blocked = (access: typeof commandLogsAccess) =>
    (access && access.state !== "allowed" && access.state !== "not-ready" ? access : undefined)

  useEffect(() => {
    if (id) {
      dispatch(monitorRequested({ connectionId: id!, clusterId, monitorAction: MONITOR_ACTION.STATUS }))
    }
  }, [id, clusterId, dispatch])

  useEffect(() => {
    if (id) {
      dispatch(hotKeysRequested({ connectionId: id, clusterId, count: hotKeysTopN }))
    }
  }, [monitorRunning, id, clusterId, hotKeysTopN, dispatch])

  useEffect(() => {
    if (id) {
      dispatch(commandLogsRequested({ connectionId: id, commandLogType: COMMANDLOG_TYPE.SLOW, clusterId, count: commandLogsTopN }))
      dispatch(commandLogsRequested({ connectionId: id, commandLogType: COMMANDLOG_TYPE.LARGE_REQUEST, clusterId, count: commandLogsTopN }))
      dispatch(commandLogsRequested({ connectionId: id, commandLogType: COMMANDLOG_TYPE.LARGE_REPLY, clusterId, count: commandLogsTopN }))
    }
  }, [id, clusterId, commandLogsTopN, dispatch])

  const refreshCommandLogs = () => {
    if (id) {
      dispatch(commandLogsRequested({ connectionId: id, commandLogType: COMMANDLOG_TYPE.SLOW, clusterId, count: commandLogsTopN }))
      dispatch(commandLogsRequested({ connectionId: id, commandLogType: COMMANDLOG_TYPE.LARGE_REQUEST, clusterId, count: commandLogsTopN }))
      dispatch(commandLogsRequested({ connectionId: id, commandLogType: COMMANDLOG_TYPE.LARGE_REPLY, clusterId, count: commandLogsTopN }))
    }
  }

  const refreshHotKeys = () => {
    if (id) {
      dispatch(hotKeysRequested({ connectionId: id, clusterId, count: hotKeysTopN }))
    }
  }

  // Big keys are scanned on demand - they get fetched when the tab is opened
  useEffect(() => {
    if (id && activeTab === "big-keys" && bigKeysStatus === undefined) {
      dispatch(bigKeysRequested({ connectionId: id, clusterId, scanLimit: bigKeysScanLimit, topN: bigKeysTopN }))
    }
  }, [activeTab, bigKeysStatus, id, clusterId, bigKeysScanLimit, bigKeysTopN, dispatch])

  const refreshBigKeys = () => {
    if (id) {
      dispatch(bigKeysRequested({ connectionId: id, clusterId, scanLimit: bigKeysScanLimit, topN: bigKeysTopN }))
    }
  }

  const scanBigKeys = ({ scanLimit, topN }: { scanLimit: number; topN: number }) => {
    setBigKeysScanLimit(scanLimit)
    setBigKeysTopN(topN)
    if (id) {
      dispatch(bigKeysRequested({ connectionId: id, clusterId, scanLimit, topN }))
    }
  }

  const getCurrentCommandLogData = () => {
    switch (commandLogSubTab) {
      case "slow":
        return commandLogsSlowData
      case "large-request":
        return commandLogsLargeRequestData
      case "large-reply":
        return commandLogsLargeReplyData
      default:
        return commandLogsSlowData
    }
  }

  const handleKeyClick = (keyName: string) => {
    setSelectedKey(keyName)

    const keyInfo = keys.find((k) => k.name === keyName)
    if (!keyInfo?.type) {
      dispatch(getKeyTypeRequested({ connectionId: id!, key: keyName }))
    }
  }

  const selectedKeyInfo = selectedKey
    ? keys.find((k) => k.name === selectedKey) ?? null
    : null

  // Big keys can exceed the readable size limit, so details are hot-keys only.
  const showKeyDetails = activeTab === "hot-keys" && !!selectedKey

  const tabs = [
    { id: "hot-keys" as TabType, label: "Hot Keys" },
    { id: "big-keys" as TabType, label: "Big Keys" },
    { id: "command-logs" as TabType, label: "Command Logs" },
  ]

  const commandLogSubTabs = [
    { value: "slow" as CommandLogSubTab, label: "Slow Logs" },
    { value: "large-request" as CommandLogSubTab, label: "Large Requests" },
    { value: "large-reply" as CommandLogSubTab, label: "Large Replies" },
  ]

  return (
    <RouteContainer title="Activity">
      <HotKeysParamsModal clusterId={clusterId} connectionId={id!} onClose={() => setConfigOpen(false)} open={configOpen} />
      <HotSlotsParamsModal
        onApply={({ topN }) => setHotKeysTopN(topN)}
        onClose={() => setHotSlotsConfigOpen(false)}
        open={hotSlotsConfigOpen}
        topN={hotKeysTopN}
      />
      <BigKeysParamsModal
        onClose={() => setBigKeysConfigOpen(false)}
        onScan={scanBigKeys}
        open={bigKeysConfigOpen}
        scanLimit={bigKeysScanLimit}
        topN={bigKeysTopN}
      />
      <CommandLogsParamsModal
        onApply={({ topN }) => setCommandLogsTopN(topN)}
        onClose={() => setCommandLogsConfigOpen(false)}
        open={commandLogsConfigOpen}
        topN={commandLogsTopN}
      />
      <AppHeader
        description={
          <>
            Monitor Hot Keys, Big Keys and Command Logs of{" "}
            {clusterId ? (
              <>
                cluster {" "} <span className="font-semibold text-primary">{truncateText(clusterAlias || clusterId!)}</span>
              </>
            ) : (
              <>instance <span className="font-semibold text-primary">{truncateText(id!)}</span></>
            )}
          </>
        }
        icon={<Activity size={20} />}
        title="Activity"
      />

      <div className="flex justify-between">
        {/* Tab Navigation */}
        <TabGroup activeTab={activeTab} onChange={setActiveTab} tabs={tabs} />

        {/* Hot Keys Refresh */}
        {activeTab === "hot-keys" && (
          <div className="flex items-center gap-3">
            {hotKeysLastCollectedAt && hotKeysData.length > 0 && (
              <Typography variant="bodyXs">
                {useHotSlots ? "Last Updated at" : "Last collected at"}: {new Date(hotKeysLastCollectedAt).toLocaleString()}
              </Typography>
            )}
            {useHotSlots && (
              <Button
                aria-label="Hot slots config"
                onClick={() => setHotSlotsConfigOpen(true)}
                size={"sm"}
                variant={"outline"}
              >
                <Settings className="hover:text-primary" size={15} />
              </Button>
            )}
            {!useHotSlots && (
              <Button
                disabled={monitorRunning || !!blocked(monitorAccess)}
                onClick={() => setConfigOpen(true)}
                size={"sm"}
                variant={"default"}
              >
                <Play size={15} />
                Start Monitor
              </Button>
            )}
            <Button
              onClick={refreshHotKeys}
              size={"sm"}
              variant={"outline"}
            >
              <RefreshCcw className="hover:text-primary" size={15} />
            </Button>
          </div>
        )}

        {/* Big Keys Refresh */}
        {activeTab === "big-keys" && (
          <div className="flex items-center gap-3">
            {bigKeysStatus === PENDING ? (
              <Typography variant="bodyXs">
                Scanning keys…
              </Typography>
            ) : (
              bigKeysScanned !== null && bigKeysTotalKeys !== null && (
                <Typography variant="bodyXs">
                  Scanned {bigKeysScanned.toLocaleString()} of {bigKeysTotalKeys.toLocaleString()} keys
                  {bigKeysData.length >= bigKeysTopN
                    ? ` | showing top ${bigKeysTopN}`
                    : ` | showing all ${bigKeysData.length}`}
                  {bigKeysLastScannedAt && bigKeysData.length > 0 &&
                    ` | Last scanned at: ${new Date(bigKeysLastScannedAt).toLocaleString()}`}
                </Typography>
              )
            )}
            <Button
              aria-label="Scan settings"
              disabled={bigKeysStatus === PENDING}
              onClick={() => setBigKeysConfigOpen(true)}
              size={"sm"}
              variant={"outline"}
            >
              <Settings className="hover:text-primary" size={15} />
            </Button>
            <Button
              disabled={bigKeysStatus === PENDING}
              onClick={refreshBigKeys}
              size={"sm"}
              variant={"default"}
            >
              <ScanSearch
                className={bigKeysStatus === PENDING ? "animate-pulse" : ""}
                size={15}
              />
              {bigKeysStatus === PENDING ? "Scanning…" : "Scan"}
            </Button>
          </div>
        )}

        {/* Command Log Sub-tabs and Refresh */}
        {activeTab === "command-logs" && (
          <div className="flex items-center gap-3">
            <ButtonGroup
              onChange={(value) => setCommandLogSubTab(value as CommandLogSubTab)}
              options={commandLogSubTabs}
              value={commandLogSubTab}
            />

            <Button
              aria-label="Command log config"
              onClick={() => setCommandLogsConfigOpen(true)}
              size={"sm"}
              variant={"outline"}
            >
              <Settings className="hover:text-primary" size={15} />
            </Button>

            <Button
              onClick={refreshCommandLogs}
              size={"sm"}
              variant={"outline"}
            >
              <RefreshCcw className="hover:text-primary" size={15} />
            </Button>
          </div>
        )}
      </div>

      {/* Tab Content */}
      {activeTab === "command-logs" && blocked(commandLogsAccess) ? (
        <CollectorAccessNotice access={blocked(commandLogsAccess)} />
      ) : activeTab === "big-keys" && blocked(bigKeysAccess) ? (
        <CollectorAccessNotice access={blocked(bigKeysAccess)} />
      ) : activeTab === "hot-keys" && blocked(hotKeysAccess) ? (
        <CollectorAccessNotice access={blocked(hotKeysAccess)} />
      ) : activeTab === "command-logs" ? (
        <div className="flex-1 h-full overflow-hidden border border-input rounded-md shadow-xs">
          <CommandLogTable
            data={getCurrentCommandLogData()}
            isCluster={!!clusterId}
            logType={commandLogSubTab}
            nodeErrors={commandLogsNodeErrors}
          />
        </div>
      ) : (
        <div className="flex flex-1 h-full overflow-hidden gap-2">
          {/* Keys List (hot keys or big keys) */}
          <div className={`${showKeyDetails ? "w-2/3" : "w-full"} h-full min-w-0 overflow-hidden`}>
            <div className="h-full border border-input rounded-md shadow-xs overflow-hidden">
              {activeTab === "hot-keys" ? (
                <HotKeys
                  data={hotKeysData}
                  errorMessage={hotKeysErrorMessage as string | null}
                  isCluster={!!clusterId}
                  isHotSlots={!!useHotSlots}
                  // Cluster errors are surfaced by NodeErrorsBanner; passing monitorError
                  // here would hide the start button in MonitorNotRunningBanner.
                  monitorError={clusterId ? null : monitorError}
                  monitorRunning={monitorRunning}
                  nodeErrors={hotKeysNodeErrors}
                  onKeyClick={handleKeyClick}
                  onStartMonitoring={useHotSlots ? undefined : () => setConfigOpen(true)}
                  selectedKey={selectedKey}
                  status={hotKeysStatus}
                />
              ) : (
                <BigKeys
                  data={bigKeysData}
                  errorMessage={bigKeysErrorMessage as string | null}
                  isCluster={!!clusterId}
                  nodeErrors={bigKeysNodeErrors}
                  status={bigKeysStatus as string | undefined}
                />
              )}
            </div>
          </div>
          {/* Key Details Panel (hot keys only; big keys can exceed the readable size limit) */}
          {showKeyDetails && (
            <div className="w-1/3 h-full min-w-0">
              <KeyDetails
                connectionId={id!}
                readOnly={true}
                selectedKey={selectedKey}
                selectedKeyInfo={selectedKeyInfo}
                setSelectedKey={setSelectedKey}
              />
            </div>
          )}
        </div>
      )}
    </RouteContainer>

  )
}
