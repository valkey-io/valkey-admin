import { describe, it, mock } from "node:test"
import assert from "node:assert/strict"
import { Batch, ClusterBatch, GlideClusterClient, type GlideClient } from "@valkey/valkey-glide"
import { VALKEY, type KeyMetadata } from "valkey-common"
import { getKeyMetadata } from "../key-metadata"

type MockKey = { type: string; ttl: number; memory: number; length?: number }

type BatchLike = { commands: { argsArray?: { args?: Uint8Array[] } }[] }

const METADATA_ONLY_COMMANDS = new Set(["TYPE", "TTL", "MEMORY", "HLEN", "LLEN", "SCARD", "ZCARD", "XLEN"])

const LENGTH_COMMANDS = new Set(["HLEN", "LLEN", "SCARD", "ZCARD", "XLEN"])

const decode = (batch: BatchLike) =>
  batch.commands.map(({ argsArray }) => (argsArray?.args ?? []).map((arg) => Buffer.from(arg).toString()))

const reply = (store: Record<string, MockKey>, [command, ...args]: string[]) => {
  const key = command === "MEMORY" ? args[1] : args[0]
  const entry = store[key]
  if (command === "TYPE") return entry?.type ?? "none"
  if (command === "TTL") return entry ? entry.ttl : -2
  if (command === "MEMORY") return entry?.memory ?? null
  if (LENGTH_COMMANDS.has(command)) return entry?.length ?? 0
  throw new Error(`Unexpected command ${command}`)
}

const createMockClient = (store: Record<string, MockKey>, client: object = {}) => {
  const sent: string[][] = []
  const exec = mock.fn(async (batch: BatchLike, raiseOnError: boolean) => {
    assert.equal(raiseOnError, true)
    const commands = decode(batch)
    sent.push(...commands)
    return commands.map((command) => reply(store, command))
  })
  return { client: Object.assign(client, { exec }) as unknown as GlideClient, exec, sent }
}

const createMockWs = () => {
  const messages: { type: string; payload: Record<string, unknown> }[] = []
  return { ws: { send: (message: string) => messages.push(JSON.parse(message)) } as never, messages }
}

describe("getKeyMetadata", () => {
  it("returns type, TTL, memory and element count for every key type", async () => {
    const { client, sent } = createMockClient({
      h: { type: "hash", ttl: -1, memory: 100, length: 3 },
      l: { type: "list", ttl: -1, memory: 200, length: 4 },
      s: { type: "set", ttl: -1, memory: 300, length: 5 },
      z: { type: "zset", ttl: -1, memory: 400, length: 6 },
      x: { type: "stream", ttl: -1, memory: 500, length: 7 },
      str: { type: "string", ttl: 120, memory: 50 },
      json: { type: "ReJSON-RL", ttl: -1, memory: 80 },
    })
    const { ws, messages } = createMockWs()

    await getKeyMetadata(client, ws, { connectionId: "conn", keys: ["h", "l", "s", "z", "x", "str", "json", "missing"] })

    assert.equal(messages.length, 1)
    assert.equal(messages[0].type, VALKEY.KEYS.getKeyMetadataFulfilled)
    assert.equal(messages[0].payload.connectionId, "conn")
    assert.deepEqual(messages[0].payload.keys as KeyMetadata[], [
      { key: "h", exists: true, type: "hash", ttlSeconds: null, memoryBytes: 100, elementCount: 3 },
      { key: "l", exists: true, type: "list", ttlSeconds: null, memoryBytes: 200, elementCount: 4 },
      { key: "s", exists: true, type: "set", ttlSeconds: null, memoryBytes: 300, elementCount: 5 },
      { key: "z", exists: true, type: "zset", ttlSeconds: null, memoryBytes: 400, elementCount: 6 },
      { key: "x", exists: true, type: "stream", ttlSeconds: null, memoryBytes: 500, elementCount: 7 },
      { key: "str", exists: true, type: "string", ttlSeconds: 120, memoryBytes: 50, elementCount: null },
      { key: "json", exists: true, type: "ReJSON-RL", ttlSeconds: null, memoryBytes: 80, elementCount: null },
      { key: "missing", exists: false, type: null, ttlSeconds: null, memoryBytes: null, elementCount: null },
    ])
    assert.deepEqual(
      sent.filter(([command]) => !METADATA_ONLY_COMMANDS.has(command)),
      [],
      "only metadata commands may be sent, never commands that read values",
    )
  })

  it("skips the element count batch when no key is a collection", async () => {
    const { client, exec } = createMockClient({ str: { type: "string", ttl: -1, memory: 50 } })
    const { ws, messages } = createMockWs()

    await getKeyMetadata(client, ws, { connectionId: "conn", keys: ["str", "missing"] })

    assert.equal(exec.mock.callCount(), 1)
    assert.equal(messages[0].type, VALKEY.KEYS.getKeyMetadataFulfilled)
  })

  it("uses a standalone batch for a standalone client and a cluster batch for a cluster client", async () => {
    const standalone = createMockClient({ h: { type: "hash", ttl: -1, memory: 10, length: 1 } })
    await getKeyMetadata(standalone.client, createMockWs().ws, { connectionId: "conn", keys: ["h"] })
    assert.ok(standalone.exec.mock.calls.every(({ arguments: [batch] }) => batch instanceof Batch))

    const cluster = createMockClient({ h: { type: "hash", ttl: -1, memory: 10, length: 1 } }, Object.create(GlideClusterClient.prototype))
    await getKeyMetadata(cluster.client, createMockWs().ws, { connectionId: "conn", keys: ["h"] })
    assert.equal(cluster.exec.mock.callCount(), 2)
    assert.ok(cluster.exec.mock.calls.every(({ arguments: [batch] }) => batch instanceof ClusterBatch))
  })

  it("sends the Valkey error back instead of swallowing it", async () => {
    const client = {
      exec: mock.fn(async () => {
        throw new Error("NOPERM User mcp has no permissions to run the 'memory|usage' command")
      }),
    } as unknown as GlideClient
    const { ws, messages } = createMockWs()
    const consoleError = mock.method(console, "error", () => {})

    await getKeyMetadata(client, ws, { connectionId: "conn", keys: ["k"] })

    consoleError.mock.restore()
    assert.deepEqual(messages, [{
      type: VALKEY.KEYS.getKeyMetadataFailed,
      payload: { connectionId: "conn", error: "NOPERM User mcp has no permissions to run the 'memory|usage' command" },
    }])
  })
})
