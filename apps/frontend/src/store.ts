import { configureStore } from "@reduxjs/toolkit"
import { VALKEY } from "@common/src/constants.ts"
import { rxjsMiddleware } from "./state/middleware/rxjsMiddleware/rxjsMiddleware"
import { registerEpics } from "./state/epics/rootEpic"
import { purgeUnencryptedPasswords } from "./state/purgeUnencryptedPasswords"
import wsConnectionReducer from "@/state/wsconnection/wsConnectionSlice"
import valkeyConnectionReducer from "@/state/valkey-features/connection/connectionSlice.ts"
import clusterReducer from "@/state/valkey-features/cluster/clusterSlice"
import valkeyCommandReducer from "@/state/valkey-features/command/commandSlice.ts"
import valkeyInfoReducer from "@/state/valkey-features/info/infoSlice.ts"
import keyBrowserReducer from "@/state/valkey-features/keys/keyBrowserSlice.ts"
import hotKeysReducer from "@/state/valkey-features/hotkeys/hotKeysSlice.ts"
import bigKeysReducer from "@/state/valkey-features/bigkeys/bigKeysSlice.ts"
import commandLogsReducer from "@/state/valkey-features/commandlogs/commandLogsSlice"
import configReducer from "@/state/valkey-features/config/configSlice"
import cpuReducer from "@/state/valkey-features/cpu/cpuSlice.ts"
import memoryReducer from "@/state/valkey-features/memory/memorySlice.ts"
import monitorReducer from "@/state/valkey-features/monitor/monitorSlice.ts"
import topologyReducer from "@/state/valkey-features/topology/topologySlice.ts"
import actionRejectedReducer from "@/state/valkey-features/errors/actionRejectedSlice.ts"
import collectorAccessReducer from "@/state/valkey-features/collectorAccess/collectorAccessSlice.ts"

export const store = configureStore({
  reducer: {
    websocket: wsConnectionReducer,
    [VALKEY.CONNECTION.name]: valkeyConnectionReducer,
    [VALKEY.COMMAND.name]: valkeyCommandReducer,
    [VALKEY.STATS.name]: valkeyInfoReducer,
    [VALKEY.KEYS.name]: keyBrowserReducer,
    [VALKEY.CLUSTER.name]: clusterReducer,
    [VALKEY.HOTKEYS.name]: hotKeysReducer,
    [VALKEY.BIGKEYS.name]: bigKeysReducer,
    [VALKEY.COMMANDLOGS.name]: commandLogsReducer,
    [VALKEY.CONFIG.name]: configReducer,
    [VALKEY.CPU.name]: cpuReducer,
    [VALKEY.MEMORY.name]: memoryReducer,
    [VALKEY.MONITOR.name]: monitorReducer,
    [VALKEY.TOPOLOGY.name]: topologyReducer,
    [VALKEY.ERROR.name]: actionRejectedReducer,
    [VALKEY.COLLECTOR_ACCESS.name]: collectorAccessReducer,
  },
  middleware: (getDefaultMiddleware) => {
    return getDefaultMiddleware({
      thunk: false,
    }).concat(rxjsMiddleware)
  },
  devTools: true,
})

registerEpics(store)
void purgeUnencryptedPasswords(store)

export type RootState = ReturnType<typeof store.getState>
export type AppDispatch = typeof store.dispatch
