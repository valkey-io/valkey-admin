/**
 * The collector file: the operator's list of metrics collectors.
 *
 * The server reads the file once at start-up. Every entry is checked, and the
 * server stops with a message that names the file, the entry and the field.
 * The message never holds a value from the file. Passwords are not in the
 * file: an entry names a password file or an environment variable, and
 * `readCollectorPassword` reads it each time it is needed, so a rotated
 * password works with no restart.
 */
import fs from "node:fs"
import path from "node:path"
import YAML from "yaml"
import { z } from "zod"
import { EPIC_FIELD_BOUNDS } from "valkey-common"

/** Environment variable with the path of the collector file. */
export const COLLECTORS_FILE_ENV = "VALKEY_ADMIN_COLLECTORS_FILE"

/** The file name in the Electron user data directory. */
export const ELECTRON_COLLECTORS_FILE = "collectors.yml"

/** A collector name: the collector id, part of a path, a route and a cluster id. */
export const COLLECTOR_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,62}$/

const HEX40 = /^[0-9a-f]{40}$/
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

/** The epics that the collector knows (`apps/metrics/src/utils/constants.js`). */
const EPIC_NAMES = [
  "memory", "cpu", "slowlog_len", "commandlog_slow", "commandlog_large_reply", "commandlog_large_request", "monitor",
] as const

const boundedInt = ({ min, max }: { min: number; max: number }) => z.number().int().min(min).max(max).optional()

const epicSettingsSchema = z.strictObject(
  Object.fromEntries(Object.entries(EPIC_FIELD_BOUNDS).map(([field, bounds]) => [field, boundedInt(bounds)])),
)

const settingsSchema = z.strictObject({
  epics: z.strictObject(Object.fromEntries(EPIC_NAMES.map((name) => [name, epicSettingsSchema.optional()]))).optional(),
})

const nameSchema = z.string()
  .regex(COLLECTOR_NAME_PATTERN, "must match ^[a-z0-9][a-z0-9_-]{0,62}$")
  .refine((name) => !HEX40.test(name), "must not be 40 hex characters, which is the form of a Valkey node id")

const passwordAuthSchema = z.strictObject({
  type: z.literal("password"),
  username: z.string().min(1).optional(),
  passwordFile: z.string().min(1).optional(),
  passwordEnv: z.string().regex(ENV_NAME, "must be an environment variable name").optional(),
}).refine(
  (auth) => (auth.passwordFile === undefined) !== (auth.passwordEnv === undefined),
  "set exactly one of passwordFile or passwordEnv",
)

const iamAuthSchema = z.strictObject({
  type: z.literal("iam"),
  username: z.string().min(1),
  region: z.string().min(1),
  replicationGroupId: z.string().min(1),
})

const gcpIamAuthSchema = z.strictObject({
  type: z.literal("gcp-iam"),
})

const collectorSchema = z.strictObject({
  name: nameSchema,
  seed: z.strictObject({
    host: z.string().min(1),
    port: z.number().int().min(1).max(65535),
  }),
  tls: z.strictObject({
    enabled: z.boolean().default(false),
    verify: z.boolean().default(true),
  }).default({ enabled: false, verify: true }),
  auth: z.discriminatedUnion("type", [passwordAuthSchema, iamAuthSchema, gcpIamAuthSchema]),
  settings: settingsSchema.optional(),
}).superRefine((entry, ctx) => {
  // IAM tokens go only over a verified TLS channel, as for user connections
  // (`assertIamTransport`).
  if (entry.auth.type !== "password" && !(entry.tls.enabled && entry.tls.verify)) {
    ctx.addIssue({
      code: "custom",
      path: ["tls"],
      message: `${entry.auth.type} needs TLS with verify: true`,
    })
  }
})

const fileSchema = z.strictObject({
  collectors: z.array(collectorSchema).default([]),
})

export type CollectorEntry = z.infer<typeof collectorSchema>
export type CollectorAuth = CollectorEntry["auth"]

/** A collector file that is not valid. The message names the file, the entry and the field. */
export class CollectorFileError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "CollectorFileError"
  }
}

type Issue = { path: PropertyKey[]; message: string }

/** The `name` of an entry, only when it is a valid name, so no other value from the file reaches a message. */
const safeEntryName = (raw: unknown, index: number): string | undefined => {
  const entries = (raw as { collectors?: unknown })?.collectors
  const name = Array.isArray(entries) ? (entries[index] as { name?: unknown } | undefined)?.name : undefined
  return typeof name === "string" && COLLECTOR_NAME_PATTERN.test(name) ? name : undefined
}

const describeIssue = (raw: unknown, { path: issuePath, message }: Issue): string => {
  if (issuePath[0] === "collectors" && typeof issuePath[1] === "number") {
    const index = issuePath[1]
    const name = safeEntryName(raw, index)
    const field = issuePath.slice(2).map(String).join(".")
    return `collectors[${index}]${name ? ` ("${name}")` : ""}${field ? ` ${field}` : ""}: ${message}`
  }
  return `${issuePath.length > 0 ? issuePath.map(String).join(".") : "file"}: ${message}`
}

/**
 * zod puts the offending key in "unrecognized key" messages. A key is part of
 * the schema shape the operator wrote, never a secret value, so keep it.
 */
const issuesOf = (error: z.ZodError): Issue[] => error.issues.map((issue) => ({
  path: issue.path,
  message: issue.code === "unrecognized_keys"
    ? `unknown key ${issue.keys.map((key) => JSON.stringify(key)).join(", ")}`
    : issue.code === "invalid_union" || issue.code === "invalid_value"
      ? issue.message
      // zod can put the received value in a type message. Drop it.
      : issue.message.replace(/,?\s*received .*$/i, "").trim() || "is not valid",
}))

/**
 * Check a parsed collector file and return its entries.
 *
 * @param raw - the value of the YAML document. `null` (an empty file) means
 *   no collector.
 * @param file - the file path, for messages.
 */
export function parseCollectorFile(raw: unknown, file: string): CollectorEntry[] {
  if (raw === null || raw === undefined) return []
  const parsed = fileSchema.safeParse(raw)
  if (!parsed.success) {
    const lines = issuesOf(parsed.error).map((issue) => `  ${describeIssue(raw, issue)}`)
    throw new CollectorFileError(`The collector file ${file} is not valid:\n${lines.join("\n")}`)
  }
  const seen = new Map<string, number>()
  parsed.data.collectors.forEach(({ name }, index) => {
    const first = seen.get(name)
    if (first !== undefined) {
      throw new CollectorFileError(
        `The collector file ${file} is not valid:\n  collectors[${index}] ("${name}") name: duplicate of collectors[${first}]`,
      )
    }
    seen.set(name, index)
  })
  return parsed.data.collectors
}

/**
 * Read and check the collector file. No path, or no file at the path, means
 * no collector.
 */
export function loadCollectorFile(file: string | undefined): CollectorEntry[] {
  if (!file) return []
  let text: string
  try {
    text = fs.readFileSync(file, "utf8")
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return []
    throw new CollectorFileError(`Cannot read the collector file ${file}: ${(err as NodeJS.ErrnoException).code ?? "error"}`)
  }
  const doc = YAML.parseDocument(text, { prettyErrors: false })
  if (doc.errors.length > 0) {
    const lines = doc.errors.map((err) => `  line ${(err.linePos?.[0]?.line ?? "?")}: ${err.code}`)
    throw new CollectorFileError(`The collector file ${file} is not valid YAML:\n${lines.join("\n")}`)
  }
  return parseCollectorFile(doc.toJS(), file)
}

/**
 * The path of the collector file: `VALKEY_ADMIN_COLLECTORS_FILE`, else
 * `<userData>/collectors.yml` in Electron, else none.
 */
export function resolveCollectorFilePath({ userDataDir }: { userDataDir?: string }): string | undefined {
  const fromEnv = process.env[COLLECTORS_FILE_ENV]
  if (fromEnv) return fromEnv
  return userDataDir ? path.join(userDataDir, ELECTRON_COLLECTORS_FILE) : undefined
}

/**
 * Read the password of a collector from its source, each time it is called.
 * Returns `undefined` for IAM. Throws with the source name, never the value,
 * when the source is missing or empty.
 */
export function readCollectorPassword(auth: CollectorAuth): string | undefined {
  if (auth.type !== "password") return undefined
  if (auth.passwordEnv !== undefined) {
    const value = process.env[auth.passwordEnv]
    if (!value) throw new Error(`The password variable ${auth.passwordEnv} is not set or is empty`)
    return value
  }
  let value: string
  try {
    value = fs.readFileSync(auth.passwordFile!, "utf8").replace(/\r?\n$/, "")
  } catch (err) {
    throw new Error(`Cannot read the password file ${auth.passwordFile}: ${(err as NodeJS.ErrnoException).code ?? "error"}`)
  }
  if (!value) throw new Error(`The password file ${auth.passwordFile} is empty`)
  return value
}
