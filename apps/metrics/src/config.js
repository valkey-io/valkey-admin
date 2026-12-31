import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { mergeDeepLeft } from "ramda"
import YAML from "yaml"
import { DEFAULT_COLLECTED_DATABASES, isDatabaseList } from "valkey-common"
import { EPIC_FIELD_BOUNDS } from "../../../common/src/constants.js"
import { isValidPollMs } from "./config-schema.js"
import { EPIC_KINDS, EPIC_NAME_PATTERN, MONITOR } from "./utils/constants.js"

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const cfgPath = process.env.CONFIG_PATH || path.join(__dirname, "..", "config.yml")

let config = null

/**
 * Per-epic retention defaults, applied to any epic missing these fields.
 * @property {number} data_retention_mb   – max disk budget (MB) per epic. Oldest files evicted when exceeded.
 * @property {number} data_retention_days – files older than this (by birthtime) are deleted in the daily cleanup.
 */
const EPIC_DEFAULTS = { data_retention_mb: 10, data_retention_days: 30 }

const DEFAULTS = {
  valkey: {},
  server: { port: 3000, data_dir: "/app/data" },
  collector: { batch_ms: 60000, batch_max: 500 },
  epics: [],
}

/**
 * An epic's `name` is its only identifier: it selects the fetcher and becomes
 * the prefix of the NDJSON files written under `data_dir`. Because it reaches
 * `path.join`, an unsafe name is a hard configuration error rather than
 * something to work around. A name that is merely unrecognised collects nothing (no fetcher matches), 
 * so it is dropped with a warning instead.
 */
const validEpics = (epics) => epics.filter((epic) => {
  const name = epic?.name
  if (typeof name !== "string" || !EPIC_NAME_PATTERN.test(name)) {
    throw new Error(
      `Invalid epic name in ${cfgPath}: ${JSON.stringify(name)}. `
      + "Epic names may only contain lowercase letters, digits and underscores.",
    )
  }
  if (!EPIC_KINDS.includes(name)) {
    console.error(`[config] Ignoring unknown epic "${name}". Known epics: ${EPIC_KINDS.join(", ")}`)
    return false
  }
  return true
})

// A YAML number, or a string that holds one ("5000"). Any other value is NaN.
const toNumber = (raw) => {
  if (typeof raw === "number") return raw
  if (typeof raw === "string" && raw.trim() !== "") return Number(raw)
  return NaN
}

/**
 * The epics with a valid `poll_ms`, with the value as a number.
 *
 * A poll interval of 0, a negative value or a fraction makes the collector
 * poll in a tight loop, and a non-numeric value breaks the export interval.
 * So an epic with an invalid `poll_ms` is dropped with an error, as an
 * unknown epic is. An epic without `poll_ms` keeps its current behavior, and
 * the `monitor` epic does not use `poll_ms`.
 */
const withValidPollMs = (epics) => epics.flatMap((epic) => {
  if (epic.name === MONITOR || epic.poll_ms === undefined) return [epic]
  const pollMs = toNumber(epic.poll_ms)
  if (!isValidPollMs(pollMs)) {
    const { min, max } = EPIC_FIELD_BOUNDS.poll_ms
    console.error(
      `[config] Ignoring epic "${epic.name}": poll_ms must be an integer from ${min} to ${max}, `
      + `not ${JSON.stringify(epic.poll_ms)}.`,
    )
    return []
  }
  return [{ ...epic, poll_ms: pollMs }]
})

/** The `settings` block of one collector file entry, as JSON. The server sets it. */
export const COLLECTOR_SETTINGS_ENV = "VALKEY_ADMIN_COLLECTOR_SETTINGS"

const parseCollectorSettings = (raw) => {
  if (raw === undefined) return {}
  try {
    return JSON.parse(raw) ?? {}
  } catch {
    throw new Error(`${COLLECTOR_SETTINGS_ENV} is not valid JSON`)
  }
}

/**
 * The databases that the bigkeys and hotslots epics scan. The server checked
 * the list, so a list that is not valid here is a bug: it stops the collector.
 */
const collectedDatabases = (settings) => {
  if (settings.databases === undefined) return [...DEFAULT_COLLECTED_DATABASES]
  if (!isDatabaseList(settings.databases)) throw new Error(`${COLLECTOR_SETTINGS_ENV} has a databases list that is not valid`)
  return [...settings.databases]
}

/**
 * Merge the collector file settings onto the epics of `config.yml`.
 *
 * The server checked the block against the same bounds, so a field or epic
 * that is not known, or a value out of bounds, is dropped with a warning.
 * The epic names and field names are read through `Object.hasOwn` checks
 * against known lists, so no name from the block becomes an object key.
 */
const mergeCollectorSettings = (epics, parsed) => {
  const patches = parsed?.epics
  if (patches === undefined) return epics
  if (patches === null || typeof patches !== "object" || Array.isArray(patches)) {
    throw new Error(`${COLLECTOR_SETTINGS_ENV} must have an "epics" object`)
  }
  for (const name of Object.keys(patches)) {
    if (!epics.some((epic) => epic.name === name)) console.warn(`[config] Ignoring collector settings for unknown epic "${name}"`)
  }
  return epics.map((epic) => {
    if (!Object.hasOwn(patches, epic.name)) return epic
    const patch = patches[epic.name]
    if (patch === null || typeof patch !== "object") return epic
    const merged = { ...epic }
    for (const [field, value] of Object.entries(patch)) {
      const bounds = Object.hasOwn(EPIC_FIELD_BOUNDS, field) ? EPIC_FIELD_BOUNDS[field] : undefined
      if (!bounds || !Number.isInteger(value) || value < bounds.min || value > bounds.max) {
        console.warn(`[config] Ignoring collector setting ${epic.name}.${field}`)
        continue
      }
      merged[field] = value
    }
    return merged
  })
}

const loadConfig = () => {
  const text = fs.readFileSync(cfgPath, "utf8")
  const parsed = YAML.parse(text) || {}

  const cfg = mergeDeepLeft(parsed, DEFAULTS)

  // Type guards
  for (const key of ["valkey", "server", "collector"]) {
    if (typeof cfg[key] !== "object" || Array.isArray(cfg[key])) {
      cfg[key] = DEFAULTS[key]
    }
  }
  if (!Array.isArray(cfg.epics)) cfg.epics = []
  const settings = parseCollectorSettings(process.env[COLLECTOR_SETTINGS_ENV])
  cfg.epics = mergeCollectorSettings(
    withValidPollMs(validEpics(cfg.epics)).map((e) => ({ ...EPIC_DEFAULTS, ...e })),
    settings,
  )
  cfg.databases = collectedDatabases(settings)

  if (process.env.PORT) cfg.server.port = Number(process.env.PORT)
  if (process.env.DATA_DIR) cfg.server.data_dir = process.env.DATA_DIR
  if (process.env.BATCH_MS) cfg.collector.batch_ms = Number(process.env.BATCH_MS)
  if (process.env.BATCH_MAX) cfg.collector.batch_max = Number(process.env.BATCH_MAX)

  if (cfg.logging && typeof cfg.logging === "object") {
    if (!process.env.LOG_LEVEL && cfg.logging.level) process.env.LOG_LEVEL = String(cfg.logging.level)
    if (!process.env.LOG_FORMAT && cfg.logging.format) process.env.LOG_FORMAT = String(cfg.logging.format)
  }

  if (cfg.debug_metrics !== undefined && process.env.DEBUG_METRICS === undefined) {
    process.env.DEBUG_METRICS = cfg.debug_metrics ? "1" : "0"
  }

  return cfg
}

const getConfig = () => {
  config ??= loadConfig()
  return config
}

export { getConfig }
