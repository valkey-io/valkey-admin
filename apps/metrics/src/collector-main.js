import { readFileSync } from "node:fs"
import express from "express"
import { GlideClusterClient } from "@valkey/valkey-glide"
import {
  MILLISECONDS_IN_A_DAY,
  ORCHESTRATOR_AUTH_KEY_ENV,
  ORCHESTRATOR_AUTH_WINDOW_ENV,
  isValkeyUserName,
  mintGcpAccessToken,
  registerGcpTokenRefresh,
  resolveOrchestratorAuthWindowMs,
  signElastiCacheIamToken,
  unregisterGcpTokenRefresh
} from "valkey-common"
import { getConfig } from "./config.js"
import { computeCapacity } from "./effects/capacity.js"
import { makeNodeFetcher } from "./effects/fetchers.js"
import { connectMonitor } from "./effects/monitor-stream.js"
import { setupNdjsonCleaner, stopNdjsonCleaner } from "./effects/ndjson-cleaner.js"
import { ensurePrivateDir, makeNdjsonWriter } from "./effects/ndjson-writer.js"
import { BadRequest, CLUSTER_ROUTES, NodeUnavailable, forEachNode, makeNodeData } from "./handlers/node-data.js"
import { installRequestAuth } from "./http-auth.js"
import { bindNonce } from "./access/bind.js"
import { checkAccess } from "./access/check.js"
import { DEFAULT_MAX_RUN_MS, MonitorNotConfigured, makeMonitorController } from "./monitor/controller.js"
import { makeNodeCollectors } from "./node-collectors.js"
import { maybeStartNodeOtel } from "./otel/exporter.js"
import { makeTopologyTracker } from "./topology/tracker.js"
import { HOTSLOTS, KEY_SCAN_EPICS, MONITOR } from "./utils/constants.js"
import { createLogger } from "./utils/logger.js"
import { readOrchestratorKey } from "./utils/orchestrator-auth.js"
import { register } from "./utils/register.js"
import { COLLECTOR_ENV, createCollectorClient, createDatabaseClient } from "./valkey-client.js"
import { AUTH_FAILED_EXIT_CODE, CollectorAuthError, checkCollectorAuth } from "./collector-auth.js"

const log = createLogger("collector")

/**
 * The user name and password of the collector account for a MONITOR
 * connection. IAM and GCP IAM mint a new token for each connection.
 */
const monitorAccount = async ({ auth, tls }) => {
  if (auth.type === "iam") {
    return { username: auth.username, password: await signElastiCacheIamToken(auth.username, auth.replicationGroupId, auth.region) }
  }
  if (auth.type === "gcp-iam") {
    return { username: "default", password: await mintGcpAccessToken(tls.enabled, tls.verify, process.env.VALKEY_CA_CERT_PATH) }
  }
  return { username: auth.username, password: auth.password }
}

/** The iovalkey TLS options, with the same rules as the Glide client. */
const monitorTls = ({ enabled, verify }) => {
  if (!enabled) return undefined
  if (!verify) return { rejectUnauthorized: false }
  const caPath = process.env.VALKEY_CA_CERT_PATH
  return caPath ? { ca: readFileSync(caPath) } : {}
}

/** The shortest `poll_ms` of the epics, so the topology is never older than one cycle. */
const topologyIntervalMs = (cfg) => {
  const intervals = cfg.epics.filter((e) => e.name !== MONITOR && Number.isInteger(e.poll_ms)).map((e) => e.poll_ms)
  return intervals.length > 0 ? Math.min(...intervals) : 5000
}

/** The settings that `GET /settings` shows. No path and no secret. */
const effectiveSettings = (cfg) => ({
  // The monitor epic shows the maxRunMs that the controller uses, also when the file sets none.
  epics: Object.fromEntries(cfg.epics.map(({ name, ...fields }) => [
    name, name === MONITOR ? { maxRunMs: DEFAULT_MAX_RUN_MS, ...fields } : fields,
  ])),
  databases: cfg.databases,
})

/**
 * The clients of the key scan epics, one for each database. Database 0 uses
 * the main client. The client of another database opens at its first scan,
 * and opens again after a failed open.
 */
const makeDatabaseClients = ({ client, collector, mode }) => {
  /** db -> Promise of the client */
  const opened = new Map()
  const clientOf = (db) => {
    if (db === 0) return Promise.resolve(client)
    let pending = opened.get(db)
    if (!pending) {
      pending = createDatabaseClient(collector, mode, db).then((dbClient) => {
        if (collector.auth.type === "gcp-iam") {
          registerGcpTokenRefresh(dbClient, `collector db ${db}`, collector.tls.enabled, collector.tls.verify, process.env.VALKEY_CA_CERT_PATH)
        }
        return dbClient
      })
      pending.catch(() => opened.delete(db))
      opened.set(db, pending)
    }
    return pending
  }
  const close = async () => {
    const clients = await Promise.allSettled([...opened.values()])
    for (const r of clients) {
      if (r.status !== "fulfilled") continue
      unregisterGcpTokenRefresh(r.value)
      r.value.close()
    }
  }
  return { clientOf, close }
}

/** The `topN` of each key scan epic. */
const keyScanTopN = (cfg) => Object.fromEntries(cfg.epics
  .filter((e) => KEY_SCAN_EPICS.includes(e.name) && Number.isInteger(e.topN))
  .map((e) => [e.name, e.topN]))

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
  // Read once, then remove from the env, so no later child or log gets them.
  const orchestratorKey = readOrchestratorKey()
  delete process.env[ORCHESTRATOR_AUTH_KEY_ENV]
  delete process.env[COLLECTOR_ENV.PASSWORD]

  // A failed AUTH exits with its own code, so the supervisor waits 60 s and
  // reads the password again in place of a fast restart.
  if (collector.auth.type === "password") {
    try {
      await checkCollectorAuth({
        host: collector.seed.host,
        port: collector.seed.port,
        username: collector.auth.username,
        password: collector.auth.password,
        tls: monitorTls(collector.tls),
      })
    } catch (err) {
      if (err instanceof CollectorAuthError) {
        console.error(`${err.message}. Check the account and the password source in the collector file.`)
        process.exit(AUTH_FAILED_EXIT_CODE)
      }
      throw err
    }
  }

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
  const databaseClients = makeDatabaseClients({ client, collector, mode })
  const fetcher = makeNodeFetcher(client, {
    targets: tracker.targets,
    isCluster,
    databases: cfg.databases,
    clientOf: databaseClients.clientOf,
    topN: keyScanTopN(cfg),
    onInfo: otel?.onInfo,
    onNodeResult: (nodeId, epic, error, unavailable) => nodeResults.report(nodeId, epic, error, unavailable),
  })
  const collectors = makeNodeCollectors({ cfg, fetcher })
  nodeResults.report = collectors.onNodeResult
  await collectors.start()

  const topologySub = tracker.changes$.subscribe(({ removedNodeIds }) => {
    for (const nodeId of removedNodeIds) {
      log.info(`node ${nodeId} is no longer collected`)
      collectors.removeNode(nodeId).catch((err) => log.warn(`closing the writers of ${nodeId} failed: ${err?.message ?? err}`))
      otel?.removeNode(nodeId).catch(() => {})
    }
  })
  const topologyMs = topologyIntervalMs(cfg)
  const stopTopology = tracker.start(topologyMs)

  setupNdjsonCleaner({ ...cfg, nodeDirs: true })

  const monitorEpic = cfg.epics.find((e) => e.name === MONITOR)
  /** nodeId -> the monitor writer of that node */
  const monitorWriters = new Map()
  const monitorWriterFor = (nodeId) => {
    let writer = monitorWriters.get(nodeId)
    if (!writer) {
      const { maxFiles, maxFileSize } = computeCapacity(monitorEpic.data_retention_mb)
      writer = makeNdjsonWriter({ dataDir: collectors.nodeDir(nodeId), filePrefix: MONITOR, maxFiles, maxFileSize })
      monitorWriters.set(nodeId, writer)
    }
    return writer
  }
  const monitor = makeMonitorController({
    targets: tracker.targets,
    connect: async ({ host, port }) => connectMonitor({
      host, port, ...await monitorAccount(collector), tls: monitorTls(collector.tls),
    }),
    appendRows: (nodeId, rows) => monitorWriterFor(nodeId).appendRows(rows),
    epic: monitorEpic,
    log,
  })

  const retentionDays = Math.max(...cfg.epics.map((e) => e.data_retention_days ?? 0), 1)
  const data = makeNodeData({
    client,
    clientOf: databaseClients.clientOf,
    isCluster,
    nodeDir: collectors.nodeDir,
    nodeMeta: collectors.nodeMeta,
    monitorState: monitor.state,
    retentionStart: () => Date.now() - retentionDays * MILLISECONDS_IN_A_DAY,
    cfg,
  })

  const app = express()
  installRequestAuth(app, {
    key: orchestratorKey,
    getPort: () => server.address().port,
    windowMs: resolveOrchestratorAuthWindowMs(process.env[ORCHESTRATOR_AUTH_WINDOW_ENV]),
    onReject: (reason) => log.warn(`Rejected collector request: ${reason}`),
  })

  app.get("/health", (req, res) => res.json({ ok: true }))

  /**
   * The topology nodes, each with the reason that it has no hot slots, when
   * the hotslots epic knows one. The server picks the hot keys source from
   * it before the access check, with no read of user data.
   */
  const hotSlotsConfigured = cfg.epics.some((e) => e.name === HOTSLOTS)
  const withHotSlots = (nodes) => nodes.map((node) => {
    const meta = collectors.nodeMeta(node.nodeId, HOTSLOTS)
    const reason = !hotSlotsConfigured ? "The hotslots epic is not configured" : meta?.unavailable ? meta.error : undefined
    return reason ? { ...node, hotSlotsUnavailable: reason } : node
  })

  // `intervalMs` is how often the collector reads the topology. The server reads `/topology` on it.
  app.get("/topology", (req, res) => res.json({
    name: collector.name, mode, intervalMs: topologyMs, nodes: withHotSlots(tracker.topology()),
  }))

  app.get("/settings", (req, res) => res.json(effectiveSettings(cfg)))

  const sendError = (res, err) => {
    if (err instanceof BadRequest) return res.status(400).json({ error: err.message })
    if (err instanceof NodeUnavailable) return res.status(503).json({ error: err.message })
    log.error(err)
    return res.status(500).json({ error: err?.message ?? String(err) })
  }

  // The access check. The nonce comes only in the body, never in a URL, and
  // no reply or log line holds it.
  app.post("/bind", async (req, res) => {
    try {
      const { found, users, nodeIds } = await bindNonce({ client, isCluster, targets: tracker.targets(), nonce: req.body?.nonce })
      res.json({ found, users, nodeIds })
    } catch (err) {
      if (err instanceof TypeError) return res.status(400).json({ error: err.message })
      sendError(res, err)
    }
  })

  app.post("/access", async (req, res) => {
    const { nonce, expectedUser, page, nodeId, db } = req.body ?? {}
    try {
      res.json(await checkAccess({
        client, isCluster, targets: tracker.targets(), nonce, expectedUser, page, nodeId, db, databases: cfg.databases,
      }))
    } catch (err) {
      if (err instanceof TypeError) return res.status(400).json({ error: err.message })
      sendError(res, err)
    }
  })

  // The shared MONITOR run. The server names the Valkey user from the user's binding.
  app.get("/monitor", (req, res) => res.json(monitor.state()))

  const monitorAction = (action) => (req, res) => {
    const user = req.body?.user
    if (!isValkeyUserName(user)) return res.status(400).json({ error: "user must be a Valkey user name" })
    try {
      res.json(action(user))
    } catch (err) {
      if (err instanceof MonitorNotConfigured) return res.status(409).json({ error: err.message })
      sendError(res, err)
    }
  }
  app.post("/monitor/start", monitorAction(monitor.start))
  app.post("/monitor/stop", monitorAction(monitor.stop))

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

  const shutdown = async () => {
    log.debug("shutting down")
    try {
      await monitor.shutdown()
      stopTopology()
      topologySub.unsubscribe()
      await stopNdjsonCleaner()
      await collectors.stop()
      await databaseClients.close()
      await Promise.all([...monitorWriters.values()].map((writer) => writer.close()))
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
  // The server starts the collector with an IPC channel. The channel closes
  // when the server exits, also on a crash, so the collector stops too.
  if (process.connected) {
    process.on("disconnect", () => {
      log.info("the Valkey Admin server is gone, shutting down")
      shutdown()
    })
  }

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
    await register({
      key: orchestratorKey,
      subject: `collector:${collector.name}`,
      metricsServerUri: `http://${advertiseHost}:${Number(process.env.METRICS_ADVERTISE_PORT || assignedPort)}`,
      serverBase: `http://${process.env.SERVER_HOST || "localhost"}:${process.env.SERVER_PORT || "8080"}`,
      onGiveUp: shutdown,
      log: console,
    })
  })
}
