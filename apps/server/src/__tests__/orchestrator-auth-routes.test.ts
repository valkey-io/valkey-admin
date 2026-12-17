import { describe, it, beforeEach, afterEach, mock } from "node:test"
import assert from "node:assert"
import {
  ORCHESTRATOR_AUTH_DOMAIN,
  ORCHESTRATOR_AUTH_HEADER,
  ORCHESTRATOR_AUTH_WINDOW_ENV,
  createOrchestratorAuthCredential
} from "valkey-common"
import http from "node:http"
import express from "express"
import rateLimit from "express-rate-limit"
import { __test__, createMetricsOrchestratorRouter } from "../metrics-orchestrator"
import type { AddressInfo } from "node:net"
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

// A ping credential, which the register route must refuse (domain separation).
const signPing = (fields: { subject?: string; timestamp?: number } = {}, key = KEY) =>
  createOrchestratorAuthCredential(key, ORCHESTRATOR_AUTH_DOMAIN.PING, {
    subject: SUBJECT, timestamp: Date.now(), ...fields,
  }) as string

/**
 * The register route of the configured collectors. Each child signs with the
 * key that the supervisor gave it, under `collector:<name>`.
 */
describe("collector register route", () => {
  let registered: Array<[string, string]>

  beforeEach(() => {
    registered = []
    __test__.resetRejectLog()
    __test__.setCollectorRegistry({
      keyOf: (name: string) => (name === "prod" ? KEY : undefined),
      onRegister: (name: string, uri: string) => { registered.push([name, uri]); return true },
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
      __test__.setCollectorRegistry({ keyOf: () => KEY, onRegister: () => false })
      const timestamp = Date.now()
      assert.strictEqual(register({ nodeId: SUBJECT, metricsServerUri: URI, timestamp }, signRegister({ timestamp })).statusCode, 401)
    })
  })

  describe("the rate limit", () => {
    /** A real Express app with the router and a limit of `max` requests per minute. */
    const startApp = async (max: number) => {
      const app = express()
      const limiter = rateLimit({ windowMs: 60_000, max, standardHeaders: true, legacyHeaders: false })
      app.use("/orchestrator", createMetricsOrchestratorRouter(limiter))
      const server = http.createServer(app)
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
      const { port } = server.address() as AddressInfo
      const post = (body: unknown, credential?: string) => fetch(`http://127.0.0.1:${port}/orchestrator/register`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(credential && { [ORCHESTRATOR_AUTH_HEADER]: credential }) },
        body: typeof body === "string" ? body : JSON.stringify(body),
      })
      return { post, close: () => new Promise((resolve) => server.close(resolve)) }
    }

    it("lets a signed register pass after unsigned requests used up the limit", async () => {
      mock.method(console, "warn", () => {})
      mock.method(console, "log", () => {})
      const app = await startApp(5)
      try {
        for (let i = 0; i < 5; i++) assert.strictEqual((await app.post({ nodeId: SUBJECT, metricsServerUri: URI })).status, 401)
        assert.strictEqual((await app.post({ nodeId: SUBJECT, metricsServerUri: URI })).status, 429)
        const timestamp = Date.now()
        const signed = await app.post({ nodeId: SUBJECT, metricsServerUri: URI, timestamp }, signRegister({ timestamp }))
        assert.strictEqual(signed.status, 200)
        assert.deepStrictEqual(registered, [["prod", URI]])
      } finally {
        await app.close()
      }
    })

    it("counts a request with a credential of another key, so it cannot skip the limit", async () => {
      mock.method(console, "warn", () => {})
      const app = await startApp(2)
      try {
        const timestamp = Date.now()
        const forged = signRegister({ timestamp }, "b".repeat(64))
        const statuses = []
        for (let i = 0; i < 3; i++) statuses.push((await app.post({ nodeId: SUBJECT, metricsServerUri: URI, timestamp }, forged)).status)
        assert.deepStrictEqual(statuses, [401, 401, 429])
      } finally {
        await app.close()
      }
    })

    it("refuses a body over the limit with 413, counts it, and logs no stack trace", async () => {
      const errors: string[] = []
      mock.method(console, "warn", () => {})
      mock.method(console, "error", (...args: unknown[]) => { errors.push(args.map(String).join(" ")) })
      const app = await startApp(1)
      try {
        const big = { nodeId: SUBJECT, metricsServerUri: URI, pad: "x".repeat(5000) }
        assert.strictEqual((await app.post(big)).status, 413)
        assert.strictEqual((await app.post(big)).status, 429)
        assert.strictEqual((await app.post("{not json")).status, 429)
        assert.deepStrictEqual(errors, [])
      } finally {
        await app.close()
      }
    })
  })

  describe("the log of rejected requests", () => {
    it("writes the first line of each minute, and gives the count of the others in the next line", () => {
      const logged: string[] = []
      mock.method(console, "warn", (line: string) => { logged.push(line) })
      __test__.rejected("first", 1_000_000)
      for (let i = 0; i < 2000; i++) __test__.rejected("flood", 1_000_000 + i)
      assert.deepStrictEqual(logged, ["first"])
      __test__.rejected("later", 1_000_000 + 60_000)
      assert.deepStrictEqual(logged, ["first", "later (and 2000 more rejected requests since the last line)"])
    })
  })
})
