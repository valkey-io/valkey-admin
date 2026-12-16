import crypto from "node:crypto"

/**
 * Credential protocol between the server and the metrics collectors.
 *
 * - `register` and `ping`: the collector signs its calls to
 *   `POST /orchestrator/register` and `POST /orchestrator/ping`.
 * - `request`: the server signs every call to a collector HTTP route.
 *
 * Shared by the orchestrator (`apps/server`) and every collector
 * (`apps/metrics`) so the two can never drift on the signed byte string.
 *
 * The scheme is an HMAC-SHA256 tag over a canonical message: a byte string
 * that is never transmitted, rebuilt independently by each side from the
 * field values that are transmitted. Because the tag covers the claim itself
 * (which node, which URI), a captured credential cannot be replayed with a
 * substituted `metricsServerUri`, it can only re-assert the value it was
 * issued for.
 *
 * The message carries a domain tag so a registration credential cannot be
 * replayed as a ping, and a timestamp so a captured credential expires.
 *
 * Key material is an opaque UTF-8 string, deliberately: the orchestrator
 * mints one per spawned collector and passes it through the spawn
 * environment, and both sides feed the same string to `createHmac` with no
 * intermediate decoding step that could disagree.
 */

/** Request header carrying the credential. Lowercase for direct `req.headers` lookup. */
export const ORCHESTRATOR_AUTH_HEADER = "x-orchestrator-auth"

/**
 * Request header carrying the signed timestamp of a `request` credential.
 * The `register` and `ping` calls carry their timestamp in the body.
 */
export const ORCHESTRATOR_AUTH_TIMESTAMP_HEADER = "x-orchestrator-timestamp"

/** Environment variable holding the collector's key, on both sides. */
export const ORCHESTRATOR_AUTH_KEY_ENV = "ORCHESTRATOR_KEY"

/** Environment variable overriding the freshness window. */
export const ORCHESTRATOR_AUTH_WINDOW_ENV = "ORCHESTRATOR_AUTH_WINDOW_MS"

/** Environment variable overriding the collector control-plane rate limit. */
export const ORCHESTRATOR_RATE_LIMIT_MAX_ENV = "ORCHESTRATOR_RATE_LIMIT_MAX"

/**
 * Default requests per minute allowed on `/orchestrator/*`, per source address.
 *
 * Sized for the shared-bucket case rather than per-collector traffic. Spawned
 * collectors all call back to `SERVER_HOST` from the same host, so every
 * collector the server runs lands in one loopback bucket. There is one
 * collector per node per Valkey identity that is connected to it. At a 10s
 * ping interval each collector sends about 6 requests per minute, so this
 * default covers about 300 collectors (for example 30 primaries × 10 users)
 * with headroom for registration retries.
 */
export const ORCHESTRATOR_RATE_LIMIT_DEFAULT_MAX = 2000

/** Protocol version, prefixing both the canonical message and the credential. */
export const ORCHESTRATOR_AUTH_VERSION = "v1"

/** Default freshness window: how far a timestamp may sit from server time. */
export const ORCHESTRATOR_AUTH_DEFAULT_WINDOW_MS = 60_000

/**
 * Domain separator. Included in the signed message so a credential minted
 * for one route cannot be presented to the other.
 */
export const ORCHESTRATOR_AUTH_DOMAIN = {
  REGISTER: "register",
  PING: "ping",
  REQUEST: "request",
} as const

export type OrchestratorAuthDomain =
  (typeof ORCHESTRATOR_AUTH_DOMAIN)[keyof typeof ORCHESTRATOR_AUTH_DOMAIN]

/**
 * Values covered by the tag. `subject` names the collector that signs.
 * `metricsServerUri` is required for the `register` domain and ignored for
 * `ping`.
 */
export type OrchestratorAuthFields = {
  subject: string
  timestamp: number
  metricsServerUri?: string
}

/**
 * Values covered by a `request` credential. `query` is the raw query string
 * without the leading `?`, and can be empty. `bodySha256` is the hex SHA-256
 * of the raw body bytes (see `hashRequestBody`).
 */
export type RequestAuthFields = {
  method: string
  path: string
  query: string
  bodySha256: string
  timestamp: number
}

export type OrchestratorAuthFailureReason =
  | "missing_key"
  | "missing_credential"
  | "malformed_credential"
  | "unsupported_version"
  | "invalid_fields"
  | "stale_timestamp"
  | "invalid_signature"

export type OrchestratorAuthResult =
  | { ok: true }
  | { ok: false; reason: OrchestratorAuthFailureReason; skewMs?: number }

/**
 * Field separator for the canonical message.
 *
 * Newline is chosen because `subject` is already constrained to
 * `[a-zA-Z0-9_-]` by `sanitizeUrl`, and any field containing the separator is
 * rejected outright (see `buildOrchestratorAuthMessage`). Without that
 * rejection the field boundaries would be ambiguous and two distinct claims
 * could serialize to the same message, letting one valid tag authorize both.
 */
const FIELD_SEPARATOR = "\n"

const CREDENTIAL_SEPARATOR = ";"

/** A field is signable only if it is a non-empty string free of the separator. */
const isSignableField = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && !value.includes(FIELD_SEPARATOR)

/**
 * Timestamps must be non-negative integers so that `String(timestamp)`
 * is unambiguous across both sides.
 */
const isSignableTimestamp = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0

/**
 * Build the canonical message for a domain, or `null` when the fields cannot
 * be represented unambiguously.
 *
 * Returning `null` rather than throwing matters on the verification side:
 * the inputs are attacker-controlled, so malformed fields must produce a
 * rejection rather than an exception.
 *
 *   register:  v1\nregister\n{subject}\n{metricsServerUri}\n{timestamp}
 *   ping:      v1\nping\n{subject}\n{timestamp}
 */
export const buildOrchestratorAuthMessage = (
  domain: OrchestratorAuthDomain,
  fields: OrchestratorAuthFields,
): string | null => {
  const { subject, metricsServerUri, timestamp } = fields

  if (!isSignableField(subject)) return null
  if (!isSignableTimestamp(timestamp)) return null

  if (domain === ORCHESTRATOR_AUTH_DOMAIN.REGISTER) {
    if (!isSignableField(metricsServerUri)) return null
    return [
      ORCHESTRATOR_AUTH_VERSION,
      domain,
      subject,
      metricsServerUri,
      String(timestamp),
    ].join(FIELD_SEPARATOR)
  }

  if (domain === ORCHESTRATOR_AUTH_DOMAIN.PING) {
    return [
      ORCHESTRATOR_AUTH_VERSION,
      domain,
      subject,
      String(timestamp),
    ].join(FIELD_SEPARATOR)
  }

  return null
}

/** Tag a canonical message, producing the `v1;<base64url>` credential. */
export const signOrchestratorAuthMessage = (key: string, message: string): string =>
  `${ORCHESTRATOR_AUTH_VERSION}${CREDENTIAL_SEPARATOR}${
    crypto.createHmac("sha256", key).update(message, "utf8").digest("base64url")
  }`

/**
 * Collector-side entry point: build and sign in one step. Returns `null` when
 * the fields are not signable, so a caller cannot accidentally send an
 * unsigned request.
 */
export const createOrchestratorAuthCredential = (
  key: string,
  domain: OrchestratorAuthDomain,
  fields: OrchestratorAuthFields,
): string | null => {
  if (!isSignableField(key)) return null
  const message = buildOrchestratorAuthMessage(domain, fields)
  return message === null ? null : signOrchestratorAuthMessage(key, message)
}

/**
 * Constant-time comparison of two UTF-8 strings.
 *
 * `crypto.timingSafeEqual` throws on unequal lengths, so the length check has
 * to come first. Leaking the length is harmless here: both operands are
 * fixed-width HMAC-SHA256 tags in practice, so a mismatch only reveals that
 * the credential was malformed, which the caller already distinguishes.
 */
const timingSafeEqualUtf8 = (a: string, b: string): boolean => {
  const bufferA = Buffer.from(a, "utf8")
  const bufferB = Buffer.from(b, "utf8")
  if (bufferA.length !== bufferB.length) return false
  return crypto.timingSafeEqual(bufferA, bufferB)
}

/**
 * Check a presented credential against a rebuilt canonical message.
 *
 * The inputs are attacker-controlled, so every failure is a result, never an
 * exception. Freshness is checked before the tag so an expired-but-valid
 * credential is reported as skew rather than as a bad key.
 */
const verifySignedMessage = ({
  key,
  credential,
  message,
  timestamp,
  nowMs,
  windowMs,
}: {
  key: string | undefined
  credential: string | undefined | null
  message: string | null
  timestamp: number
  nowMs?: number
  windowMs?: number
}): OrchestratorAuthResult => {
  if (!isSignableField(key)) return { ok: false, reason: "missing_key" }
  if (typeof credential !== "string" || credential.length === 0) {
    return { ok: false, reason: "missing_credential" }
  }

  const separatorIndex = credential.indexOf(CREDENTIAL_SEPARATOR)
  if (separatorIndex <= 0) return { ok: false, reason: "malformed_credential" }

  const version = credential.slice(0, separatorIndex)
  const tag = credential.slice(separatorIndex + 1)
  if (version !== ORCHESTRATOR_AUTH_VERSION) return { ok: false, reason: "unsupported_version" }
  if (tag.length === 0) return { ok: false, reason: "malformed_credential" }

  if (message === null) return { ok: false, reason: "invalid_fields" }

  const effectiveNowMs = nowMs ?? Date.now()
  const effectiveWindowMs = windowMs ?? ORCHESTRATOR_AUTH_DEFAULT_WINDOW_MS
  const skewMs = effectiveNowMs - timestamp
  if (Math.abs(skewMs) > effectiveWindowMs) {
    return { ok: false, reason: "stale_timestamp", skewMs }
  }

  if (!timingSafeEqualUtf8(signOrchestratorAuthMessage(key, message), credential)) {
    return { ok: false, reason: "invalid_signature" }
  }

  return { ok: true }
}

/**
 * Verify a presented credential against the request's own field values.
 *
 * Rebuilding the message from `fields` is what binds the credential to the
 * claim. Alter any signed field in transit and the recomputed tag stops
 * matching.
 *
 * @param key - Resolved key material for this `subject`.
 * @param credential - Raw `x-orchestrator-auth` header value.
 * @param domain - Route being authenticated.
 * @param fields - Values taken from the request itself.
 * @param nowMs - Injectable clock for tests. Defaults to `Date.now()`.
 * @param windowMs - Freshness window. Defaults to
 *   `ORCHESTRATOR_AUTH_DEFAULT_WINDOW_MS`.
 */
export const verifyOrchestratorAuthCredential = ({
  key,
  credential,
  domain,
  fields,
  nowMs,
  windowMs,
}: {
  key: string | undefined
  credential: string | undefined | null
  domain: OrchestratorAuthDomain
  fields: OrchestratorAuthFields
  nowMs?: number
  windowMs?: number
}): OrchestratorAuthResult => verifySignedMessage({
  key,
  credential,
  message: buildOrchestratorAuthMessage(domain, fields),
  timestamp: fields.timestamp,
  nowMs,
  windowMs,
})

/** Hex SHA-256 of a request body. An absent body hashes as the empty string. */
export const hashRequestBody = (body: string | Uint8Array | undefined | null): string =>
  crypto.createHash("sha256").update(body ?? "").digest("hex")

const HTTP_METHOD = /^[A-Z]+$/
const SHA256_HEX = /^[0-9a-f]{64}$/

/**
 * Build the canonical message of a server-to-collector request, or `null`
 * when the fields cannot be represented unambiguously.
 *
 *   request:  v1\nrequest\n{method}\n{path}\n{query}\n{bodySha256}\n{timestamp}
 *
 * `query` is the only field that may be empty. Its position is fixed, so an
 * empty value cannot shift another field.
 */
export const buildRequestAuthMessage = (fields: RequestAuthFields): string | null => {
  const { method, path, query, bodySha256, timestamp } = fields
  if (typeof method !== "string" || !HTTP_METHOD.test(method)) return null
  if (!isSignableField(path) || !path.startsWith("/")) return null
  if (typeof query !== "string" || query.includes(FIELD_SEPARATOR)) return null
  if (typeof bodySha256 !== "string" || !SHA256_HEX.test(bodySha256)) return null
  if (!isSignableTimestamp(timestamp)) return null
  return [
    ORCHESTRATOR_AUTH_VERSION,
    ORCHESTRATOR_AUTH_DOMAIN.REQUEST,
    method,
    path,
    query,
    bodySha256,
    String(timestamp),
  ].join(FIELD_SEPARATOR)
}

/**
 * Server-side entry point: sign one request to a collector. Returns `null`
 * when the fields are not signable, so a caller cannot send an unsigned
 * request by mistake.
 */
export const createRequestCredential = (key: string, fields: RequestAuthFields): string | null => {
  if (!isSignableField(key)) return null
  const message = buildRequestAuthMessage(fields)
  return message === null ? null : signOrchestratorAuthMessage(key, message)
}

/** Collector-side check of a `request` credential. */
export const verifyRequestCredential = ({
  key,
  credential,
  fields,
  nowMs,
  windowMs,
}: {
  key: string | undefined
  credential: string | undefined | null
  fields: RequestAuthFields
  nowMs?: number
  windowMs?: number
}): OrchestratorAuthResult => verifySignedMessage({
  key,
  credential,
  message: buildRequestAuthMessage(fields),
  timestamp: fields.timestamp,
  nowMs,
  windowMs,
})

/** Mint key material for one collector. 32 random bytes, hex encoded. */
export const generateOrchestratorAuthKey = (): string =>
  crypto.randomBytes(32).toString("hex")

/**
 * Resolve the freshness window from a raw environment value, falling back to
 * the default for absent, non-numeric, or non-positive input.
 */
export const resolveOrchestratorAuthWindowMs = (raw: string | undefined): number => {
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : ORCHESTRATOR_AUTH_DEFAULT_WINDOW_MS
}

/**
 * Resolve the collector control-plane rate limit from a raw environment
 * value, falling back to the default for absent, non-integer, or non-positive
 * input.
 */
export const resolveOrchestratorRateLimitMax = (raw: string | undefined): number => {
  const parsed = Number(raw)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : ORCHESTRATOR_RATE_LIMIT_DEFAULT_MAX
}
