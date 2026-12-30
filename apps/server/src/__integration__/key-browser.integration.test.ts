import { after, before, describe, it } from "node:test"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { buildConnectionId, VALKEY } from "valkey-common"
import { WsClient } from "./harness/wsClient"
import { defaultConnectionDetails, WS_URL } from "./harness/fixture"

// Keys seeded by `tools/valkey-cluster/populate.mjs` for database 0.
// Every database `d` carries the same shape under the `db<d>` tag
const SEEDED_STRING_KEYS = ["string:db0:1", "string:db0:2", "string:db0:3", "string:db0:4", "string:db0:5"] as const

describe("integration / key browser", async () => {
  const ws = await WsClient.connect(WS_URL)
  const connectionDetails = defaultConnectionDetails()
  const connectionId = buildConnectionId(connectionDetails.host, connectionDetails.port, 0)
  const testKey = `it:${randomUUID()}:roundtrip`
  const binaryHashKey = `it:${randomUUID()}:binary-hash`

  after(async () => {
    // delete the test keys if still present.
    if (ws && connectionId) {
      for (const key of [testKey, binaryHashKey]) {
        ws.send({
          type: VALKEY.KEYS.deleteKeyRequested,
          payload: { connectionId, key },
        })
      }
    }
    await ws.close()
  })

  it("scans seeded string keys and round-trips add/delete", async () => {
    ws.send({
      type: VALKEY.CONNECTION.connectPending,
      payload: {
        connectionId,
        connectionDetails: defaultConnectionDetails(),
      },
    })
    await ws.waitFor(VALKEY.CONNECTION.clusterConnectFulfilled, 30000)

    // --- Scan: pattern string:* should return exactly the 5 seeded keys ---
    ws.send({
      type: VALKEY.KEYS.getKeysRequested,
      payload: { connectionId, pattern: "string:*", count: 100 },
    })

    const scanMsg = await ws.waitFor(VALKEY.KEYS.getKeysFulfilled, 15000)
    const scannedNames = new Set(
      (scanMsg.payload?.keys ?? []).map((k: { name: string }) => k.name),
    )
    for (const expected of SEEDED_STRING_KEYS) {
      assert.ok(scannedNames.has(expected), `expected seeded key '${expected}' in scan results, got: ${[...scannedNames].join(", ")}`)
    }

    // --- Round-trip: add, then delete a test key ---
    ws.send({
      type: VALKEY.KEYS.addKeyRequested,
      payload: {
        connectionId,
        key: testKey,
        keyType: "string",
        value: "hello",
      },
    })
    const addMsg = await ws.waitFor(VALKEY.KEYS.addKeyFulfilled, 10000)
    assert.equal(addMsg.payload?.key?.name, testKey)
    assert.equal(addMsg.payload?.key?.type?.toLowerCase(), "string")

    ws.send({
      type: VALKEY.KEYS.deleteKeyRequested,
      payload: { connectionId, key: testKey },
    })
    const delMsg = await ws.waitFor(VALKEY.KEYS.deleteKeyFulfilled, 10000)
    assert.equal(delMsg.payload?.key, testKey)
    assert.equal(delMsg.payload?.deleted, true, "deleted should be true for an existing key")
  })

  it("shows text fields of a hash that also holds binary fields", async () => {
    // WebSocket payloads are text, so the non-UTF-8 bytes are written from Lua.
    ws.send({
      type: VALKEY.COMMAND.sendRequested,
      payload: {
        connectionId,
        command: `EVAL "return redis.call('HSET', KEYS[1], 'name', 'alice', string.char(128, 129), 'x', 'blob', string.char(255))" 1 ${binaryHashKey}`,
      },
    })
    await ws.waitFor(VALKEY.COMMAND.sendFulfilled, 10000)

    ws.send({
      type: VALKEY.KEYS.getKeyTypeRequested,
      payload: { connectionId, key: binaryHashKey },
    })
    const keyMsg = await ws.waitFor(VALKEY.KEYS.getKeyTypeFulfilled, 10000)
    const elements = keyMsg.payload?.elements as { key: string; value: string }[]

    assert.equal(keyMsg.payload?.elementsWarning, undefined)
    assert.equal(keyMsg.payload?.collectionSize, 3)
    const byField = new Map(elements.map(({ key, value }, index) => [key, { value, index }]))
    assert.equal(byField.get("name")?.value, "alice")
    assert.equal(byField.get("\\x80\\x81")?.value, "x")
    assert.equal(byField.get("blob")?.value, "\\xff")
    assert.deepEqual(keyMsg.payload?.binaryKeyIndexes, [byField.get("\\x80\\x81")?.index])
    assert.deepEqual(keyMsg.payload?.binaryValueIndexes, [byField.get("blob")?.index])
  })
})

describe("integration / key browser / set edits", async () => {
  const ws = await WsClient.connect(WS_URL)
  const connectionDetails = defaultConnectionDetails()
  const connectionId = buildConnectionId(connectionDetails.host, connectionDetails.port, 0)
  const createdKeys: string[] = []

  before(async () => {
    ws.send({ type: VALKEY.CONNECTION.connectPending, payload: { connectionId, connectionDetails } })
    await ws.waitFor(VALKEY.CONNECTION.clusterConnectFulfilled, 30000)
  })

  after(async () => {
    for (const key of createdKeys) {
      ws.send({ type: VALKEY.KEYS.deleteKeyRequested, payload: { connectionId, key } })
    }
    await ws.close()
  })

  const createSet = async (members: string[], ttl?: number) => {
    const key = `it:${randomUUID()}:set`
    createdKeys.push(key)
    ws.send({ type: VALKEY.KEYS.addKeyRequested, payload: { connectionId, key, keyType: "set", values: members, ttl } })
    await ws.waitFor(VALKEY.KEYS.addKeyFulfilled, 10000)
    return key
  }

  // Saves the edit and returns the members and TTL the server reads back from Valkey afterwards.
  const saveSetEdit = async (key: string, setUpdates: { oldValue: string; newValue: string }[]) => {
    ws.send({ type: VALKEY.KEYS.updateKeyRequested, payload: { connectionId, key, keyType: "set", setUpdates } })
    const msg = await ws.waitFor(VALKEY.KEYS.updateKeyFulfilled, 10000)
    return { members: [...(msg.payload?.key?.elements ?? [])].sort(), ttl: msg.payload?.key?.ttl as number }
  }

  it("keeps both members when two members are swapped", async () => {
    const key = await createSet(["a", "b"])

    const { members } = await saveSetEdit(key, [
      { oldValue: "a", newValue: "b" },
      { oldValue: "b", newValue: "a" },
    ])

    assert.deepEqual(members, ["a", "b"])
  })

  it("keeps every edited member when edits chain into each other", async () => {
    const key = await createSet(["1", "2", "3"])

    const { members } = await saveSetEdit(key, [
      { oldValue: "1", newValue: "2" },
      { oldValue: "2", newValue: "3" },
      { oldValue: "3", newValue: "4" },
    ])

    assert.deepEqual(members, ["2", "3", "4"])
  })

  it("keeps the TTL when the only member is replaced", async () => {
    const key = await createSet(["a"], 3600)

    const { members, ttl } = await saveSetEdit(key, [{ oldValue: "a", newValue: "b" }])

    assert.deepEqual(members, ["b"])
    assert.ok(ttl > 0, `expected the key to keep its TTL, got ${ttl}`)
  })
})

describe("integration / key browser / list edits", async () => {
  const ws = await WsClient.connect(WS_URL)
  const connectionDetails = defaultConnectionDetails()
  const connectionId = buildConnectionId(connectionDetails.host, connectionDetails.port, 0)
  const createdKeys: string[] = []

  before(async () => {
    ws.send({ type: VALKEY.CONNECTION.connectPending, payload: { connectionId, connectionDetails } })
    await ws.waitFor(VALKEY.CONNECTION.clusterConnectFulfilled, 30000)
  })

  after(async () => {
    for (const key of createdKeys) {
      ws.send({ type: VALKEY.KEYS.deleteKeyRequested, payload: { connectionId, key } })
    }
    await ws.close()
  })

  const createList = async (values: string[]) => {
    const key = `it:${randomUUID()}:list`
    createdKeys.push(key)
    ws.send({ type: VALKEY.KEYS.addKeyRequested, payload: { connectionId, key, keyType: "list", values } })
    await ws.waitFor(VALKEY.KEYS.addKeyFulfilled, 10000)
    return key
  }

  // Runs a command as another client would, between the editor's load and its save.
  const runCommand = async (command: string) => {
    ws.send({ type: VALKEY.COMMAND.sendRequested, payload: { connectionId, command } })
    await ws.waitFor(VALKEY.COMMAND.sendFulfilled, 10000)
  }

  const readList = async (key: string) => {
    ws.send({ type: VALKEY.KEYS.getKeyTypeRequested, payload: { connectionId, key } })
    const msg = await ws.waitFor(VALKEY.KEYS.getKeyTypeFulfilled, 10000)
    return msg.payload?.elements as string[]
  }

  const saveListEdit = (key: string, edit: {
    listUpdates?: { index: number; oldValue: string; value: string }[]
    deletedListItems?: { index: number; value: string }[]
    newListItems?: string[]
  }) => ws.send({ type: VALKEY.KEYS.updateKeyRequested, payload: { connectionId, key, keyType: "list", ...edit } })

  it("edits, deletes duplicates by index and appends in one save", async () => {
    const key = await createList(["x", "a", "b", "a", "c"])

    saveListEdit(key, {
      listUpdates: [{ index: 0, oldValue: "x", value: "a" }, { index: 4, oldValue: "c", value: "d" }],
      deletedListItems: [{ index: 1, value: "a" }, { index: 3, value: "a" }],
      newListItems: ["e"],
    })
    const msg = await ws.waitFor(VALKEY.KEYS.updateKeyFulfilled, 10000)

    assert.deepEqual(msg.payload?.key?.elements, ["a", "b", "d", "e"])
  })

  it("refuses the save and leaves the list unchanged when another client pushed to the head", async () => {
    const key = await createList(["a", "b", "c", "d"])
    await runCommand(`LPUSH ${key} n`)

    saveListEdit(key, {
      listUpdates: [{ index: 2, oldValue: "c", value: "z" }],
      deletedListItems: [{ index: 0, value: "a" }],
    })
    const msg = await ws.waitFor(VALKEY.KEYS.updateKeyFailed, 10000)

    assert.match(msg.payload?.error, /^The list changed after it was loaded/)
    assert.deepEqual(await readList(key), ["n", "a", "b", "c", "d"])
  })

  it("refuses the save and leaves the list unchanged when the list got shorter", async () => {
    const key = await createList(["a", "b", "c"])
    await runCommand(`LPOP ${key}`)

    saveListEdit(key, {
      listUpdates: [{ index: 2, oldValue: "c", value: "z" }],
      deletedListItems: [{ index: 0, value: "a" }],
    })
    const msg = await ws.waitFor(VALKEY.KEYS.updateKeyFailed, 10000)

    assert.match(msg.payload?.error, /^The list changed after it was loaded/)
    assert.deepEqual(await readList(key), ["b", "c"])
  })
})
