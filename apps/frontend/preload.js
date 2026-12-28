// eslint-disable-next-line @typescript-eslint/no-require-imports
const { contextBridge, ipcRenderer } = require("electron")

// The main process passes the per-launch WebSocket token and bound endpoint via additionalArguments.
const readRuntimeArg = (prefix) => {
  const arg = process.argv.find((item) => item.startsWith(prefix))
  return arg ? arg.slice(prefix.length) : ""
}
const wsToken = readRuntimeArg("--valkey-admin-ws-token=")
const wsHost = readRuntimeArg("--valkey-admin-ws-host=") || "127.0.0.1"
const parsedPort = Number(readRuntimeArg("--valkey-admin-ws-port="))
const wsPort = Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : 8080

contextBridge.exposeInMainWorld("valkeyAdminRuntime", {
  wsToken,
  wsHost,
  wsPort,
})

contextBridge.exposeInMainWorld("secureStorage", {
  encrypt: (password) => ipcRenderer.invoke("secure-storage:encrypt", password),
  decrypt: (encrypted) => ipcRenderer.invoke("secure-storage:decrypt", encrypted),
  isEncryptionAvailable: () => ipcRenderer.invoke("secure-storage:is-encryption-available"),
})

contextBridge.exposeInMainWorld("electronNavigation", {
  onNavigate: (callback) => {
    ipcRenderer.on("navigate", (_event, route) => callback(route))
  },
})
