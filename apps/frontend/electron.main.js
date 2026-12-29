/* eslint-disable @typescript-eslint/no-require-imports */
const { app, BrowserWindow, ipcMain, safeStorage, shell, powerMonitor, session } = require("electron")
const path = require("path")
const { fork } = require("child_process")
const crypto = require("crypto")
const { createApplicationMenu } = require("./menu")

let serverProcess
let wsReady = false
let wsHost = "127.0.0.1"
let wsPort = Number(process.env.PORT) || 8080
const ELECTRON = "Electron"
// Per-launch secret shared with the backend so only this app's renderer can open
// the WebSocket. Regenerated every launch; never persisted.
const wsToken = crypto.randomBytes(32).toString("hex")
function startServer() {
  if (app.isPackaged) {
    const serverPath = path.join(process.resourcesPath, "server-backend.cjs")
    console.log(`Starting backend server from: ${serverPath}`)
    serverProcess = fork(serverPath, [], {
      env: {
        ...process.env,
        DEPLOYMENT_MODE: ELECTRON,
        PORT: process.env.PORT ?? "0",
        SERVER_BIND_HOST: process.env.SERVER_BIND_HOST ?? "127.0.0.1",
        ELECTRON_WS_TOKEN: wsToken,
        PROCESS_RESOURCES_PATH: process.resourcesPath,
        DATA_DIR: path.join(app.getPath("userData"), "metrics-data"),
        // An operator can point to another collector file.
        VALKEY_ADMIN_COLLECTORS_FILE: process.env.VALKEY_ADMIN_COLLECTORS_FILE
          ?? path.join(app.getPath("userData"), "collectors.yml"),
      },
    })

    serverProcess.on("exit", (code) => {
      if (!wsReady) {
        console.error(`Backend server exited before WebSocket became ready (code ${code}); refusing to open window.`)
        app.quit()
      }
    })
    serverProcess.on("close", (code) => {
      console.log(`Backend server exited with code ${code}`)
    })
    serverProcess.on("error", (err) => {
      console.error(`Backend server error: ${err}`)
    })
  }
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1200,
    height: 800,
    icon: path.join(__dirname, "assets/img/logo-big.png"),
    minWidth: 1200,
    minHeight: 800,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, "preload.js"),
      // Hand the per-launch token and bound loopback endpoint to the preload.
      additionalArguments: [
        `--valkey-admin-ws-token=${wsToken}`,
        `--valkey-admin-ws-host=${wsHost}`,
        `--valkey-admin-ws-port=${wsPort}`,
      ],
    },
  })

  // Open external links in default browser
  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url)
    return { action: "deny" }
  })

  if (app.isPackaged) {
    win.loadFile(path.join(__dirname, "dist", "index.html"))
  } else {
    win.loadURL("http://localhost:5173")
    win.webContents.openDevTools()
  }
}

app.whenReady().then(() => {
  // Enforce Content Security Policy for the renderer
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const connectSrc = app.isPackaged
      ? `'self' ws://${wsHost}:${wsPort} http://${wsHost}:${wsPort}`
      : "'self' ws://127.0.0.1:* http://127.0.0.1:* ws://localhost:* http://localhost:*"
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        "Content-Security-Policy": [
          "default-src 'self'; script-src 'self'; " +
          "style-src 'self' 'unsafe-inline'; " +
          `connect-src ${connectSrc}; ` +
          "img-src 'self' data:; font-src 'self'; " +
          "object-src 'none'; base-uri 'self'; form-action 'self';",
        ],
      },
    })
  })

  createApplicationMenu()
  startServer()
  if (serverProcess) {
    serverProcess.on("message", (message) => {
      switch (message.type) {
        case "websocket-ready":
          wsReady = true
          if (typeof message.host === "string" && message.host) {
            wsHost = message.host
          }
          if (Number.isInteger(message.port) && message.port > 0 && message.port <= 65535) {
            wsPort = message.port
          }
          createWindow()
          break
        default:
          try {
            console.warn(`Received unknown server message: ${JSON.stringify(message)}`)
          } catch (e) {
            console.error(`Received unknown server message: ${message}. Error: `, e)
          }

      }
    })
  } else {
    createWindow()
  }
})

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit()
  }
})

app.on("before-quit", () => {
  cleanupAndExit()
})

app.on("activate", () => {
  if (serverProcess && !wsReady) return
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow()
  }
})

powerMonitor.on("suspend", () => {
  console.log("System suspending")
  serverProcess.send({
    type: "system-suspended",
  })
  
})

powerMonitor.on("resume", () => {
  console.log("System resumed")
  serverProcess.send({
    type: "system-resumed",
  })
})

ipcMain.handle("secure-storage:is-encryption-available", async () => safeStorage.isEncryptionAvailable())

ipcMain.handle("secure-storage:encrypt", async (event, password) => {
  if (!password) return { ok: true, value: "" }
  // Fail closed: never return the plaintext password when the OS has no secure
  // store, so the renderer can't persist an unprotected secret while implying it
  // is encrypted. The caller keeps the plaintext for the live connection and marks
  // it do-not-persist.
  if (!safeStorage.isEncryptionAvailable()) return { ok: false }
  return { ok: true, value: safeStorage.encryptString(password).toString("base64") }
})

ipcMain.handle("secure-storage:decrypt", async (event, encryptedBase64) => {
  if (!encryptedBase64 || !safeStorage.isEncryptionAvailable()) return encryptedBase64 || ""
  try {
    const encrypted = Buffer.from(encryptedBase64, "base64")
    return safeStorage.decryptString(encrypted)
  } catch {
    return encryptedBase64
  }
})

process.on("SIGINT", cleanupAndExit)
process.on("SIGTERM", cleanupAndExit)

function cleanupAndExit() {
  console.log("Cleaning up ...")
  if (serverProcess) serverProcess.kill()
}
