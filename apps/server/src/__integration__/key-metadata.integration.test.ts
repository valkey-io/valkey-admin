import { after, describe, it } from "node:test"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { buildConnectionId, VALKEY, type KeyMetadata } from "valkey-common"
import { WsClient } from "./harness/wsClient"
import { defaultConnectionDetails, WS_URL } from "./harness/fixture"

describe("integration / key metadata", async () => {
  const ws = await WsClient.connect(WS_URL)
  const connectionDetails = defaultConnectionDetails()
  const connectionId = buildConnectionId(connectionDetails.host, connectionDetails.port, 0)
  const runId = randomUUID()
  const hashKey = `it:${runId}:metadata-hash`
  const stringKey = `it:${runId}:metadata-string`
  const missingKey = `it:${runId}:metadata-missing`
  const secretValue = `secret-${runId}`
  const hashFields = [
    { field: "f1", value: `${secretValue}-1` },
    { field: "f2", value: `${secretValue}-2` },
    { field: "f3", value: `${secretValue}-3` },
  ]

  after(async () => {
    for (const key of [hashKey, stringKey]) {
      ws.send({ type: VALKEY.KEYS.deleteKeyRequested, payload: { connectionId, key } })
    }
    await ws.close()
  })

  it("returns type, TTL, memory and element count without any values", async () => {
    ws.send({
      type: VALKEY.CONNECTION.connectPending,
      payload: { connectionId, connectionDetails },
    })
    await ws.waitFor(VALKEY.CONNECTION.clusterConnectFulfilled, 30000)

    ws.send({
      type: VALKEY.KEYS.addKeyRequested,
      payload: { connectionId, key: hashKey, keyType: "hash", fields: hashFields },
    })
    await ws.waitFor(VALKEY.KEYS.addKeyFulfilled, 10000)

    ws.send({
      type: VALKEY.KEYS.addKeyRequested,
      payload: { connectionId, key: stringKey, keyType: "string", value: secretValue, ttl: 600 },
    })
    await ws.waitFor(VALKEY.KEYS.addKeyFulfilled, 10000)

    ws.send({
      type: VALKEY.KEYS.getKeyMetadataRequested,
      payload: { connectionId, keys: [hashKey, stringKey, missingKey] },
    })
    const reply = await ws.waitFor(VALKEY.KEYS.getKeyMetadataFulfilled, 10000)

    assert.ok(!JSON.stringify(reply).includes(secretValue), "the reply must not contain any stored value")

    const byKey = new Map((reply.payload?.keys as KeyMetadata[]).map((entry) => [entry.key, entry]))

    const hash = byKey.get(hashKey)
    assert.equal(hash?.exists, true)
    assert.equal(hash?.type, "hash")
    assert.equal(hash?.ttlSeconds, null)
    assert.equal(hash?.elementCount, hashFields.length)
    assert.ok((hash?.memoryBytes ?? 0) > 0, "a hash key should report its memory use")

    const string = byKey.get(stringKey)
    assert.equal(string?.exists, true)
    assert.equal(string?.type, "string")
    assert.ok((string?.ttlSeconds ?? 0) > 0 && (string?.ttlSeconds ?? 0) <= 600, "the string key should keep its TTL")
    assert.equal(string?.elementCount, null)
    assert.ok((string?.memoryBytes ?? 0) > 0, "a string key should report its memory use")

    assert.deepEqual(byKey.get(missingKey), {
      key: missingKey,
      exists: false,
      type: null,
      ttlSeconds: null,
      memoryBytes: null,
      elementCount: null,
    })
  })
})
