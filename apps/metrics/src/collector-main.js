import express from "express"
import {
  MILLISECONDS_IN_A_DAY,
  ORCHESTRATOR_AUTH_KEY_ENV,
  ORCHESTRATOR_AUTH_WINDOW_ENV,
  registerGcpTokenRefresh,
  resolveOrchestratorAuthWindowMs,
  unregisterGcpTokenRefresh
} from "valkey-common"
import { GlideClusterClient } from "@valkey/valkey-glide"
import { getConfig } from "./config.js"
import { makeNodeFetcher } from "./effects/fetchers.js"
import { ensurePrivateDir } from "./effects/ndjson-writer.js"
import { setupNdjsonCleaner, stopNdjsonCleaner } from "./effects/ndjson-cleaner.js"
import { BadRequest, CLUSTER_ROUTES, NodeUnavailable, forEachNode, makeNodeData } from "./handlers/node-data.js"
import { installRequestAuth } from "./http-auth.js"
import { makeNodeCollectors } from "./node-collectors.js"
import { maybeStartNodeOtel } from "./otel/exporter.js"
import { makeTopologyTracker } from "./topology/tracker.js"
import { MONITOR } from "./utils/constants.js"
import { createLogger } from "./utils/logger.js"
import { readOrchestratorKey } from "./utils/orchestrator-auth.js"
import { registerAndPing } from "./utils/register.js"
import { createCollectorClient } from "./valkey-client.js"

const log = createLogger("collector")

/** The shortest `poll_ms` of the epics, so the topology is never older than one cycle. */
const topologyIntervalMs = (cfg) => {
  const intervals = cfg.epics.filter((e) => e.name !== MONITOR && Number.isInteger(e.poll_ms)).map((e) => e.poll_ms)
  return intervals.length > 0 ? Math.min(...intervals) : 5000
}

/** The settings that `GET /settings` shows. No path and no secret. */
const effectiveSettings = (cfg) => ({
  epics: Object.fromEntries(cfg.epics.map(({ name, ...fields }) => [name, fields])),
})

/**
 * Run a collector for a cluster or a standalone node.
 *
 * The server starts one of these for each entry of the collector file. It
 * polls every collected node with one client and serves the data of each
 * node on loopback, under `/nodes/:nodeId/...`.
 *
 * @param {ReturnType<import("./valkey-client.js").readCollectorEnv>} collector
 */
export const runCollector = async (collector) => {
  const cfg = getConfig()
  await ensurePrivateDir(cfg.server.data_dir)

  const { client, mode } = await createCollectorClient(collector)
  const isCluster = client instanceof GlideClusterClient
  log.info(`collector "${collector.name}" connected to a ${mode} seed`)

  if (collector.auth.type === "gcp-iam") {
    registerGcpTokenRefresh(client, "collector", collector.tls.enabled, collector.tls.verify, process.env.VALKEY_CA_CERT_PATH)
  }

  const tracker = makeTopologyTracker({ client, mode, seed: collector.seed, tls: collector.tls.enabled, log })
  await tracker.refresh()

  const otel = maybeStartNodeOtel({ cfg, env: process.env, collectorName: collector.name, log: createLogger("otel") })
  // The fetcher reports each node result to the collectors, which are made after it.
  const nodeResults = { report: () => {} }
  const fetcher = makeNodeFetcher(client, {
    targets: tracker.targets,
    isCluster,
    onInfo: otel?.onInfo,
    onNodeResult: (nodeId, epic, error) => nodeResults.report(nodeId, epic, error),
  })
  const collectors = makeNodeCollectors({ cfg, fetcher })
  nodeResults.report = collectors.onNodeResult
  collectors.start()

  const topologySub = tracker.changes$.subscribe(({ removedNodeIds }) => {
    for (const nodeId of removedNodeIds) {
      log.info(`node ${nodeId} is no longer collected`)
      collectors.removeNode(nodeId).catch((err) => log.warn(`closing the writers of ${nodeId} failed: ${err?.message ?? err}`))
      otel?.removeNode(nodeId).catch(() => {})
    }
  })
  const stopTopology = tracker.start(topologyIntervalMs(cfg))

  setupNdjsonCleaner({ ...cfg, nodeDirs: true })

  const retentionDays = Math.max(...cfg.epics.map((e) => e.data_retention_days ?? 0), 1)
  const data = makeNodeData({
    client,
    isCluster,
    nodeDir: collectors.nodeDir,
    nodeMeta: collectors.nodeMeta,
    retentionStart: () => Date.now() - retentionDays * MILLISECONDS_IN_A_DAY,
    cfg,
  })

  const orchestratorKey = readOrchestratorKey()
  const app = express()
  installRequestAuth(app, {
    key: orchestratorKey,
    getPort: () => server.address().port,
    windowMs: resolveOrchestratorAuthWindowMs(process.env[ORCHESTRATOR_AUTH_WINDOW_ENV]),
    onReject: (reason) => log.warn(`Rejected collector request: ${reason}`),
  })

  app.get("/health", (req, res) => res.json({ ok: true }))

  app.get("/topology", (req, res) => res.json({ name: collector.name, mode, nodes: tracker.topology() }))

  app.get("/settings", (req, res) => res.json(effectiveSettings(cfg)))

  const sendError = (res, err) => {
    if (err instanceof BadRequest) return res.status(400).json({ error: err.message })
    if (err instanceof NodeUnavailable) return res.status(503).json({ error: err.message })
    log.error(err)
    return res.status(500).json({ error: err?.message ?? String(err) })
  }

  app.get("/nodes/:nodeId/:route", async (req, res) => {
    const { nodeId, route } = req.params
    const handler = Object.hasOwn(data, route) ? data[route] : undefined
    if (!handler) return res.status(404).json({ error: "Unknown route" })
    const node = tracker.get(nodeId)
    if (!node?.collected) return res.status(404).json({ error: "The node is not a collected node" })
    try {
      res.json(await handler({ target: { nodeId: node.nodeId, host: node.host, port: node.port }, query: req.query }))
    } catch (err) {
      sendError(res, err)
    }
  })

  app.get("/cluster/:route", async (req, res) => {
    const { route } = req.params
    if (!CLUSTER_ROUTES.includes(route)) return res.status(404).json({ error: "Unknown route" })
    try {
      res.json({ nodeResults: await forEachNode(tracker.targets(), data[route], req.query) })
    } catch (err) {
      sendError(res, err)
    }
  })

  let stopPing = () => {}
  const shutdown = async () => {
    log.debug("shutting down")
    try {
      stopPing()
      stopTopology()
      topologySub.unsubscribe()
      await stopNdjsonCleaner()
      await collectors.stop()
      await otel?.shutdown()
      unregisterGcpTokenRefresh(client)
      client.close()
      server.close(() => process.exit(0))
    } catch (e) {
      log.error("shutdown error", e)
      process.exit(1)
    }
  }
  process.on("SIGINT", shutdown)
  process.on("SIGTERM", shutdown)

  const port = Number(cfg.server.port || 0)
  const bindHost = process.env.METRICS_BIND_HOST ?? "127.0.0.1"
  const advertiseHost = process.env.METRICS_ADVERTISE_HOST ?? process.env.METRICS_HOST ?? "127.0.0.1"
  const server = app.listen(port, bindHost, async () => {
    if (!orchestratorKey) {
      log.error(`Missing ${ORCHESTRATOR_AUTH_KEY_ENV}: cannot authenticate to the Valkey Admin server. Shutting down.`)
      shutdown()
      return
    }
    const assignedPort = server.address().port
    log.debug(`listening on http://${bindHost}:${assignedPort}`)
    stopPing = await registerAndPing({
      key: orchestratorKey,
      subject: `collector:${collector.name}`,
      metricsServerUri: `http://${advertiseHost}:${Number(process.env.METRICS_ADVERTISE_PORT || assignedPort)}`,
      serverBase: `http://${process.env.SERVER_HOST || "localhost"}:${process.env.SERVER_PORT || "8080"}`,
      pingIntervalMs: cfg.backend.ping_interval,
      onGiveUp: shutdown,
      log: console,
    })
  })
}
