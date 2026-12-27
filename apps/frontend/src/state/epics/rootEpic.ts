import { merge } from "rxjs"
import { wsConnectionEpic } from "./wsEpics"
import {
  connectionEpic,
  sendRequestEpic,
  persistCommandsEpic,
  setDataEpic,
  deleteConnectionEpic,
  updateConnectionDetailsEpic,
  autoReconnectEpic,
  autoResumeEpic,
  valkeyRetryEpic,
  getHotKeysEpic,
  getBigKeysEpic,
  getCommandLogsEpic,
  collectorAccessEpic,
  collectorSettingsEpic,
  getCpuUsageEpic,
  getMemoryUsageEpic,
  monitorEpic,
  metricsReadinessRetryEpic,
  clusterDataPollingEpic
} from "./valkeyEpics"
import { keyBrowserEpic } from "./keyBrowserEpic"
import { restoreRouteEpic } from "./restoreRouteEpic"
import { actionRejectedEpic, clearRecoveredRejectionsEpic } from "./actionRejectedEpic"
import type { Store } from "@reduxjs/toolkit"

export const registerEpics = (store: Store) => {
  merge(
    wsConnectionEpic(store),
    connectionEpic(store),
    autoReconnectEpic(store),
    autoResumeEpic(store),
    valkeyRetryEpic(store),
    deleteConnectionEpic(),
    updateConnectionDetailsEpic(store),
    sendRequestEpic(store),
    persistCommandsEpic(store),
    setDataEpic(store),
    getHotKeysEpic(),
    getBigKeysEpic(),
    getCommandLogsEpic(),
    collectorAccessEpic(),
    collectorSettingsEpic(),
    keyBrowserEpic(store),
    getCpuUsageEpic(),
    getMemoryUsageEpic(),
    monitorEpic(),
    metricsReadinessRetryEpic(store),
    clusterDataPollingEpic(),
    restoreRouteEpic(store),
    actionRejectedEpic(),
    clearRecoveredRejectionsEpic(store),
  ).subscribe({
    error: (err) => console.error("Epic error:", err),
  })
}
