import { afterEach, describe, it } from "node:test"
import assert from "node:assert"
import { EventEmitter } from "node:events"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { startConfiguredCollectors, stopConfiguredCollectors } from "../collectors"
import { mcpChildEnv } from "../mcp-process"
import { __test__ as orchestrator } from "../metrics-orchestrator"

const SERVER_ENV = {
  VALKEY_ADMIN_MCP_TOKEN: "t".repeat(64),
  VALKEY_ADMIN_MCP_PASSWORD: "mcp-target-password",
  VALKEY_ADMIN_MCP_TARGETS: "prod=valkey:6379",
  VALKEY_ADMIN_WS_TOKEN: "ws-token",
  PROD_COLLECTOR_PASSWORD: "prod-collector-password",
  HOME: "/home/app",
}

const fakeSpawn = () => Object.assign(new EventEmitter(), { pid: 1, stderr: new EventEmitter(), kill: () => true })

describe("startConfiguredCollectors and the env of the other children", () => {
  const saved = { ...process.env }
  let dir: string | undefined

  const withFile = (text: string | undefined) => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "collectors-test-"))
    const file = path.join(dir, "collectors.yml")
    if (text !== undefined) fs.writeFileSync(file, text)
    Object.assign(process.env, SERVER_ENV, { VALKEY_ADMIN_COLLECTORS_FILE: file, DATA_DIR: path.join(dir, "data") })
  }

  afterEach(() => {
    stopConfiguredCollectors()
    for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name]
    Object.assign(process.env, saved)
    if (dir) fs.rmSync(dir, { recursive: true, force: true })
    dir = undefined
  })

  for (const [label, text] of [
    ["no collector file", undefined],
    ["a collector file", [
      "collectors:",
      "  - name: prod",
      "    seed: { host: 127.0.0.1, port: 6379 }",
      "    auth: { type: password, username: va_collector, passwordEnv: PROD_COLLECTOR_PASSWORD }",
      "",
    ].join("\n")],
  ] as const) {
    it(`keeps the MCP token and the MCP target password in the MCP child, with ${label}`, () => {
      withFile(text)
      startConfiguredCollectors(8080, { spawn: fakeSpawn as never })
      const env = mcpChildEnv()
      assert.strictEqual(env.VALKEY_ADMIN_MCP_TOKEN, SERVER_ENV.VALKEY_ADMIN_MCP_TOKEN)
      assert.strictEqual(env.VALKEY_ADMIN_MCP_PASSWORD, SERVER_ENV.VALKEY_ADMIN_MCP_PASSWORD)
      assert.strictEqual(env.VALKEY_ADMIN_MCP_TARGETS, SERVER_ENV.VALKEY_ADMIN_MCP_TARGETS)
      assert.strictEqual(env.PROD_COLLECTOR_PASSWORD, text === undefined ? SERVER_ENV.PROD_COLLECTOR_PASSWORD : undefined)
    })
  }

  it("gives a per-user collector no collector password and no token", () => {
    withFile([
      "collectors:",
      "  - name: prod",
      "    seed: { host: 127.0.0.1, port: 6379 }",
      "    auth: { type: password, username: va_collector, passwordEnv: PROD_COLLECTOR_PASSWORD }",
      "",
    ].join("\n"))
    startConfiguredCollectors(8080, { spawn: fakeSpawn as never })
    const env = orchestrator.userCollectorBaseEnv()
    for (const name of ["PROD_COLLECTOR_PASSWORD", "VALKEY_ADMIN_MCP_TOKEN", "VALKEY_ADMIN_MCP_PASSWORD", "VALKEY_ADMIN_WS_TOKEN"]) {
      assert.strictEqual(env[name], undefined, name)
    }
    assert.strictEqual(env.HOME, SERVER_ENV.HOME)
  })
})
