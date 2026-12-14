import express from "express"
import { ORCHESTRATOR_AUTH_KEY_ENV, ORCHESTRATOR_AUTH_WINDOW_ENV, resolveOrchestratorAuthWindowMs } from "valkey-common"
import { registerGcpTokenRefresh, unregisterGcpTokenRefresh } from "valkey-common"
import { getConfig } from "./config.js"
import * as Streamer from "./effects/ndjson-streamer.js"
import { ensurePrivateDir } from "./effects/ndjson-writer.js"
import { toDisplayKey } from "./utils/valkey-bytes.js"
import { setupCollectors, stopCollectors } from "./init-collectors.js"
import { getCommandLogs } from "./handlers/commandlog-handler.js"
import { getDashboardInfo } from "./handlers/info-handler.js"
import { updateConfigHandler } from "./handlers/update-config-handler.js"
import { monitorHandler, useMonitor } from "./handlers/monitor-handler.js"
import { calculateHotKeysFromHotSlots } from "./analyzers/calculate-hot-keys.js"
import { enrichHotKeys } from "./analyzers/enrich-hot-keys.js"
import cpuFold from "./analyzers/calculate-cpu-usage.js"
import memoryFold from "./analyzers/memory-metrics.js"
import { bigKeysQuerySchema, cpuQuerySchema, memoryQuerySchema, parseQuery } from "./api-schema.js"
import { sanitizeUrl } from "./utils/helpers.js"
import { readOrchestratorKey } from "./utils/orchestrator-auth.js"
import { registerAndPing } from "./utils/register.js"
import { runCollector } from "./collector-main.js"
import { setupNdjsonCleaner, stopNdjsonCleaner } from "./effects/ndjson-cleaner.js"
import { createValkeyClient, readCollectorEnv } from "./valkey-client.js"
import { scanBigKeys } from "./analyzers/scan-big-keys.js"
import { maybeStartOtel } from "./otel/exporter.js"
import { createLogger } from "./utils/logger.js"
import { installRequestAuth } from "./http-auth.js"

async function main() {
  const cfg = getConfig()
  await ensurePrivateDir(cfg.server.data_dir)
  if (process.env.DEBUG_METRICS === "1") {
    console.log("Metrics config loaded:", JSON.stringify({
      data_dir: cfg.server.data_dir,
      epics: cfg.epics?.map(({ name, poll_ms }) => ({ name, poll_ms })),
    }))
  }

  const client = await createValkeyClient(cfg)
  const ownNodeId = sanitizeUrl(`${process.env.VALKEY_HOST}-${process.env.VALKEY_PORT}`)

  // GCP OAuth2 tokens expire ~1h; rotate the connection password before then so
  // reconnects keep authenticating. AWS IAM refreshes natively inside Glide.
  if (process.env.VALKEY_AUTH_TYPE === "gcp-iam") {
    registerGcpTokenRefresh(
      client,
      "metrics",
      process.env.VALKEY_TLS === "true",
      process.env.VALKEY_VERIFY_CERT !== "false",
      process.env.VALKEY_CA_CERT_PATH,
    )
  }

  await setupNdjsonCleaner(cfg)
  const otel = maybeStartOtel({ cfg, env: process.env, nodeId: ownNodeId, log: createLogger("otel") })
  await setupCollectors(client, cfg, { onInfo: otel?.onInfo })

  const orchestratorKey = readOrchestratorKey()
  const app = express()
  // Every route except GET /health needs a signed request from the server.
  // `server` is assigned below, before the first request can arrive.
  installRequestAuth(app, {
    key: orchestratorKey,
    getPort: () => server.address().port,
    windowMs: resolveOrchestratorAuthWindowMs(process.env[ORCHESTRATOR_AUTH_WINDOW_ENV]),
    onReject: (reason) => console.warn(`Rejected collector request: ${reason}`),
  })

  // public API goes here:
  app.get("/health", (req, res) => res.json({ ok: true }))

  app.get("/memory", async (req, res) => {
    try {
      const { maxPoints, since, until } = parseQuery(memoryQuerySchema)(req.query)
      const series = await Streamer.memory({ ...memoryFold({ maxPoints, since, until }), since, until })
      res.json(series)
    } catch (e) {
      console.error(e)
      res.status(500).json({ error: e.message })
    }
  })

  app.get("/cpu", async (req, res) => {
    try {
      const { maxPoints, tolerance, since, until } = parseQuery(cpuQuerySchema)(req.query)
      const series = await Streamer.cpu({ ...cpuFold({ maxPoints, tolerance, since, until }), since, until })
      res.json(series)
    } catch (e) {
      res.status(500).json({ error: e.message })
    }
  })

  app.get("/info", async (req, res) => {
    try {
      const data = await getDashboardInfo(client)
      res.json(data)
    } catch (e) {
      console.error(e)
      res.status(500).json({ error: e.message })
    }
  })

  app.get("/big-keys", async (req, res) => {
    try {
      // scanLimit, topN and batchSize are optional - scanBigKeys applies the defaults
      const result = await scanBigKeys(client, parseQuery(bigKeysQuerySchema)(req.query))
      res.json({ ...result, nodeId: ownNodeId })
    } catch (e) {
      console.error(e)
      res.status(500).json({ error: e.message })
    }
  })

  app.get("/commandlog", (req, res) => getCommandLogs(req, res, ownNodeId))

  app.get("/slowlog_len", async (req, res) => {
    try {
      const rows = await Streamer.slowlog_len()
      res.json({ rows })
    } catch (e) {
      res.status(500).json({ error: e.message })
    }
  })

  app.get("/monitor", async (req, res) => {
    const result = await monitorHandler(req.query.action, getConfig())
    if (result.error) return res.status(500).json(result)
    return res.json(result)
  })

  app.get("/hot-keys", async (req, res) => {
    if (req.query.useHotSlots === "true") {
      const hotKeys = (await calculateHotKeysFromHotSlots(client, { count: Number(req.query.count) || 50 }).then(enrichHotKeys(client)))
        .map(([key, ...rest]) => [toDisplayKey(key), ...rest])
      return res.json({ hotKeys, nodeId: ownNodeId, lastCollectedAt: Date.now() })
    }
    else useMonitor(res, client, ownNodeId, Number(req.query.count) || 50)
  })

  app.post("/update-config", (req, res) => updateConfigHandler(req, res))

  app.post("/connection/close", async (req, res) => {
    try {
      const { connectionId } = req.body
      if (connectionId !== ownNodeId) {
        return res.status(400).json({
          ok: false,
          error: "Invalid connectionId",
        })
      }
      client.close()
      res.status(200).json({
        ok: true,
        connectionId,
      })
      setImmediate(shutdown)
    } catch (err) {
      return res.status(500).json({
        ok: false,
        err,
      })
    }
  })

  // Setting port to 0 means Express will dynamically find a port
  const port = Number(cfg.server.port || 0)
  const backendServerHost = process.env.SERVER_HOST || "localhost"
  const backendServerPort = process.env.SERVER_PORT || "8080"
  const metricsBindHost = process.env.METRICS_BIND_HOST ?? "127.0.0.1"
  const metricsAdvertiseHost = process.env.METRICS_ADVERTISE_HOST ?? process.env.METRICS_HOST ?? "127.0.0.1"
  let stopPing = () => {}
  const server = app.listen(port, metricsBindHost, async () => {
    const assignedPort = server.address().port
    const metricsAdvertisePort = Number(process.env.METRICS_ADVERTISE_PORT || assignedPort)
    const backendServerBase = `http://${backendServerHost}:${backendServerPort}`
    const metricsServerUri = `http://${metricsAdvertiseHost}:${metricsAdvertisePort}`

    // Without key material every request would be rejected, so fail once
    // loudly. Spawned collectors receive this from the orchestrator; an
    // externally managed collector needs it provisioned.
    if (!orchestratorKey) {
      console.error(
        `Missing ${ORCHESTRATOR_AUTH_KEY_ENV}: cannot authenticate to the Valkey Admin server. Shutting down.`,
      )
      shutdown()
      return
    }

    console.debug(`listening on http://${metricsBindHost}:${assignedPort}`)
    stopPing = await registerAndPing({
      key: orchestratorKey,
      subject: ownNodeId,
      metricsServerUri,
      serverBase: backendServerBase,
      pingIntervalMs: cfg.backend.ping_interval,
      onGiveUp: shutdown,
    })
  })

  const shutdown = async () => {
    console.debug("shutting down")
    try {
      stopPing()
      await stopNdjsonCleaner()
      await stopCollectors()
      await otel?.shutdown()
      unregisterGcpTokenRefresh(client)
      if (client) {
        client.close()
      }
      server.close(() => process.exit(0))
    } catch (e) {
      console.error("shutdown error", e)
      process.exit(1)
    }
  }

  process.on("SIGINT", shutdown)
  process.on("SIGTERM", shutdown)
}

// With VALKEY_ADMIN_COLLECTOR_NAME, the collector covers a whole cluster or
// standalone node for the server's collector file. Without it, it covers the
// one node in VALKEY_HOST and VALKEY_PORT.
const start = () => {
  let collector
  try {
    collector = readCollectorEnv(process.env)
  } catch (err) {
    console.error(err.message)
    process.exit(1)
  }
  return collector ? runCollector(collector) : main()
}

start().catch((err) => {
  console.error(`The collector could not start: ${err?.message ?? err}`)
  process.exit(1)
})
