import { describe, it, beforeEach, afterEach, mock } from "node:test"
import assert from "node:assert"
import {
  ORCHESTRATOR_AUTH_DOMAIN,
  ORCHESTRATOR_AUTH_HEADER,
  ORCHESTRATOR_AUTH_WINDOW_ENV,
  createOrchestratorAuthCredential
} from "valkey-common"
import { __test__ } from "../metrics-orchestrator"
import type { Request, Response } from "express"

const SUBJECT = "collector:prod"
const KEY = "a".repeat(64)
const URI = "http://127.0.0.1:54321"

const makeRes = () => {
  const captured: { statusCode: number; body?: unknown } = { statusCode: 200 }
  const res = {
    status(code: number) {
      captured.statusCode = code
      return res
    },
    send(body?: unknown) {
      captured.body = body
      return res
    },
    sendStatus(code: number) {
      captured.statusCode = code
      return res
    },
  }
  return { res: res as unknown as Response, captured }
}

const makeReq = (body: unknown, credential?: string | string[]) => ({
  body,
  headers: credential === undefined ? {} : { [ORCHESTRATOR_AUTH_HEADER]: credential },
}) as unknown as Request

const signRegister = (fields: { subject?: string; metricsServerUri?: string; timestamp?: number } = {}, key = KEY) =>
  createOrchestratorAuthCredential(key, ORCHESTRATOR_AUTH_DOMAIN.REGISTER, {
    subject: SUBJECT, metricsServerUri: URI, timestamp: Date.now(), ...fields,
  }) as string

const signPing = (fields: { subject?: string; timestamp?: number } = {}, key = KEY) =>
  createOrchestratorAuthCredential(key, ORCHESTRATOR_AUTH_DOMAIN.PING, {
    subject: SUBJECT, timestamp: Date.now(), ...fields,
  }) as string

/**
 * The register and ping routes of the configured collectors. Each child signs
 * with the key that the supervisor gave it, under `collector:<name>`.
 */
describe("collector register and ping routes", () => {
  let registered: Array<[string, string]>
  let pinged: string[]

  beforeEach(() => {
    registered = []
    pinged = []
    __test__.setCollectorRegistry({
      keyOf: (name: string) => (name === "prod" ? KEY : undefined),
      onRegister: (name: string, uri: string) => { registered.push([name, uri]); return true },
      onPing: (name: string) => { pinged.push(name); return true },
    })
  })

  afterEach(() => {
    mock.restoreAll()
    __test__.setCollectorRegistry(undefined)
    delete process.env[ORCHESTRATOR_AUTH_WINDOW_ENV]
  })

  const register = (body: unknown, credential?: string | string[]) => {
    const { res, captured } = makeRes()
    __test__.handleRegister(makeReq(body, credential), res)
    return captured
  }

  const ping = (body: unknown, credential?: string | string[]) => {
    const { res, captured } = makeRes()
    __test__.handlePing(makeReq(body, credential), res)
    return captured
  }

  describe("POST /orchestrator/register", () => {
    it("accepts a correctly signed registration and records the advertised URI", () => {
      const timestamp = Date.now()
      const captured = register({ nodeId: SUBJECT, metricsServerUri: URI, pid: 99, timestamp }, signRegister({ timestamp }))
      assert.strictEqual(captured.statusCode, 200)
      assert.strictEqual(captured.body, "Registered node")
      assert.deepStrictEqual(registered, [["prod", URI]])
    })

    it("rejects an unsigned registration", () => {
      const captured = register({ nodeId: SUBJECT, metricsServerUri: "http://attacker.example/" })
      assert.strictEqual(captured.statusCode, 401)
      assert.strictEqual(captured.body, "Unauthorized")
      assert.deepStrictEqual(registered, [])
    })

    it("rejects a captured credential replayed with a substituted URI", () => {
      const timestamp = Date.now()
      const captured = register({ nodeId: SUBJECT, metricsServerUri: "http://127.0.0.1:1/", timestamp }, signRegister({ timestamp }))
      assert.strictEqual(captured.statusCode, 401)
      assert.deepStrictEqual(registered, [])
    })

    it("rejects a credential signed with another key, and a ping credential", () => {
      const timestamp = Date.now()
      assert.strictEqual(register({ nodeId: SUBJECT, metricsServerUri: URI, timestamp }, signRegister({ timestamp },
        "b".repeat(64))).statusCode, 401)
      assert.strictEqual(register({ nodeId: SUBJECT, metricsServerUri: URI, timestamp }, signPing({ timestamp })).statusCode, 401)
      assert.deepStrictEqual(registered, [])
    })

    it("rejects a credential outside the freshness window, and honours ORCHESTRATOR_AUTH_WINDOW_MS", () => {
      const timestamp = Date.now() - 120_000
      assert.strictEqual(register({ nodeId: SUBJECT, metricsServerUri: URI, timestamp }, signRegister({ timestamp })).statusCode, 401)
      process.env[ORCHESTRATOR_AUTH_WINDOW_ENV] = "300000"
      assert.strictEqual(register({ nodeId: SUBJECT, metricsServerUri: URI, timestamp }, signRegister({ timestamp })).statusCode, 200)
    })

    it("answers 401, not 404, for an unknown collector", () => {
      const timestamp = Date.now()
      const subject = "collector:other"
      const captured = register({ nodeId: subject, metricsServerUri: URI, timestamp }, signRegister({ subject, timestamp }))
      assert.strictEqual(captured.statusCode, 401)
      assert.strictEqual(captured.body, "Unauthorized")
    })

    it("rejects a duplicated credential header and a missing body", () => {
      const timestamp = Date.now()
      const credential = signRegister({ timestamp })
      assert.strictEqual(register({ nodeId: SUBJECT, metricsServerUri: URI, timestamp }, [credential, credential]).statusCode, 401)
      assert.strictEqual(register(undefined).statusCode, 401)
      assert.deepStrictEqual(registered, [])
    })

    it("rejects a signed URI that is not loopback, not http(s), or has a path, a query or a fragment, with 400", () => {
      for (const metricsServerUri of [
        "file:///etc/passwd", "not a url", "http://127.0.0.1:54321/metrics", "http://127.0.0.1:54321/?x=1",
        "http://169.254.169.254/", "http://internal-service:8080/", "http://10.0.0.9:41000",
      ]) {
        const timestamp = Date.now()
        const captured = register({ nodeId: SUBJECT, metricsServerUri, timestamp }, signRegister({ metricsServerUri, timestamp }))
        assert.strictEqual(captured.statusCode, 400, metricsServerUri)
      }
      assert.deepStrictEqual(registered, [])
    })

    it("accepts a loopback URI as 127.0.0.1 with a root path, localhost or IPv6 loopback", () => {
      for (const metricsServerUri of ["http://127.0.0.1:54321/", "http://localhost:54321/", "http://[::1]:54321/"]) {
        const timestamp = Date.now()
        const captured = register({ nodeId: SUBJECT, metricsServerUri, timestamp }, signRegister({ metricsServerUri, timestamp }))
        assert.strictEqual(captured.statusCode, 200, metricsServerUri)
      }
    })

    it("never writes credential material to the log", () => {
      const logged: string[] = []
      const capture = (...args: unknown[]) => { logged.push(args.map(String).join(" ")) }
      mock.method(console, "log", capture)
      mock.method(console, "warn", capture)
      const timestamp = Date.now()
      const credential = signRegister({ timestamp })
      register({ nodeId: SUBJECT, metricsServerUri: URI, timestamp }, credential)
      register({ nodeId: SUBJECT, metricsServerUri: "http://attacker.example/", timestamp }, credential)
      assert.ok(logged.length > 0)
      for (const line of logged) {
        assert.ok(!line.includes(credential), `credential leaked into log: ${line}`)
        assert.ok(!line.includes(KEY), `key leaked into log: ${line}`)
      }
    })

    it("rejects a subject that is not a collector name, without logging the value", () => {
      const logged: string[] = []
      const capture = (...args: unknown[]) => { logged.push(args.map(String).join(" ")) }
      mock.method(console, "warn", capture)
      mock.method(console, "log", capture)
      for (const subject of [
        "evil\nCollector prod registered at http://attacker.example/", "127-0-0-1-6379", "collector:", "collector:Prod",
        "collector:__proto__", `collector:${"a".repeat(40)}`, "collector:a b", "", "a".repeat(100_000), undefined, null, 42, {}, [], true,
      ]) {
        assert.strictEqual(register({ nodeId: subject, metricsServerUri: URI }).statusCode, 401, JSON.stringify(subject)?.slice(0, 40))
      }
      for (const line of logged) {
        assert.ok(!line.includes("\n"), `log record must not be forgeable: ${JSON.stringify(line)}`)
        assert.ok(!line.includes("attacker.example"), `untrusted value must not be logged: ${line}`)
      }
      assert.deepStrictEqual(registered, [])
    })

    it("rejects a collector whose child is not running", () => {
      __test__.setCollectorRegistry({ keyOf: () => KEY, onRegister: () => false, onPing: () => false })
      const timestamp = Date.now()
      assert.strictEqual(register({ nodeId: SUBJECT, metricsServerUri: URI, timestamp }, signRegister({ timestamp })).statusCode, 401)
    })
  })

  describe("POST /orchestrator/ping", () => {
    it("accepts a correctly signed ping", () => {
      const timestamp = Date.now()
      assert.strictEqual(ping({ nodeId: SUBJECT, timestamp }, signPing({ timestamp })).statusCode, 200)
      assert.deepStrictEqual(pinged, ["prod"])
    })

    it("rejects an unsigned ping, another key, a registration credential and a stale ping", () => {
      const timestamp = Date.now()
      assert.strictEqual(ping({ nodeId: SUBJECT }).statusCode, 401)
      assert.strictEqual(ping({ nodeId: SUBJECT, timestamp }, signPing({ timestamp }, "b".repeat(64))).statusCode, 401)
      assert.strictEqual(ping({ nodeId: SUBJECT, timestamp }, signRegister({ timestamp })).statusCode, 401)
      const old = Date.now() - 120_000
      assert.strictEqual(ping({ nodeId: SUBJECT, timestamp: old }, signPing({ timestamp: old })).statusCode, 401)
      assert.deepStrictEqual(pinged, [])
    })

    it("rejects a malformed subject without a forgeable log line, and an unknown collector with 401", () => {
      const logged: string[] = []
      mock.method(console, "warn", (...args: unknown[]) => { logged.push(args.map(String).join(" ")) })
      assert.strictEqual(ping({ nodeId: "evil\nforged line" }).statusCode, 401)
      for (const line of logged) assert.ok(!line.includes("\n"), JSON.stringify(line))
      const timestamp = Date.now()
      const subject = "collector:other"
      assert.strictEqual(ping({ nodeId: subject, timestamp }, signPing({ subject, timestamp })).statusCode, 401)
    })
  })
})
