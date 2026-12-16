import express from "express"
import {
  ORCHESTRATOR_AUTH_HEADER,
  ORCHESTRATOR_AUTH_TIMESTAMP_HEADER,
  hashRequestBody,
  verifyRequestCredential
} from "valkey-common"

/** Host names that a loopback caller can put in the `Host` header. */
const LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "[::1]"]

/**
 * Routes that need no credential and no `Host` check. The Kubernetes sidecar
 * readiness probe calls `GET /health` on the pod IP with no credential.
 */
const DEFAULT_EXEMPT = new Set(["GET /health"])

const TIMESTAMP = /^\d{1,16}$/

/** Largest request body that the collector reads. */
const MAX_BODY_BYTES = "1mb"

const isLoopbackHost = (host, port) =>
  typeof host === "string" && LOOPBACK_HOSTS.some((name) => host === `${name}:${port}`)

/**
 * Express middleware for the collector HTTP API.
 *
 * Every route, except the exempt ones, needs:
 * - a `Host` header that names a loopback host and the collector's own port
 *   (421 otherwise), which blocks DNS rebinding from a browser;
 * - a `request` credential over the method, the path, the query, the body
 *   and the timestamp (401 otherwise).
 *
 * @param {object} options
 * @param {string | undefined} options.key - The collector's HMAC key.
 * @param {() => number} options.getPort - The port the collector listens on.
 * @param {number} [options.windowMs] - The freshness window.
 * @param {Set<string>} [options.exempt] - `"METHOD /path"` entries with no check.
 * @param {(reason: string) => void} [options.onReject] - Called with the reason. Never with a request value.
 */
export const requestAuth = ({ key, getPort, windowMs, exempt = DEFAULT_EXEMPT, onReject = () => {} }) =>
  (req, res, next) => {
    const queryIndex = req.originalUrl.indexOf("?")
    const path = queryIndex === -1 ? req.originalUrl : req.originalUrl.slice(0, queryIndex)
    const query = queryIndex === -1 ? "" : req.originalUrl.slice(queryIndex + 1)

    if (exempt.has(`${req.method} ${path}`)) return next()

    if (!isLoopbackHost(req.headers.host, getPort())) {
      onReject("host")
      return res.status(421).json({ error: "Misdirected request" })
    }

    const rawTimestamp = req.headers[ORCHESTRATOR_AUTH_TIMESTAMP_HEADER]
    const credential = req.headers[ORCHESTRATOR_AUTH_HEADER]
    const result = typeof rawTimestamp === "string" && TIMESTAMP.test(rawTimestamp)
      ? verifyRequestCredential({
        key,
        credential: typeof credential === "string" ? credential : undefined,
        fields: {
          method: req.method,
          path,
          query,
          bodySha256: hashRequestBody(Buffer.isBuffer(req.body) ? req.body : undefined),
          timestamp: Number(rawTimestamp),
        },
        windowMs,
      })
      : { ok: false, reason: credential === undefined ? "missing_credential" : "invalid_fields" }

    if (!result.ok) {
      onReject(result.reason)
      return res.status(401).json({ error: "Unauthorized" })
    }
    return next()
  }

/**
 * Parse a JSON body after the credential check. The body stays a `Buffer`
 * until then, so the check hashes exactly the bytes that the server signed,
 * and an unauthenticated caller cannot reach the JSON parser.
 */
const parseJsonBody = (req, res, next) => {
  if (!Buffer.isBuffer(req.body)) {
    req.body = {}
    return next()
  }
  if (req.body.length === 0) {
    req.body = {}
    return next()
  }
  if (!req.is("application/json")) return res.status(415).json({ error: "Unsupported media type" })
  try {
    req.body = JSON.parse(req.body.toString("utf8"))
    return next()
  } catch {
    return res.status(400).json({ error: "Invalid JSON body" })
  }
}

/**
 * Install the body reader, the credential check and the JSON parser on
 * `app`, in that order. Call it before any route.
 */
export const installRequestAuth = (app, options) => {
  app.use(express.raw({ type: () => true, limit: MAX_BODY_BYTES }))
  app.use(requestAuth(options))
  app.use(parseJsonBody)
}
