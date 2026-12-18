import { describe, it, beforeEach, afterEach } from "node:test"
import assert from "node:assert"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  COLLECTORS_FILE_ENV,
  CollectorFileError,
  loadCollectorFile,
  parseCollectorFile,
  readCollectorPassword,
  resolveCollectorFilePath
} from "../collector-file"

const SECRET = "s3cr3t-value-never-in-errors"

const valid = () => ({
  collectors: [
    {
      name: "prod",
      seed: { host: "valkey-prod.internal", port: 6379 },
      tls: { enabled: true, verify: true },
      auth: { type: "password", username: "va_collector", passwordFile: "/run/secrets/va" },
      settings: {
        epics: {
          memory: { poll_ms: 5000, data_retention_mb: 15, data_retention_days: 5 },
          monitor: { monitoringDuration: 10000, monitoringInterval: 10000, maxCommandsPerRun: 1000000 },
        },
      },
    },
    {
      name: "cache",
      seed: { host: "cache.example.internal", port: 6380 },
      tls: { enabled: true },
      auth: { type: "iam", username: "va-collector", region: "us-east-1", replicationGroupId: "cache-rg" },
    },
  ],
})

const withEntry = (patch: Record<string, unknown>, index = 0) => {
  const file = valid()
  file.collectors[index] = { ...file.collectors[index], ...patch } as never
  return file
}

const assertInvalid = (input: unknown, ...fragments: RegExp[]) => {
  assert.throws(() => parseCollectorFile(input, "/etc/collectors.yml"), (err: unknown) => {
    assert.ok(err instanceof CollectorFileError, `not a CollectorFileError: ${String(err)}`)
    assert.match(err.message, /\/etc\/collectors\.yml/)
    for (const fragment of fragments) assert.match(err.message, fragment)
    assert.doesNotMatch(err.message, new RegExp(SECRET))
    return true
  })
}

describe("parseCollectorFile", () => {
  it("accepts a valid file and returns a typed list", () => {
    const collectors = parseCollectorFile(valid(), "f")
    assert.strictEqual(collectors.length, 2)
    assert.deepStrictEqual(collectors[0].seed, { host: "valkey-prod.internal", port: 6379 })
    assert.deepStrictEqual(collectors[0].tls, { enabled: true, verify: true })
    assert.strictEqual(collectors[0].auth.type, "password")
    assert.deepStrictEqual(collectors[1].tls, { enabled: true, verify: true })
    assert.strictEqual(collectors[1].settings, undefined)
  })

  it("defaults TLS to off", () => {
    const collectors = parseCollectorFile(withEntry({ tls: undefined }), "f")
    assert.deepStrictEqual(collectors[0].tls, { enabled: false, verify: true })
  })

  it("accepts an empty list and a file with no entries", () => {
    assert.deepStrictEqual(parseCollectorFile({ collectors: [] }, "f"), [])
    assert.deepStrictEqual(parseCollectorFile(null, "f"), [])
  })

  for (const name of ["Prod", "-prod", "_prod", "a".repeat(64), "pro d", "", "pröd"]) {
    it(`rejects the name ${JSON.stringify(name)}`, () => {
      assertInvalid(withEntry({ name }), /collectors\[0\]/, /name/)
    })
  }

  it("rejects a name of 40 hex characters, which looks like a Valkey node id", () => {
    assertInvalid(withEntry({ name: "a".repeat(40) }), /name/, /40 hex/)
  })

  it("accepts a name of 63 characters and a name with - and _", () => {
    assert.strictEqual(parseCollectorFile(withEntry({ name: `a${"b".repeat(62)}` }), "f")[0].name.length, 63)
    assert.strictEqual(parseCollectorFile(withEntry({ name: "p-1_x" }), "f")[0].name, "p-1_x")
  })

  it("rejects a duplicate name, and names both entries", () => {
    assertInvalid(withEntry({ name: "prod" }, 1), /collectors\[1\]/, /"prod"/, /duplicate/, /collectors\[0\]/)
  })

  it("rejects both passwordFile and passwordEnv", () => {
    assertInvalid(
      withEntry({ auth: { type: "password", username: "u", passwordFile: "/x", passwordEnv: "VA_PW" } }),
      /"prod"/, /auth/, /passwordFile or passwordEnv/,
    )
  })

  it("rejects a password auth with no password source", () => {
    assertInvalid(withEntry({ auth: { type: "password", username: "u" } }), /"prod"/, /auth/, /passwordFile or passwordEnv/)
  })

  it("rejects a password in the file", () => {
    assertInvalid(withEntry({ auth: { type: "password", username: "u", password: SECRET } }), /"prod"/, /password/)
  })

  it("rejects an unknown key at each level", () => {
    assertInvalid({ ...valid(), extra: 1 }, /extra/)
    assertInvalid(withEntry({ color: "blue" }), /"prod"/, /color/)
    assertInvalid(withEntry({ seed: { host: "h", port: 1, user: "x" } }), /"prod"/, /seed/)
    assertInvalid(withEntry({ settings: { epics: {}, server: { data_dir: "/tmp" } } }), /"prod"/, /server/)
  })

  it("rejects a settings value out of bounds, with the field name", () => {
    assertInvalid(withEntry({ settings: { epics: { memory: { poll_ms: 10 } } } }), /"prod"/, /settings\.epics\.memory\.poll_ms/)
    assertInvalid(withEntry({ settings: { epics: { monitor: { maxCommandsPerRun: 0 } } } }), /maxCommandsPerRun/)
    assertInvalid(withEntry({ settings: { epics: { monitor: { maxRunMs: 59_999 } } } }), /settings\.epics\.monitor\.maxRunMs/)
    assertInvalid(withEntry({ settings: { epics: { monitor: { maxRunMs: 86_400_001 } } } }), /maxRunMs/)
  })

  it("accepts maxRunMs for the monitor epic, from 1 minute to 1 day", () => {
    for (const maxRunMs of [60_000, 900_000, 86_400_000]) {
      const [entry] = parseCollectorFile(withEntry({ settings: { epics: { monitor: { maxRunMs } } } }), "/f")
      assert.strictEqual((entry.settings?.epics?.monitor as { maxRunMs?: number }).maxRunMs, maxRunMs)
    }
  })

  it("rejects an unknown epic name and a prototype key", () => {
    assertInvalid(withEntry({ settings: { epics: { bogus: { poll_ms: 5000 } } } }), /bogus/)
    assertInvalid(withEntry({ settings: { epics: JSON.parse("{\"__proto__\": {\"poll_ms\": 5000}}") } }), /__proto__/)
  })

  it("accepts the key scan epics with a topN, and the databases to scan", () => {
    const [entry] = parseCollectorFile(withEntry({
      settings: { databases: [0, 3], epics: { bigkeys: { poll_ms: 600000, topN: 100 }, hotslots: { topN: 500 } } },
    }), "/etc/collectors.yml")
    assert.deepStrictEqual(entry.settings?.databases, [0, 3])
    assert.strictEqual(entry.settings?.epics?.bigkeys?.topN, 100)
  })

  it("rejects a topN out of bounds, and a databases list that is empty, too long, repeated or not of database numbers", () => {
    assertInvalid(withEntry({ settings: { epics: { bigkeys: { topN: 501 } } } }), /settings\.epics\.bigkeys\.topN/)
    assertInvalid(withEntry({ settings: { epics: { hotslots: { topN: 0 } } } }), /topN/)
    for (const databases of [[], [0, 0], [-1], [1.5], ["1"], Array.from({ length: 17 }, (_, i) => i)]) {
      assertInvalid(withEntry({ settings: { databases } }), /"prod"/, /settings\.databases/)
    }
  })

  it("rejects gcp-iam without TLS", () => {
    assertInvalid(withEntry({ tls: { enabled: false }, auth: { type: "gcp-iam" } }), /"prod"/, /gcp-iam/, /TLS/)
  })

  it("rejects iam without TLS, and iam without a region or a replication group", () => {
    assertInvalid(withEntry({ tls: undefined }, 1), /"cache"/, /iam/, /TLS/)
    assertInvalid(withEntry({ auth: { type: "iam", username: "u", replicationGroupId: "rg" } }, 1), /"cache"/, /region/)
    assertInvalid(withEntry({ auth: { type: "iam", username: "u", region: "us-east-1" } }, 1), /"cache"/, /replicationGroupId/)
  })

  it("rejects TLS with verify off for IAM", () => {
    assertInvalid(withEntry({ tls: { enabled: true, verify: false } }, 1), /"cache"/, /verify/)
  })

  it("rejects a bad seed port and an empty host", () => {
    assertInvalid(withEntry({ seed: { host: "h", port: 0 } }), /seed\.port/)
    assertInvalid(withEntry({ seed: { host: "h", port: 65536 } }), /seed\.port/)
    assertInvalid(withEntry({ seed: { host: "", port: 6379 } }), /seed\.host/)
  })

  it("rejects a passwordEnv that is not a variable name", () => {
    assertInvalid(withEntry({ auth: { type: "password", username: "u", passwordEnv: "A B" } }), /passwordEnv/)
  })

  it("never puts a value from the file in the error", () => {
    assertInvalid(withEntry({ name: `${SECRET}!` }), /name/)
    assertInvalid(withEntry({ auth: { type: "password", username: SECRET, passwordEnv: `${SECRET} x` } }), /passwordEnv/)
    assertInvalid(withEntry({ auth: { type: SECRET } }), /auth/)
    assertInvalid(withEntry({ seed: { host: "h", port: SECRET } }), /seed\.port/)
    assertInvalid(withEntry({ tls: { enabled: SECRET } }), /tls\.enabled/)
    assertInvalid(withEntry({ settings: { epics: { memory: { poll_ms: SECRET } } } }), /poll_ms/)
    assertInvalid(withEntry({ auth: { type: "password", username: "u", password: SECRET } }), /unknown key "password"/)
  })
})

describe("loadCollectorFile and resolveCollectorFilePath", () => {
  let dir: string
  const saved = { ...process.env }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "collector-file-"))
  })

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
    process.env = { ...saved }
  })

  it("returns no collector when there is no file", () => {
    assert.deepStrictEqual(loadCollectorFile(path.join(dir, "missing.yml")), [])
    assert.deepStrictEqual(loadCollectorFile(undefined), [])
  })

  it("reads a YAML file", () => {
    const file = path.join(dir, "collectors.yml")
    fs.writeFileSync(file, [
      "collectors:",
      "  - name: prod",
      "    seed: { host: 127.0.0.1, port: 7001 }",
      "    auth: { type: password, username: va_collector, passwordEnv: VA_PROD_PW }",
    ].join("\n"))
    const [collector] = loadCollectorFile(file)
    assert.strictEqual(collector.name, "prod")
    assert.deepStrictEqual(collector.auth, { type: "password", username: "va_collector", passwordEnv: "VA_PROD_PW" })
  })

  it("names the file and the line for a YAML syntax error", () => {
    const file = path.join(dir, "collectors.yml")
    fs.writeFileSync(file, "collectors:\n  - name: [prod\n")
    assert.throws(() => loadCollectorFile(file), (err: unknown) =>
      err instanceof CollectorFileError && err.message.includes(file) && /line/.test(err.message))
  })

  it("uses VALKEY_ADMIN_COLLECTORS_FILE when it is set, else the Electron default, else none", () => {
    process.env[COLLECTORS_FILE_ENV] = "/etc/va/collectors.yml"
    assert.strictEqual(resolveCollectorFilePath({ userDataDir: "/u" }), "/etc/va/collectors.yml")
    delete process.env[COLLECTORS_FILE_ENV]
    assert.strictEqual(resolveCollectorFilePath({ userDataDir: "/u" }), path.join("/u", "collectors.yml"))
    assert.strictEqual(resolveCollectorFilePath({}), undefined)
  })
})

describe("readCollectorPassword", () => {
  let dir: string
  const saved = { ...process.env }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "collector-pw-"))
  })

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
    process.env = { ...saved }
  })

  it("reads a password file each time, with no trailing newline", () => {
    const file = path.join(dir, "pw")
    fs.writeFileSync(file, "first\n")
    const auth = { type: "password" as const, username: "u", passwordFile: file }
    assert.strictEqual(readCollectorPassword(auth), "first")
    fs.writeFileSync(file, "second")
    assert.strictEqual(readCollectorPassword(auth), "second")
  })

  it("reads a password variable each time", () => {
    process.env.VA_TEST_PW = "one"
    const auth = { type: "password" as const, username: "u", passwordEnv: "VA_TEST_PW" }
    assert.strictEqual(readCollectorPassword(auth), "one")
    process.env.VA_TEST_PW = "two"
    assert.strictEqual(readCollectorPassword(auth), "two")
  })

  it("throws with the source name and no value when the source is missing or empty", () => {
    process.env.VA_EMPTY = ""
    assert.throws(() => readCollectorPassword({ type: "password", username: "u", passwordEnv: "VA_MISSING" }), /VA_MISSING/)
    assert.throws(() => readCollectorPassword({ type: "password", username: "u", passwordEnv: "VA_EMPTY" }), /VA_EMPTY/)
    assert.throws(() => readCollectorPassword({ type: "password", username: "u", passwordFile: path.join(dir, "none") }), /none/)
  })

  it("returns undefined for IAM", () => {
    assert.strictEqual(readCollectorPassword({ type: "gcp-iam" }), undefined)
  })
})
