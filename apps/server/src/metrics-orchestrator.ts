/**
 * The register and ping routes of the configured collectors.
 *
 * Each collector child signs `POST /orchestrator/register` and
 * `POST /orchestrator/ping` with the key that the supervisor gave it, under
 * the subject `collector:<name>`. The server checks the credential with that
 * key, and accepts only a loopback URI.
 */
import { Router, type Request, type Response } from "express"
import {
  ORCHESTRATOR_AUTH_DOMAIN,
  ORCHESTRATOR_AUTH_HEADER,
  ORCHESTRATOR_AUTH_WINDOW_ENV,
  resolveOrchestratorAuthWindowMs,
  verifyOrchestratorAuthCredential
} from "valkey-common"
import { COLLECTOR_NAME_PATTERN } from "./collector-file"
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
  return COLLECTOR_NAME_PATTERN.test(name) && !/^[0-9a-f]{40}$/.test(name) ? name : undefined
}

/** The supervisor's view for register and ping: the key of each collector, and the callbacks. */
export type CollectorRegistry = {
  keyOf: (name: string) => string | undefined
  onRegister: (name: string, metricsURI: string) => boolean
  onPing: (name: string) => boolean
}

let collectorRegistry: CollectorRegistry | undefined

/** Connect register and ping to the collector supervisor. */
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

/** The collector name of a register or ping body, or undefined. Logged without the value when it is not valid. */
const subjectName = (subject: unknown): string | undefined =>
  typeof subject === "string" && subject.length <= MAX_SUBJECT_LENGTH ? collectorNameOf(subject) : undefined

/** `POST /orchestrator/register`: a collector child tells where it listens. */
function handleRegister(req: Request, res: Response): void {
  const { metricsServerUri, nodeId: subject, timestamp } = req.body ?? {}
  const name = subjectName(subject)
  if (name === undefined) {
    console.warn("Rejected metrics registration: malformed subject")
    res.status(401).send("Unauthorized")
    return
  }
  handleCollectorRegister(req, res, name, subject, metricsServerUri, timestamp)
}

/** `POST /orchestrator/ping`: a collector child is still running. */
function handlePing(req: Request, res: Response): void {
  const { nodeId: subject, timestamp } = req.body ?? {}
  const name = subjectName(subject)
  if (name === undefined) {
    console.warn("Rejected metrics ping: malformed subject")
    res.status(401).send("Unauthorized")
    return
  }
  const verification = verifyConfiguredCollector(
    name, readOrchestratorAuthHeader(req), ORCHESTRATOR_AUTH_DOMAIN.PING, { subject, timestamp },
  )
  if (!verification.ok || !collectorRegistry?.onPing(name)) {
    console.warn(`Rejected metrics ping for ${subject}: ${verification.ok ? "no running collector" : verification.reason}`)
    res.status(401).send("Unauthorized")
    return
  }
  res.sendStatus(200)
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
    console.warn(`Rejected metrics registration for ${subject}: ${verification.reason}${skew}`)
    res.status(401).send("Unauthorized")
    return
  }
  // A configured collector always runs on this host, also in Kubernetes.
  if (!isUsableMetricsUri(metricsServerUri) || !LOOPBACK_HOSTS.has(new URL(metricsServerUri).hostname)) {
    console.warn(`Rejected metrics registration for ${subject}: advertised host not permitted`)
    res.status(400).send("Invalid metricsServerUri")
    return
  }
  if (!collectorRegistry?.onRegister(name, metricsServerUri)) {
    console.warn(`Rejected metrics registration for ${subject}: no running collector`)
    res.status(401).send("Unauthorized")
    return
  }
  console.log(`Collector ${name} registered at ${metricsServerUri}`)
  res.send("Registered node")
}

export function createMetricsOrchestratorRouter() {
  const router = Router()

  router.post("/register", handleRegister)
  router.post("/ping", handlePing)

  return router
}

export const __test__ = { handleRegister, handlePing, setCollectorRegistry }
