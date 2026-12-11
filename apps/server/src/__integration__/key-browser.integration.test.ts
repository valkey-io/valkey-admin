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

  after(async () => {
    // delete the test key if still present.
    if (ws && connectionId) {
      ws.send({
        type: VALKEY.KEYS.deleteKeyRequested,
        payload: { connectionId, key: testKey },
      })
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
