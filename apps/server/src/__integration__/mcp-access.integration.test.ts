import { before, describe, it } from "node:test"
import assert from "node:assert/strict"
import { createAdminClient } from "../../../mcp/src/admin-client"
import { registerCommandLogs } from "../../../mcp/src/tools/command-logs"
import { registerServerInfo } from "../../../mcp/src/tools/server-info"
import { NotReadyError } from "../../../mcp/src/tools/not-ready"
import { RESTRICTED_USER, WS_URL } from "./harness/fixture"
import type { McpServer } from "@modelcontextprotocol/server"

/**
 * The MCP tools against the compose stack: the real admin client, as the MCP
 * child uses it, with each tool's access check on the server. `appuser` may
 * read command logs. `restricted` has no `COMMANDLOG`, so the tool gets the
 * denial and the server sends no data.
 */
type Handler = (input: Record<string, unknown>) => Promise<{ structuredContent: Record<string, unknown> }>

const SEED = { host: "valkey-7001", port: 7001, useTLS: false }
// The compose server has no origin allowlist, so the client sends the same origin as a browser tab.
const ENDPOINT = { url: WS_URL, origin: "http://localhost:8080" }

const toolsFor = (user: { username: string; password: string }) => {
  const handlers: Record<string, Handler> = {}
  const server = { registerTool: (name: string, _config: unknown, handler: Handler) => { handlers[name] = handler } }
  const admin = createAdminClient({ ...SEED, ...user }, ENDPOINT)
  registerCommandLogs(server as unknown as McpServer, admin)
  registerServerInfo(server as unknown as McpServer, admin)
  return handlers
}

/** Run a tool call until the collector is ready, for at most 60 s. */
const whenReady = async <T>(call: () => Promise<T>): Promise<T> => {
  const deadline = Date.now() + 60_000
  for (;;) {
    try {
      return await call()
    } catch (err) {
      if (!(err instanceof NotReadyError) || Date.now() > deadline) throw err
      await new Promise((r) => setTimeout(r, 1000))
    }
  }
}

describe("integration / MCP tools and the access check", () => {
  let appuser: Record<string, Handler>
  let restricted: Record<string, Handler>

  before(() => {
    appuser = toolsFor({ username: "appuser", password: "admin" })
    restricted = toolsFor(RESTRICTED_USER)
  })

  it("gives appuser the command logs of the cluster", async () => {
    const result = await whenReady(() => appuser.get_command_logs({ type: "slow", count: 5 }))
    assert.equal(result.structuredContent.type, "slow")
    assert.ok(Array.isArray(result.structuredContent.entries))
    assert.deepEqual(result.structuredContent.nodeErrors, [])
  })

  it("gives restricted a denied error that names the command and the node, and no data", async () => {
    await assert.rejects(
      whenReady(() => restricted.get_command_logs({ type: "slow", count: 5 })),
      (err: Error) => {
        assert.match(err.message, /Valkey user restricted does not have the privileges/)
        assert.match(err.message, /commandlog\|get/)
        assert.match(err.message, /node valkey-700[1-6]:700[1-6]/)
        return true
      },
    )
  })

  it("gives restricted the server info of the seed node, which its dashboard rights allow", async () => {
    const result = await whenReady(() => restricted.get_server_info({}))
    const info = result.structuredContent.info as Record<string, unknown>
    assert.equal(info.tcp_port, "7001")
  })
})
