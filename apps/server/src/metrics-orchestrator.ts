/**
 * The register route of the configured collectors.
 *
 * Each collector child signs `POST /orchestrator/register` with the key that
 * the supervisor gave it, under the subject `collector:<name>`. The server
 * checks the credential with that key, and accepts only a loopback URI.
 * After the register, the collector sends nothing to the server: the
 * supervisor reads `GET /topology` from it, and each reply proves that the
 * collector is alive.
 */
import express, { Router, type NextFunction, type Request, type RequestHandler, type Response } from "express"
import {
  ORCHESTRATOR_AUTH_DOMAIN,
  ORCHESTRATOR_AUTH_HEADER,
  ORCHESTRATOR_AUTH_WINDOW_ENV,
  isCollectorName,
  resolveOrchestratorAuthWindowMs,
  verifyOrchestratorAuthCredential
} from "valkey-common"
import { COLLECTOR_SUBJECT_PREFIX } from "./collector-supervisor"

/**
 * Read the credential header, rejecting a repeated header outright: express
 * surfaces duplicates as an array, and picking one would let a client stage
 * two candidate credentials per request.
 */
function readOrchestratorAuthHeader(req: Request): string | undefined {
  const raw = req.headers[ORCHESTRATOR_AUTH_HEADER]
  return typeof raw === "string" ? raw : undefined
}

/** Longest subject accepted, so an unauthenticated caller cannot push an unbounded string into the log. */
const MAX_SUBJECT_LENGTH = 320

/**
 * The collector name in a `collector:<name>` subject, when the name matches
 * the collector file pattern. A collector name is never 40 hex characters,
 * and the prefix keeps it from matching a node id.
 */
function collectorNameOf(subject: string): string | undefined {
  if (!subject.startsWith(COLLECTOR_SUBJECT_PREFIX)) return undefined
  const name = subject.slice(COLLECTOR_SUBJECT_PREFIX.length)
  return isCollectorName(name) ? name : undefined
}

/** The supervisor's view for register: the key of each collector, and the callback. */
export type CollectorRegistry = {
  keyOf: (name: string) => string | undefined
  onRegister: (name: string, metricsURI: string) => boolean
}

let collectorRegistry: CollectorRegistry | undefined

/** Connect register to the collector supervisor. */
export function setCollectorRegistry(registry: CollectorRegistry | undefined) {
  collectorRegistry = registry
}

/** Verify a request of a configured collector with the key of its current child. */
function verifyConfiguredCollector(
  name: string,
  credential: string | undefined,
  domain: (typeof ORCHESTRATOR_AUTH_DOMAIN)[keyof typeof ORCHESTRATOR_AUTH_DOMAIN],
  fields: { subject: string; metricsServerUri?: string; timestamp: number },
): { ok: true } | { ok: false; reason: string; skewMs?: number } {
  const windowMs = resolveOrchestratorAuthWindowMs(process.env[ORCHESTRATOR_AUTH_WINDOW_ENV])
  const key = collectorRegistry?.keyOf(name)
  const verification = verifyOrchestratorAuthCredential({ key: key || undefined, credential, domain, fields, windowMs })
  if (!key) return verification.ok ? { ok: false, reason: "missing_key" } : verification
  return verification
}

/**
 * A metrics URI is only usable as a `fetch` base if it parses, speaks
 * http(s), and carries no path, query, or fragment of its own.
 */
function isUsableMetricsUri(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0) return false
  try {
    const { protocol, pathname, search, hash } = new URL(value)
    if (protocol !== "http:" && protocol !== "https:") return false
    // `new URL` normalizes an absent path to "/", so "/" is the only
    // acceptable pathname; anything longer is a prefix that would be dropped.
    if (pathname !== "/") return false
    if (search !== "" || hash !== "") return false
    return true
  } catch {
    return false
  }
}

/** Loopback hosts that a collector child may advertise. */
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"])

/** The collector name of a register body, or undefined. Logged without the value when it is not valid. */
const subjectName = (subject: unknown): string | undefined =>
  typeof subject === "string" && subject.length <= MAX_SUBJECT_LENGTH ? collectorNameOf(subject) : undefined

/** `POST /orchestrator/register`: a collector child tells where it listens. */
function handleRegister(req: Request, res: Response): void {
  const { metricsServerUri, nodeId: subject, timestamp } = req.body ?? {}
  const name = subjectName(subject)
  if (name === undefined) {
    rejected("Rejected metrics registration: malformed subject")
    res.status(401).send("Unauthorized")
    return
  }
  handleCollectorRegister(req, res, name, subject, metricsServerUri, timestamp)
}

/**
 * Whether a request carries a register credential that the key of its
 * collector verifies. Only the signature and the freshness count, not the
 * URI rules. The rate limiter skips such a request, so unsigned traffic
 * cannot block a collector's register.
 */
export function isVerifiedRegister(req: Request): boolean {
  const { metricsServerUri, nodeId: subject, timestamp } = req.body ?? {}
  const name = subjectName(subject)
  if (name === undefined || typeof metricsServerUri !== "string") return false
  return verifyConfiguredCollector(name, readOrchestratorAuthHeader(req), ORCHESTRATOR_AUTH_DOMAIN.REGISTER, {
    subject, metricsServerUri, timestamp,
  }).ok
}

/** The longest time between two summary lines for rejected requests. */
const REJECT_LOG_INTERVAL_MS = 60_000
let rejectedSinceLog = 0
let lastRejectLogAt = 0

/**
 * Log a rejected request. The first rejection in each interval is logged with
 * its reason. The others are counted, and the next logged line gives the
 * count, so a flood of bad requests writes about one line each minute.
 */
function rejected(line: string, now = Date.now()): void {
  if (now - lastRejectLogAt < REJECT_LOG_INTERVAL_MS) {
    rejectedSinceLog += 1
    return
  }
  const more = rejectedSinceLog > 0 ? ` (and ${rejectedSinceLog} more rejected requests since the last line)` : ""
  console.warn(`${line}${more}`)
  rejectedSinceLog = 0
  lastRejectLogAt = now
}

/** Register a configured collector, with the key of its current child. */
function handleCollectorRegister(
  req: Request, res: Response, name: string, subject: string, metricsServerUri: unknown, timestamp: unknown,
): void {
  const verification = verifyConfiguredCollector(
    name, readOrchestratorAuthHeader(req), ORCHESTRATOR_AUTH_DOMAIN.REGISTER,
    { subject, metricsServerUri: metricsServerUri as string, timestamp: timestamp as number },
  )
  if (!verification.ok) {
    const skew = verification.skewMs === undefined ? "" : ` (clock skew ${verification.skewMs}ms)`
    rejected(`Rejected metrics registration for ${subject}: ${verification.reason}${skew}`)
    res.status(401).send("Unauthorized")
    return
  }
  // A configured collector always runs on this host, also in Kubernetes.
  if (!isUsableMetricsUri(metricsServerUri) || !LOOPBACK_HOSTS.has(new URL(metricsServerUri).hostname)) {
    rejected(`Rejected metrics registration for ${subject}: advertised host not permitted`)
    res.status(400).send("Invalid metricsServerUri")
    return
  }
  if (!collectorRegistry?.onRegister(name, metricsServerUri)) {
    rejected(`Rejected metrics registration for ${subject}: no running collector`)
    res.status(401).send("Unauthorized")
    return
  }
  console.log(`Collector ${name} registered at ${metricsServerUri}`)
  res.send("Registered node")
}

/**
 * The `/orchestrator` routes: the register of the configured collectors.
 *
 * The body parser comes first, with a small limit, so the rate limiter can
 * skip a request with a verified register credential. Only the other
 * requests count against the limit of their address. So a flood of unsigned
 * requests gets 429, and a collector's register still passes.
 */
export function createMetricsOrchestratorRouter(limiter: RequestHandler) {
  const router = Router()

  router.use(express.json({ limit: ORCHESTRATOR_BODY_BYTES }))
  router.use((req, res, next) => (isVerifiedRegister(req) ? next() : limiter(req, res, next)))
  router.post("/register", handleRegister)
  // A body that is too large or not JSON. It counts against the limit, and it
  // gets no stack trace in the log.
  router.use((err: { status?: number; type?: string }, req: Request, res: Response, next: NextFunction) => {
    if (typeof err?.status !== "number" || err.status < 400 || err.status >= 500) return next(err)
    limiter(req, res, () => {
      rejected(`Rejected an orchestrator request: ${err.type ?? "bad request"}`)
      res.status(err.status!).send(err.status === 413 ? "Payload Too Large" : "Bad Request")
    })
  })

  return router
}

/** The largest register body, in bytes. A real body is about 200 bytes. */
export const ORCHESTRATOR_BODY_BYTES = 4096

export const __test__ = {
  handleRegister,
  setCollectorRegistry,
  rejected,
  resetRejectLog: () => { rejectedSinceLog = 0; lastRejectLogAt = 0 },
}
