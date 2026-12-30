/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, mock, beforeEach, afterEach } from "node:test"
import assert from "node:assert"
import { Batch, ClusterBatch, ConnectionError, GlideClient, GlideClusterClient } from "@valkey/valkey-glide"
import { VALKEY } from "valkey-common"
import { getKeyInfo, deleteKey, addKey, getKeyInfoSingle, updateKey, getKeyElements } from "../keys-browser"

// Test helper functions
function createMockWs() {
  const messages: string[] = []
  const mockWs = {
    send: mock.fn((msg: string) => messages.push(msg)),
  }
  return { mockWs, messages }
}

function createMockClient(responses: Record<string, any>) {
  return {
    customCommand: mock.fn(async (cmd: string[]) => {
      const key = cmd[0]
      return responses[key] ?? null
    }),
  }
}

const CLIENT_TYPES = [
  { name: "standalone", ClientClass: GlideClient, BatchClass: Batch },
  { name: "cluster", ClientClass: GlideClusterClient, BatchClass: ClusterBatch },
] as const
type ClientType = typeof CLIENT_TYPES[number]

// A GLIDE client that passes `instanceof` and hands each batched command to `apply`.
// Call mock.restoreAll() in afterEach.
function createBatchingClient(
  apply: (command: string[]) => void,
  responses: Record<string, any>,
  { ClientClass, BatchClass }: ClientType = CLIENT_TYPES[0],
): GlideClient | GlideClusterClient {
  let queued: string[][] = []
  mock.method(BatchClass.prototype, "customCommand", function (this: Batch | ClusterBatch, command: string[]) {
    queued.push(command)
    return this
  })

  return Object.assign(Object.create(ClientClass.prototype), {
    ...createMockClient(responses),
    exec: mock.fn(async (batch: unknown) => {
      assert.ok(batch instanceof BatchClass, `expected a ${BatchClass.name}`)
      queued.forEach(apply)
      queued = []
      return []
    }),
  })
}

function getMessageOfType(messages: string[], type: string) {
  return messages.map((msg) => JSON.parse(msg)).find((msg) => msg.type === type)
}

describe("getKeyInfo", () => {
  describe("string keys", () => {
    it("should get string key info", async () => {
      const mockClient = createMockClient({
        TYPE: "string",
        TTL: 3600,
        MEMORY: 100,
        GET: "myvalue",
      })

      const result = await getKeyInfo(mockClient as any, "mykey")

      assert.strictEqual(result.name, "mykey")
      assert.strictEqual(result.type, "string")
      assert.strictEqual(result.ttl, 3600)
      assert.strictEqual(result.size, 100)
      assert.strictEqual(result.elements, "myvalue")
    })

    it("should handle null memory usage", async () => {
      const mockClient = createMockClient({
        TYPE: "string",
        TTL: -1,
        MEMORY: null,
        GET: "value",
      })

      const result = await getKeyInfo(mockClient as any, "mykey")

      assert.strictEqual(result.size, -1)
    })

    it("should display binary values as hex when decoding fails", async () => {
      const mockClient = {
        customCommand: mock.fn(async (cmd: string[], options?: any) => {
          const key = cmd[0]
          if (key === "TYPE") return "string"
          if (key === "TTL") return -1
          if (key === "MEMORY") return 4
          if (key === "GET") {
            if (options?.decoder !== undefined) {
              // Second call with Decoder.Bytes — return a Buffer
              return Buffer.from([0x80, 0x00, 0x80, 0x88])
            }
            // First call with default decoder — throw decoding error
            throw new Error("Decoding error: 'Error: invalid utf-8 sequence of 1 bytes from index 0'")
          }
          return null
        }),
      }

      const result = await getKeyInfo(mockClient as any, "mykey")

      assert.strictEqual(result.elements, "\\x80\\x00\\x80\\x88")
      assert.strictEqual(result.isBinary, true)
      assert.strictEqual(result.elementsWarning, undefined)
    })

    it("should treat valid multi-byte UTF-8 as text, not binary", async () => {
      const mockClient = createMockClient({
        TYPE: "string",
        TTL: -1,
        MEMORY: 20,
        GET: Buffer.from("café résumé"),
      })

      const result = await getKeyInfo(mockClient as any, "mykey")

      assert.strictEqual(result.elements, "café résumé")
      assert.strictEqual(result.isBinary, undefined)
    })

  })

  describe("hash keys", () => {
    it("should get hash key info", async () => {
      const mockClient = createMockClient({
        TYPE: "hash",
        TTL: -1,
        MEMORY: 200,
        HLEN: 3,
        HSCAN: ["0", ["field1", "value1", "field2", "value2"]],
      })

      const result = await getKeyInfo(mockClient as any, "myhash")

      assert.strictEqual(result.name, "myhash")
      assert.strictEqual(result.type, "hash")
      assert.strictEqual(result.ttl, -1)
      assert.strictEqual(result.size, 200)
      assert.strictEqual(result.collectionSize, 3)
      assert.deepStrictEqual(result.elements, [
        { key: "field1", value: "value1" }, 
        { key: "field2", value: "value2" },
      ])
    })

  })

  describe("list keys", () => {
    it("should get list key info with readable elements", async () => {
      const mockClient = createMockClient({
        TYPE: "list",
        TTL: 0,
        MEMORY: 150,
        LLEN: 2,
        LRANGE: ["item1", "item2"],
      })

      const result = await getKeyInfo(mockClient as any, "mylist")

      assert.strictEqual(result.name, "mylist")
      assert.strictEqual(result.type, "list")
      assert.strictEqual(result.collectionSize, 2)
      assert.ok(Array.isArray(result.elements))
      assert.deepStrictEqual(result.elements, ["item1", "item2"])
    })

  })

  describe("zset keys", () => {
    it("should get zset key info with readable members", async () => {
      const mockClient = createMockClient({
        TYPE: "zset",
        TTL: -1,
        MEMORY: 200,
        ZCARD: 2,
        ZRANGE: [{ key: "member1", value: "1.5" }, { key: "member2", value: "2.5" }],
      })

      const result = await getKeyInfo(mockClient as any, "myzset")

      assert.strictEqual(result.name, "myzset")
      assert.strictEqual(result.type, "zset")
      assert.strictEqual(result.collectionSize, 2)
      assert.ok(Array.isArray(result.elements))
      // RESP3 ZRANGE with WITHSCORES returns [{key: member, value: score}, ...]
      assert.deepStrictEqual(result.elements, [{ key: "member1", value: "1.5" }, { key: "member2", value: "2.5" }])
    })

  })

  describe("stream keys", () => {
    it("should get stream key info with readable entries", async () => {
      const mockClient = createMockClient({
        TYPE: "stream",
        TTL: -1,
        MEMORY: 300,
        XLEN: 2,
        XRANGE: [
          ["1234567890-0", ["field1", "value1", "field2", "value2"]],
          ["1234567891-0", ["field3", "value3"]],
        ],
      })

      const result = await getKeyInfo(mockClient as any, "mystream")

      assert.strictEqual(result.name, "mystream")
      assert.strictEqual(result.type, "stream")
      assert.strictEqual(result.collectionSize, 2)
      // Plain RESP entries are normalized to the GLIDE shape: { key: id, value: [[field, value], ...] }
      assert.deepStrictEqual(result.elements, [
        { key: "1234567890-0", value: [["field1", "value1"], ["field2", "value2"]] },
        { key: "1234567891-0", value: [["field3", "value3"]] },
      ])
    })

  })

  describe("binary collection elements", () => {
    it("should flag binary hash field names and values separately while keeping text fields", async () => {
      const mockClient = createMockClient({
        TYPE: "hash",
        TTL: -1,
        MEMORY: 200,
        HLEN: 3,
        HSCAN: [Buffer.from("0"), [
          Buffer.from("name"), Buffer.from("alice"),
          Buffer.from([0x80, 0x81]), Buffer.from("v"),
          Buffer.from("blob"), Buffer.from([0xff, 0x00]),
        ]],
      })

      const result = await getKeyInfo(mockClient as any, "myhash")

      assert.strictEqual(result.elementsWarning, undefined)
      assert.deepStrictEqual(result.elements, [
        { key: "name", value: "alice" },
        { key: "\\x80\\x81", value: "v" },
        { key: "blob", value: "\\xff\\x00" },
      ])
      assert.deepStrictEqual(result.binaryKeyIndexes, [1])
      assert.deepStrictEqual(result.binaryValueIndexes, [2])
      assert.strictEqual(result.binaryIndexes, undefined)
    })

    it("should omit binary indexes and dedupe repeated SCAN fields for text-only hashes", async () => {
      const mockClient = createMockClient({
        TYPE: "hash",
        TTL: -1,
        MEMORY: 200,
        HLEN: 1,
        HSCAN: [Buffer.from("0"), [Buffer.from("f"), Buffer.from("v"), Buffer.from("f"), Buffer.from("v")]],
      })

      const result = await getKeyInfo(mockClient as any, "myhash")

      assert.deepStrictEqual(result.elements, [{ key: "f", value: "v" }])
      assert.strictEqual(result.binaryKeyIndexes, undefined)
      assert.strictEqual(result.binaryValueIndexes, undefined)
    })

    it("should escape binary set members", async () => {
      const mockClient = createMockClient({
        TYPE: "set",
        TTL: -1,
        MEMORY: 100,
        SCARD: 2,
        SSCAN: [Buffer.from("0"), [Buffer.from("apple"), Buffer.from([0xc3, 0x28])]],
      })

      const result = await getKeyInfo(mockClient as any, "myset")

      assert.deepStrictEqual(result.elements, ["apple", "\\xc3("])
      assert.deepStrictEqual(result.binaryIndexes, [1])
    })

    it("should escape binary list elements", async () => {
      const mockClient = createMockClient({
        TYPE: "list",
        TTL: -1,
        MEMORY: 100,
        LLEN: 3,
        LRANGE: [Buffer.from("one"), Buffer.from([0x80, 0x00]), Buffer.from("two")],
      })

      const result = await getKeyInfo(mockClient as any, "mylist")

      assert.deepStrictEqual(result.elements, ["one", "\\x80\\x00", "two"])
      assert.deepStrictEqual(result.binaryIndexes, [1])
    })

    it("should escape binary zset members and read scores from numbers or bytes", async () => {
      const mockClient = createMockClient({
        TYPE: "zset",
        TTL: -1,
        MEMORY: 100,
        ZCARD: 2,
        ZRANGE: [
          { key: Buffer.from("a"), value: 1 },
          { key: Buffer.from([0xfe, 0xff]), value: Buffer.from("2.5") },
        ],
      })

      const result = await getKeyInfo(mockClient as any, "myzset")

      assert.deepStrictEqual(result.elements, [{ key: "a", value: 1 }, { key: "\\xfe\\xff", value: "2.5" }])
      assert.deepStrictEqual(result.binaryIndexes, [1])
    })

    it("should escape binary stream fields and values and locate each one", async () => {
      const mockClient = createMockClient({
        TYPE: "stream",
        TTL: -1,
        MEMORY: 100,
        XLEN: 2,
        XRANGE: [
          { key: Buffer.from("1-0"), value: [[Buffer.from("name"), Buffer.from("bob")]] },
          { key: Buffer.from("2-0"), value: [
            [Buffer.from("payload"), Buffer.from([0x89, 0x50])],
            [Buffer.from([0xff]), Buffer.from("text")],
          ] },
        ],
      })

      const result = await getKeyInfo(mockClient as any, "mystream")

      assert.deepStrictEqual(result.elements, [
        { key: "1-0", value: [["name", "bob"]] },
        { key: "2-0", value: [["payload", "\\x89P"], ["\\xff", "text"]] },
      ])
      assert.deepStrictEqual(result.binaryStreamParts, [
        { entry: 1, field: 0, part: "value" },
        { entry: 1, field: 1, part: "field" },
      ])
      assert.strictEqual(result.binaryIndexes, undefined)
    })
  })

  describe("json keys", () => {
    it("should get json key info with readable JSON string", async () => {
      const jsonValue = "{\"name\":\"test\",\"value\":123}"
      const mockClient = createMockClient({
        TYPE: "rejson-rl",
        TTL: -1,
        MEMORY: 100,
        "JSON.GET": jsonValue,
      })

      const result = await getKeyInfo(mockClient as any, "myjson")

      assert.strictEqual(result.name, "myjson")
      assert.strictEqual(result.type, "rejson-rl")
      assert.strictEqual(result.elements, jsonValue)
    })

  })

  describe("error handling", () => {
    it("should handle errors gracefully", async () => {
      const mockClient = {
        customCommand: mock.fn(async () => {
          throw new Error("Connection error")
        }),
      }

      const result = await getKeyInfo(mockClient as any, "failkey")

      assert.strictEqual(result.name, "failkey")
      assert.strictEqual(result.type, "unknown")
      assert.strictEqual(result.ttl, -1)
      assert.strictEqual(result.size, -1)
    })
  })
})

describe("deleteKey", () => {
  let mockWs: any
  let messages: string[]

  beforeEach(() => {
    const result = createMockWs()
    mockWs = result.mockWs
    messages = result.messages
  })

  describe("successful deletion", () => {
    it("should successfully delete a key", async () => {
      const mockClient = {
        customCommand: mock.fn(async () => 1),
      }

      const payload = {
        connectionId: "conn-123",
        key: "mykey",
      }

      await deleteKey(mockClient as any, mockWs, payload)

      assert.strictEqual(mockClient.customCommand.mock.calls.length, 1)
      assert.deepStrictEqual(mockClient.customCommand.mock.calls[0].arguments, [
        ["UNLINK", "mykey"],
      ])

      assert.strictEqual(mockWs.send.mock.calls.length, 1)
      const sentMessage = JSON.parse(messages[0])
      assert.strictEqual(sentMessage.type, VALKEY.KEYS.deleteKeyFulfilled)
      assert.strictEqual(sentMessage.payload.key, "mykey")
      assert.strictEqual(sentMessage.payload.deleted, true)
    })

    it("should handle key not found", async () => {
      const mockClient = {
        customCommand: mock.fn(async () => 0),
      }

      const payload = {
        connectionId: "conn-123",
        key: "nonexistent",
      }

      await deleteKey(mockClient as any, mockWs, payload)

      const sentMessage = JSON.parse(messages[0])
      assert.strictEqual(sentMessage.payload.deleted, false)
    })
  })

  describe("error handling", () => {
    it("should handle deletion errors", async () => {
      const mockClient = {
        customCommand: mock.fn(async () => {
          throw new ConnectionError("Delete failed")
        }),
      }

      const payload = {
        connectionId: "conn-123",
        key: "mykey",
      }

      await deleteKey(mockClient as any, mockWs, payload)

      assert.ok(mockWs.send.mock.calls.length >= 2)
      const failMessage = getMessageOfType(messages, VALKEY.KEYS.deleteKeyFailed)
      assert.ok(failMessage)

      const rejectMessage = getMessageOfType(messages, VALKEY.CONNECTION.connectRejected)
      assert.ok(rejectMessage)
    })
  })
})

describe("addKey", () => {
  let mockWs: any
  let messages: string[]

  beforeEach(() => {
    const result = createMockWs()
    mockWs = result.mockWs
    messages = result.messages
  })

  describe("string keys", () => {
    it("should add a string key", async () => {
      const mockClient = {
        customCommand: mock.fn(async (cmd: string[]) => {
          if (cmd[0] === "SET") return "OK"
          if (cmd[0] === "TYPE") return "string"
          if (cmd[0] === "TTL") return -1
          if (cmd[0] === "MEMORY") return 50
          if (cmd[0] === "GET") return "myvalue"
          return null
        }),
      }

      const payload = {
        connectionId: "conn-123",
        key: "mykey",
        keyType: "string",
        value: "myvalue",
      }

      await addKey(mockClient as any, mockWs, payload)

      const setCalls = mockClient.customCommand.mock.calls.filter(
        (call: any) => call.arguments[0][0] === "SET",
      )
      assert.strictEqual(setCalls.length, 1)
      assert.deepStrictEqual(setCalls[0].arguments, [["SET", "mykey", "myvalue", "NX"]])

      const sentMessage = JSON.parse(messages[0])
      assert.strictEqual(sentMessage.type, VALKEY.KEYS.addKeyFulfilled)
      assert.strictEqual(sentMessage.payload.key.name, "mykey")
    })

    it("should add a string key with TTL", async () => {
      const mockClient = {
        customCommand: mock.fn(async (cmd: string[]) => {
          if (cmd[0] === "SET") return "OK"
          if (cmd[0] === "TYPE") return "string"
          if (cmd[0] === "TTL") return 3600
          if (cmd[0] === "MEMORY") return 50
          if (cmd[0] === "GET") return "myvalue"
          return null
        }),
      }

      const payload = {
        connectionId: "conn-123",
        key: "mykey",
        keyType: "string",
        value: "myvalue",
        ttl: 3600,
      }

      await addKey(mockClient as any, mockWs, payload)

      const setCalls = mockClient.customCommand.mock.calls.filter(
        (call: any) => call.arguments[0][0] === "SET",
      )
      assert.strictEqual(setCalls.length, 1)
      assert.deepStrictEqual(setCalls[0].arguments, [["SET", "mykey", "myvalue", "NX", "EX", "3600"]])
    })
  })

  for (const keyType of ["string", "json"]) {
    it(`should fail without overwriting when a ${keyType} key already exists`, async () => {
      const mockClient = { customCommand: mock.fn(async (cmd: string[]) => (cmd.includes("NX") ? null : "OK")) }

      await addKey(mockClient as any, mockWs, {
        connectionId: "conn-123",
        key: "mykey",
        keyType,
        value: "{\"a\":1}",
        ttl: 3600,
      })

      const failed = getMessageOfType(messages, VALKEY.KEYS.addKeyFailed)
      assert.strictEqual(failed.payload.error, "Key \"mykey\" already exists")
      assert.strictEqual(mockClient.customCommand.mock.callCount(), 1)
    })
  }

  describe("hash keys", () => {
    it("should add a hash key", async () => {
      const mockClient = {
        customCommand: mock.fn(async (cmd: string[]) => {
          if (cmd[0] === "HSET") return 2
          if (cmd[0] === "TYPE") return "hash"
          if (cmd[0] === "TTL") return -1
          if (cmd[0] === "MEMORY") return 100
          if (cmd[0] === "HLEN") return 2
          if (cmd[0] === "HGETALL") return ["field1", "value1", "field2", "value2"]
          return null
        }),
      }

      const payload = {
        connectionId: "conn-123",
        key: "myhash",
        keyType: "hash",
        fields: [
          { field: "field1", value: "value1" },
          { field: "field2", value: "value2" },
        ],
      }

      await addKey(mockClient as any, mockWs, payload)

      const hsetCalls = mockClient.customCommand.mock.calls.filter(
        (call: any) => call.arguments[0][0] === "HSET",
      )
      assert.strictEqual(hsetCalls.length, 1)
      assert.deepStrictEqual(hsetCalls[0].arguments, [
        ["HSET", "myhash", "field1", "value1", "field2", "value2"],
      ])
    })
  })

  describe("list keys", () => {
    it("should add a list key", async () => {
      const mockClient = {
        customCommand: mock.fn(async (cmd: string[]) => {
          if (cmd[0] === "RPUSH") return 3
          if (cmd[0] === "TYPE") return "list"
          if (cmd[0] === "TTL") return -1
          if (cmd[0] === "MEMORY") return 75
          if (cmd[0] === "LLEN") return 3
          if (cmd[0] === "LRANGE") return ["item1", "item2", "item3"]
          return null
        }),
      }

      const payload = {
        connectionId: "conn-123",
        key: "mylist",
        keyType: "list",
        values: ["item1", "item2", "item3"],
      }

      await addKey(mockClient as any, mockWs, payload)

      const rpushCalls = mockClient.customCommand.mock.calls.filter(
        (call: any) => call.arguments[0][0] === "RPUSH",
      )
      assert.strictEqual(rpushCalls.length, 1)
      assert.deepStrictEqual(rpushCalls[0].arguments, [
        ["RPUSH", "mylist", "item1", "item2", "item3"],
      ])
    })
  })

  describe("set keys", () => {
    it("should add a set key", async () => {
      const mockClient = {
        customCommand: mock.fn(async (cmd: string[]) => {
          if (cmd[0] === "SADD") return 2
          if (cmd[0] === "TYPE") return "set"
          if (cmd[0] === "TTL") return -1
          if (cmd[0] === "MEMORY") return 60
          if (cmd[0] === "SCARD") return 2
          if (cmd[0] === "SMEMBERS") return ["member1", "member2"]
          return null
        }),
      }

      const payload = {
        connectionId: "conn-123",
        key: "myset",
        keyType: "set",
        values: ["member1", "member2"],
      }

      await addKey(mockClient as any, mockWs, payload)

      const saddCalls = mockClient.customCommand.mock.calls.filter(
        (call: any) => call.arguments[0][0] === "SADD",
      )
      assert.strictEqual(saddCalls.length, 1)
      assert.deepStrictEqual(saddCalls[0].arguments, [
        ["SADD", "myset", "member1", "member2"],
      ])
    })
  })

  describe("error handling", () => {
    it("should handle missing value for string type", async () => {
      const mockClient = {
        customCommand: mock.fn(),
      }

      const payload = {
        connectionId: "conn-123",
        key: "mykey",
        keyType: "string",
      }

      await addKey(mockClient as any, mockWs, payload)

      const failMessage = JSON.parse(messages[0])
      assert.strictEqual(failMessage.type, VALKEY.KEYS.addKeyFailed)
      assert.ok(failMessage.payload.error.includes("Value is required"))
    })

    it("should handle unsupported key type", async () => {
      const mockClient = {
        customCommand: mock.fn(),
      }

      const payload = {
        connectionId: "conn-123",
        key: "mykey",
        keyType: "unsupported",
        value: "test",
      }

      await addKey(mockClient as any, mockWs, payload)

      const failMessage = JSON.parse(messages[0])
      assert.strictEqual(failMessage.type, VALKEY.KEYS.addKeyFailed)
      assert.ok(failMessage.payload.error.includes("Unsupported key type"))
    })
  })
})

describe("updateKey", () => {
  let mockWs: any
  let messages: string[]

  beforeEach(() => {
    const result = createMockWs()
    mockWs = result.mockWs
    messages = result.messages
  })

  describe("string keys", () => {
    it("should update a string key", async () => {
      const mockClient = {
        customCommand: mock.fn(async (cmd: string[]) => {
          if (cmd[0] === "SET") return "OK"
          if (cmd[0] === "TYPE") return "string"
          if (cmd[0] === "TTL") return -1
          if (cmd[0] === "MEMORY") return 50
          if (cmd[0] === "GET") return "newvalue"
          return null
        }),
      }

      const payload = {
        connectionId: "conn-123",
        key: "mykey",
        keyType: "string",
        value: "newvalue",
      }

      await import("../keys-browser").then((m) => m.updateKey(mockClient as any, mockWs, payload))

      const sentMessage = JSON.parse(messages[0])
      assert.strictEqual(sentMessage.type, VALKEY.KEYS.updateKeyFulfilled)
      assert.strictEqual(sentMessage.payload.key.name, "mykey")
      assert.strictEqual(sentMessage.payload.message, "Key updated successfully")
    })
  })

  describe("hash keys", () => {
    it("should update a hash key", async () => {
      const mockClient = {
        customCommand: mock.fn(async (cmd: string[]) => {
          if (cmd[0] === "HSET") return 2
          if (cmd[0] === "TYPE") return "hash"
          if (cmd[0] === "TTL") return -1
          if (cmd[0] === "MEMORY") return 100
          if (cmd[0] === "HLEN") return 2
          if (cmd[0] === "HGETALL") return ["field1", "newvalue1", "field2", "newvalue2"]
          return null
        }),
      }

      const payload = {
        connectionId: "conn-123",
        key: "myhash",
        keyType: "hash",
        fields: [
          { field: "field1", value: "newvalue1" },
          { field: "field2", value: "newvalue2" },
        ],
      }

      await import("../keys-browser").then((m) => m.updateKey(mockClient as any, mockWs, payload))

      const sentMessage = JSON.parse(messages[0])
      assert.strictEqual(sentMessage.type, VALKEY.KEYS.updateKeyFulfilled)
    })
  })

  describe("error handling", () => {
    it("should handle missing value for string type", async () => {
      const mockClient = {
        customCommand: mock.fn(),
      }

      const payload = {
        connectionId: "conn-123",
        key: "mykey",
        keyType: "string",
      }

      await import("../keys-browser").then((m) => m.updateKey(mockClient as any, mockWs, payload))

      const failMessage = JSON.parse(messages[0])
      assert.strictEqual(failMessage.type, VALKEY.KEYS.updateKeyFailed)
      assert.ok(failMessage.payload.error.includes("Value is required"))
    })

    it("should handle update errors", async () => {
      const mockClient = {
        customCommand: mock.fn(async () => {
          throw new ConnectionError("Delete failed")
        }),
      }

      const payload = {
        connectionId: "conn-123",
        key: "mykey",
        keyType: "string",
        value: "newvalue",
      }

      await import("../keys-browser").then((m) => m.updateKey(mockClient as any, mockWs, payload))

      assert.ok(mockWs.send.mock.calls.length >= 2)
      const failMessage = getMessageOfType(messages, VALKEY.KEYS.updateKeyFailed)
      assert.ok(failMessage)

      const rejectMessage = getMessageOfType(messages, VALKEY.CONNECTION.connectRejected)
      assert.ok(rejectMessage)
    })
  })
})

describe("getKeys", () => {
  let mockWs: any
  let messages: string[]

  beforeEach(() => {
    const result = createMockWs()
    mockWs = result.mockWs
    messages = result.messages
  })

  describe("successful retrieval", () => {
    it("should get all keys successfully", async () => {
      const mockClient = {
        customCommand: mock.fn(async (cmd: string[]) => {
          if (cmd[0] === "SCAN") return ["0", ["key1", "key2"]]
          if (cmd[0] === "TYPE") return "string"
          if (cmd[0] === "TTL") return -1
          if (cmd[0] === "MEMORY") return 50
          if (cmd[0] === "GET") return "value"
          return null
        }),
        exec: mock.fn(async (batch: any) => {
          return batch.commands.map((cmd: string[]) => {
            if (cmd[0] === "TYPE") return "string"
            if (cmd[0] === "TTL") return -1
            if (cmd[0] === "MEMORY") return 50
            return null
          })
        }),
        instanceof: () => false, // Standalone client
      }

      const payload = {
        connectionId: "conn-123",
        pattern: "*",
        count: 100,
      }

      await import("../keys-browser").then((m) => m.getKeys(mockClient as any, mockWs, payload))

      const sentMessage = JSON.parse(messages[0])
      assert.strictEqual(sentMessage.type, VALKEY.KEYS.getKeysFulfilled)
      assert.strictEqual(sentMessage.payload.connectionId, "conn-123")
      assert.ok(Array.isArray(sentMessage.payload.keys))
    })
  })

  describe("error handling", () => {
    it("should handle errors when getting keys", async () => {
      const mockClient = {
        customCommand: mock.fn(async () => {
          throw new ConnectionError("Get failed")
        }),
        instanceof: () => false,
      }

      const payload = {
        connectionId: "conn-123",
      }

      await import("../keys-browser").then((m) => m.getKeys(mockClient as any, mockWs, payload))

      assert.ok(mockWs.send.mock.calls.length >= 2)
      const failMessage = getMessageOfType(messages, VALKEY.KEYS.getKeysFailed)
      assert.ok(failMessage)

      const rejectMessage = getMessageOfType(messages, VALKEY.CONNECTION.connectRejected)
      assert.ok(rejectMessage)
      assert.strictEqual(rejectMessage.payload.errorMessage, "Error getting keys - Valkey instance could be down")
    })
  })
})

describe("getKeyInfoSingle", () => {
  let mockWs: any
  let messages: string[]

  beforeEach(() => {
    const result = createMockWs()
    mockWs = result.mockWs
    messages = result.messages
  })

  describe("successful retrieval", () => {
    it("should get single key info successfully", async () => {
      const mockClient = createMockClient({
        TYPE: "string",
        TTL: 3600,
        MEMORY: 100,
        GET: "myvalue",
      })

      const payload = {
        connectionId: "conn-123",
        key: "mykey",
      }

      await import("../keys-browser").then((m) => m.getKeyInfoSingle(mockClient as any, mockWs, payload))

      const sentMessage = JSON.parse(messages[0])
      assert.strictEqual(sentMessage.type, VALKEY.KEYS.getKeyTypeFulfilled)
      assert.strictEqual(sentMessage.payload.connectionId, "conn-123")
      assert.strictEqual(sentMessage.payload.key, "mykey")
      assert.strictEqual(sentMessage.payload.name, "mykey")
      assert.strictEqual(sentMessage.payload.type, "string")
      assert.strictEqual(sentMessage.payload.ttl, 3600)
    })
  })

  describe("error handling", () => {
    it("should handle errors when getting key info", async () => {
      const mockClient = {
        customCommand: mock.fn(async () => {
          throw new Error("TYPE failed")
        }),
      }

      const payload = {
        connectionId: "conn-123",
        key: "mykey",
      }

      await getKeyInfoSingle(mockClient as any, mockWs, payload)

      assert.strictEqual(mockWs.send.mock.calls.length, 1)
      const sentMessage = JSON.parse(messages[0])
      assert.strictEqual(sentMessage.type, VALKEY.KEYS.getKeyTypeFulfilled)
      assert.strictEqual(sentMessage.payload.connectionId, "conn-123")
      assert.strictEqual(sentMessage.payload.key, "mykey")
      assert.strictEqual(sentMessage.payload.type, "unknown")
      assert.strictEqual(sentMessage.payload.ttl, -1)
      assert.strictEqual(sentMessage.payload.size, -1)
    })
  })
})

describe("updateKey", () => {
  let mockWs: any

  beforeEach(() => {
    const result = createMockWs()
    mockWs = result.mockWs
  })

  describe("string keys", () => {
    const stringMock = () =>
      mock.fn(async (cmd: string[]) => {
        if (cmd[0] === "SET") return "OK"
        if (cmd[0] === "TYPE") return "string"
        if (cmd[0] === "TTL") return 3600
        if (cmd[0] === "MEMORY") return 50
        if (cmd[0] === "GET") return "newvalue"
        return null
      })

    it("preserves an existing TTL on a value-only edit via SET ... KEEPTTL", async () => {
      const mockClient = { customCommand: stringMock() }

      await updateKey(mockClient as any, mockWs, {
        connectionId: "conn-123",
        key: "mykey",
        keyType: "string",
        value: "newvalue",
        // no ttl — value-only edit
      })

      const setCalls = mockClient.customCommand.mock.calls.filter(
        (call: any) => call.arguments[0][0] === "SET",
      )
      assert.strictEqual(setCalls.length, 1)
      // Must include KEEPTTL so the existing expiration is not discarded.
      assert.deepStrictEqual(setCalls[0].arguments, [["SET", "mykey", "newvalue", "KEEPTTL"]])
    })

    it("uses SETEX when an explicit TTL is provided", async () => {
      const mockClient = { customCommand: stringMock() }

      await updateKey(mockClient as any, mockWs, {
        connectionId: "conn-123",
        key: "mykey",
        keyType: "string",
        value: "newvalue",
        ttl: 3600,
      })

      const setexCalls = mockClient.customCommand.mock.calls.filter(
        (call: any) => call.arguments[0][0] === "SETEX",
      )
      assert.strictEqual(setexCalls.length, 1)
      assert.deepStrictEqual(setexCalls[0].arguments, [["SETEX", "mykey", "3600", "newvalue"]])

      // And it must NOT issue a plain SET in this path.
      const setCalls = mockClient.customCommand.mock.calls.filter(
        (call: any) => call.arguments[0][0] === "SET",
      )
      assert.strictEqual(setCalls.length, 0)
    })

    it("refuses to overwrite a binary value and issues no write", async () => {
      const mockClient = {
        customCommand: mock.fn(async (cmd: string[]) =>
          cmd[0] === "GET" ? Buffer.from([0xff, 0xfe, 0x00, 0x01]) : null,
        ),
      }
      const { mockWs: ws, messages } = createMockWs()

      await updateKey(mockClient as any, ws as any, {
        connectionId: "conn-123",
        key: "mykey",
        keyType: "string",
        value: "text",
        ttl: 3600,
      })

      const failed = getMessageOfType(messages, VALKEY.KEYS.updateKeyFailed)
      assert.strictEqual(failed.payload.error, "This key holds binary data and cannot be edited as text.")
      const writes = mockClient.customCommand.mock.calls.filter(
        (call: any) => ["SET", "SETEX"].includes(call.arguments[0][0]),
      )
      assert.strictEqual(writes.length, 0)
    })
  })

  describe("hash keys", () => {
    it("refuses to overwrite fields holding binary data and issues no write", async () => {
      const mockClient = {
        customCommand: mock.fn(async (cmd: string[]) =>
          cmd[0] === "HMGET" ? [Buffer.from("text"), Buffer.from([0xff, 0xfe]), null] : null,
        ),
      }
      const { mockWs: ws, messages } = createMockWs()

      await updateKey(mockClient as any, ws as any, {
        connectionId: "conn-123",
        key: "myhash",
        keyType: "hash",
        fields: [
          { field: "name", value: "a" },
          { field: "blob", value: "b" },
          { field: "new", value: "c" },
        ],
      })

      const failed = getMessageOfType(messages, VALKEY.KEYS.updateKeyFailed)
      assert.strictEqual(failed.payload.error, "Fields blob hold binary data and cannot be edited as text.")
      const writes = mockClient.customCommand.mock.calls.filter(
        (call: any) => ["HSET", "HDEL"].includes(call.arguments[0][0]),
      )
      assert.strictEqual(writes.length, 0)
    })
  })

  describe("list keys", () => {
    it("refuses to overwrite elements holding binary data and issues no write", async () => {
      const exec = mock.fn(async () => [])
      const mockClient = {
        customCommand: mock.fn(async (cmd: string[]) =>
          cmd[0] === "LINDEX" && cmd[2] === "1" ? Buffer.from([0x80, 0x00]) : Buffer.from("text"),
        ),
        exec,
      }
      const { mockWs: ws, messages } = createMockWs()

      await updateKey(mockClient as any, ws as any, {
        connectionId: "conn-123",
        key: "mylist",
        keyType: "list",
        listUpdates: [{ index: 0, oldValue: "text", value: "a" }, { index: 1, oldValue: "\\x80\\x00", value: "b" }],
      })

      const failed = getMessageOfType(messages, VALKEY.KEYS.updateKeyFailed)
      assert.strictEqual(failed.payload.error, "Elements at index 1 hold binary data and cannot be edited as text.")
      assert.strictEqual(exec.mock.calls.length, 0)
    })

    // Runs the batch's LSET/LREM/RPUSH commands against an in-memory list, so tests check the saved result.
    function createListClient(initial: string[]) {
      const list = [...initial]
      const batches: string[][][] = []
      const run = ([cmd, , ...args]: string[]) => {
        if (cmd === "LSET") list[Number(args[0])] = args[1]
        if (cmd === "RPUSH") list.push(...args)
        if (cmd === "LREM") {
          // count > 0 removes the first matches from the head; 0 removes every match (negative counts aren't used)
          const [count, value] = args
          let remaining = Number(count) || Infinity
          for (let i = 0; i < list.length && remaining > 0;) {
            if (list[i] === value) { list.splice(i, 1); remaining-- } else i++
          }
        }
      }
      const client = {
        customCommand: mock.fn(async (cmd: string[]) => {
          if (cmd[0] === "LINDEX") {
            const index = Number(cmd[2])
            return index < list.length ? Buffer.from(list[index]) : null
          }
          if (cmd[0] === "TYPE") return "list"
          if (cmd[0] === "LLEN") return list.length
          if (cmd[0] === "LRANGE") return list.map((element) => Buffer.from(element))
          return null
        }),
        exec: mock.fn(async (batch: any) => {
          const commands = batch.commands.map((command: any) =>
            command.argsArray.args.map((arg: Buffer | string) => arg.toString()) as string[])
          batches.push(commands)
          commands.forEach(run)
          return []
        }),
      }
      return { client, list, batches }
    }

    it("deletes by index when an edit copies the deleted value to an earlier index", async () => {
      // [x, a, b]: set index 0 to "b", delete index 2. LREM by value would remove the new "b" at index 0.
      const { client, list, batches } = createListClient(["x", "a", "b"])

      await updateKey(client as any, mockWs, {
        connectionId: "conn-123",
        key: "mylist",
        keyType: "list",
        listUpdates: [{ index: 0, oldValue: "x", value: "b" }],
        deletedListItems: [{ index: 2, value: "b" }],
      })

      assert.deepStrictEqual(list, ["b", "a"])
      assert.strictEqual(batches.length, 1, "edits and deletes are saved in one batch")
      const [, , placeholder] = batches[0].find(([cmd]) => cmd === "LREM")!
      assert.ok(!["x", "a", "b"].includes(placeholder))
      assert.deepStrictEqual(batches[0].filter(([cmd]) => cmd === "LREM").length, 1)
    })

    it("edits, deletes duplicates and appends in one save", async () => {
      // Index 0 becomes another copy of the deleted "a"s; only the elements at indexes 1 and 3 may go.
      const { client, list } = createListClient(["x", "a", "b", "a", "c"])

      await updateKey(client as any, mockWs, {
        connectionId: "conn-123",
        key: "mylist",
        keyType: "list",
        listUpdates: [{ index: 0, oldValue: "x", value: "a" }, { index: 4, oldValue: "c", value: "d" }],
        deletedListItems: [{ index: 1, value: "a" }, { index: 3, value: "a" }],
        newListItems: ["e"],
      })

      assert.deepStrictEqual(list, ["a", "b", "d", "e"])
    })

    // Each case loads the list, lets another client change it before the save, and expects no write.
    const staleCases: {
      name: string
      loaded: string[]
      current: string[]
      listUpdates?: { index: number; oldValue: string; value: string }[]
      deletedListItems?: { index: number; value: string }[]
      error: RegExp
    }[] = [
      {
        name: "the list grew at the head (LPUSH)",
        loaded: ["a", "b", "c"],
        current: ["n", "a", "b", "c"],
        listUpdates: [{ index: 2, oldValue: "c", value: "z" }],
        deletedListItems: [{ index: 0, value: "a" }],
        error: /index 2, 0\)/,
      },
      {
        name: "the list rotated with the same length (LPOP + RPUSH)",
        loaded: ["a", "b", "c"],
        current: ["b", "c", "d"],
        listUpdates: [{ index: 1, oldValue: "b", value: "B" }],
        error: /index 1\)/,
      },
      {
        name: "another client set the edited element (LSET)",
        loaded: ["a", "b"],
        current: ["a", "other"],
        listUpdates: [{ index: 1, oldValue: "b", value: "mine" }],
        error: /index 1\)/,
      },
      {
        name: "the list got shorter than a deleted index",
        loaded: ["a", "b", "c"],
        current: ["b", "c"],
        listUpdates: [{ index: 0, oldValue: "a", value: "A" }],
        deletedListItems: [{ index: 2, value: "c" }],
        error: /index 0, 2\)/,
      },
    ]

    for (const { name, current, listUpdates, deletedListItems, error } of staleCases) {
      it(`refuses the save and writes nothing when ${name}`, async () => {
        const { client, list } = createListClient(current)
        const { mockWs: ws, messages } = createMockWs()

        await updateKey(client as any, ws as any, {
          connectionId: "conn-123",
          key: "mylist",
          keyType: "list",
          listUpdates,
          deletedListItems,
          newListItems: ["appended"],
          ttl: 60,
        })

        const failed = getMessageOfType(messages, VALKEY.KEYS.updateKeyFailed)
        assert.match(failed.payload.error, /^The list changed after it was loaded/)
        assert.match(failed.payload.error, error)
        assert.strictEqual(client.exec.mock.calls.length, 0)
        assert.deepStrictEqual(list, current)
      })
    }

    it("refuses to delete an element that another client replaced with bytes that read like the loaded text", async () => {
      // The editor loaded the 4-character text "\x80"; the byte 0x80 is shown as the same escaped text.
      const { client, list } = createListClient(["a", "b"])
      client.customCommand.mock.mockImplementation(async (cmd: string[]) =>
        cmd[0] === "LINDEX" && cmd[2] === "1" ? Buffer.from([0x80]) : Buffer.from(list[Number(cmd[2])]),
      )
      const { mockWs: ws, messages } = createMockWs()

      await updateKey(client as any, ws as any, {
        connectionId: "conn-123",
        key: "mylist",
        keyType: "list",
        deletedListItems: [{ index: 1, value: "\\x80" }],
      })

      const failed = getMessageOfType(messages, VALKEY.KEYS.updateKeyFailed)
      assert.match(failed.payload.error, /^The list changed after it was loaded \(elements at index 1\)/)
      assert.strictEqual(client.exec.mock.calls.length, 0)
    })

    it("saves when another client changed only elements the save does not touch", async () => {
      const { client, list } = createListClient(["a", "b", "other"])

      await updateKey(client as any, mockWs, {
        connectionId: "conn-123",
        key: "mylist",
        keyType: "list",
        listUpdates: [{ index: 0, oldValue: "a", value: "A" }],
        deletedListItems: [{ index: 1, value: "b" }],
      })

      assert.deepStrictEqual(list, ["A", "other"])
    })

    for (const [name, listUpdates] of [
      ["a list update has no old value", [{ index: 0, value: "A" }]],
      ["an index is negative", [{ index: -1, oldValue: "c", value: "C" }]],
      ["an index is not an integer", [{ index: 0.5, oldValue: "a", value: "A" }]],
    ] as const) {
      it(`rejects the save before any read when ${name}`, async () => {
        const { client, list } = createListClient(["a", "b", "c"])
        const { mockWs: ws, messages } = createMockWs()

        await updateKey(client as any, ws as any, {
          connectionId: "conn-123",
          key: "mylist",
          keyType: "list",
          listUpdates: listUpdates as any,
        })

        const failed = getMessageOfType(messages, VALKEY.KEYS.updateKeyFailed)
        assert.match(failed.payload.error, /needs a non-negative index and the element's loaded value/)
        assert.strictEqual(client.customCommand.mock.calls.length, 0)
        assert.strictEqual(client.exec.mock.calls.length, 0)
        assert.deepStrictEqual(list, ["a", "b", "c"])
      })
    }
  })
})

function createCommandClient(handler: (cmd: string[]) => any) {
  return { customCommand: mock.fn(async (cmd: string[]) => handler(cmd)) }
}

function callsFor(client: { customCommand: any }, command: string): string[][] {
  return client.customCommand.mock.calls
    .map((call: any) => call.arguments[0] as string[])
    .filter((cmd: string[]) => cmd[0] === command)
}

const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => `item${from + i}`)

describe("getKeyInfo paged collections", () => {
  it("returns the first hash page with the next scan cursor", async () => {
    const client = createCommandClient((cmd) => ({
      TYPE: "hash",
      TTL: -1,
      MEMORY: 200,
      HLEN: 500,
      HSCAN: ["17", range(0, 100)],
    } as Record<string, any>)[cmd[0]])

    const result = await getKeyInfo(client as any, "myhash")

    assert.deepStrictEqual(callsFor(client, "HSCAN"), [["HSCAN", "myhash", "0", "COUNT", "50"]])
    assert.strictEqual(result.collectionSize, 500)
    assert.strictEqual(result.cursor, "17")
    assert.strictEqual(result.elements.length, 50)
    assert.deepStrictEqual(result.elements[0], { key: "item0", value: "item1" })
  })

  it("keeps scanning until the page is full and drops repeated hash fields", async () => {
    const scans: Record<string, any> = {
      "0": ["5", ["f1", "v1"]],
      "5": ["9", ["f1", "v1", "f2", "v2"]],
      "9": ["0", ["f3", "v3"]],
    }
    const client = createCommandClient((cmd) => {
      if (cmd[0] === "HSCAN") return scans[cmd[2]]
      return ({ TYPE: "hash", TTL: -1, MEMORY: 200, HLEN: 3 } as Record<string, any>)[cmd[0]]
    })

    const result = await getKeyInfo(client as any, "myhash")

    assert.deepStrictEqual(callsFor(client, "HSCAN").map((cmd) => cmd[2]), ["0", "5", "9"])
    assert.deepStrictEqual(result.elements, [
      { key: "f1", value: "v1" },
      { key: "f2", value: "v2" },
      { key: "f3", value: "v3" },
    ])
    assert.strictEqual(result.cursor, undefined)
  })

  it("returns the first list page with the next position as the cursor", async () => {
    const client = createCommandClient((cmd) => ({
      TYPE: "list",
      TTL: -1,
      MEMORY: 200,
      LLEN: 120,
      LRANGE: range(0, 50),
    } as Record<string, any>)[cmd[0]])

    const result = await getKeyInfo(client as any, "mylist")

    assert.deepStrictEqual(callsFor(client, "LRANGE"), [["LRANGE", "mylist", "0", "49"]])
    assert.strictEqual(result.collectionSize, 120)
    assert.strictEqual(result.cursor, "50")
    assert.strictEqual(result.elements.length, 50)
  })

  it("returns no cursor when the whole list fits in one page", async () => {
    const client = createMockClient({ TYPE: "list", TTL: -1, MEMORY: 100, LLEN: 2, LRANGE: ["a", "b"] })

    const result = await getKeyInfo(client as any, "mylist")

    assert.deepStrictEqual(result.elements, ["a", "b"])
    assert.strictEqual(result.cursor, undefined)
  })

  it("pages sorted sets by position with scores", async () => {
    const members = [{ key: "m1", value: 1 }, { key: "m2", value: 1 }]
    const client = createCommandClient((cmd) => ({
      TYPE: "zset",
      TTL: -1,
      MEMORY: 200,
      ZCARD: 80,
      ZRANGE: members,
    } as Record<string, any>)[cmd[0]])

    const result = await getKeyInfo(client as any, "myzset")

    assert.deepStrictEqual(callsFor(client, "ZRANGE"), [["ZRANGE", "myzset", "0", "49", "WITHSCORES"]])
    assert.deepStrictEqual(result.elements, members)
    assert.strictEqual(result.cursor, "2")
  })

  it("loads the first page of a paged key larger than the size limit", async () => {
    const client = createMockClient({
      TYPE: "set",
      TTL: -1,
      MEMORY: 10_000_000,
      SCARD: 3,
      SSCAN: ["0", ["a", "b", "c"]],
    })

    const result = await getKeyInfo(client as any, "bigset")

    assert.strictEqual(result.elementsWarning, undefined)
    assert.deepStrictEqual(result.elements, ["a", "b", "c"])
  })

  it("still shows the size warning for a string larger than the size limit", async () => {
    const client = createMockClient({ TYPE: "string", TTL: -1, MEMORY: 10_000_000, GET: "value" })

    const result = await getKeyInfo(client as any, "bigstring")

    assert.ok(result.elementsWarning)
    assert.strictEqual(result.elements, undefined)
  })

  it("re-fetches as many elements as requested when given a count", async () => {
    const client = createCommandClient((cmd) => ({
      TYPE: "list",
      TTL: -1,
      MEMORY: 200,
      LLEN: 500,
      LRANGE: range(0, 120),
    } as Record<string, any>)[cmd[0]])

    const result = await getKeyInfo(client as any, "mylist", undefined, 120)

    assert.deepStrictEqual(callsFor(client, "LRANGE"), [["LRANGE", "mylist", "0", "119"]])
    assert.strictEqual(result.cursor, "120")
  })

  it("never fetches less than one page when the count is smaller", async () => {
    const client = createCommandClient((cmd) => ({
      TYPE: "list",
      TTL: -1,
      MEMORY: 200,
      LLEN: 500,
      LRANGE: range(0, 50),
    } as Record<string, any>)[cmd[0]])

    await getKeyInfo(client as any, "mylist", undefined, 3)

    assert.deepStrictEqual(callsFor(client, "LRANGE"), [["LRANGE", "mylist", "0", "49"]])
  })
})

describe("getKeyElements", () => {
  let mockWs: any
  let messages: string[]

  beforeEach(() => {
    const ws = createMockWs()
    mockWs = ws.mockWs
    messages = ws.messages
  })

  it("fetches the next list page from the cursor position", async () => {
    const client = createMockClient({ LLEN: 120, LRANGE: range(50, 100) })

    await getKeyElements(client as any, mockWs, { connectionId: "conn-1", key: "mylist", keyType: "list", cursor: "50" })

    assert.deepStrictEqual(callsFor(client, "LRANGE"), [["LRANGE", "mylist", "50", "99"]])
    const message = getMessageOfType(messages, VALKEY.KEYS.getKeyElementsFulfilled)
    assert.deepStrictEqual(message.payload, {
      connectionId: "conn-1",
      key: "mylist",
      cursor: "50",
      nextCursor: "100",
      elements: range(50, 100),
      collectionSize: 120,
    })
  })

  it("returns no next cursor on the last sorted set page", async () => {
    const members = [{ key: "m51", value: 2 }, { key: "m52", value: 3 }]
    const client = createMockClient({ ZCARD: 52, ZRANGE: members })

    await getKeyElements(client as any, mockWs, { connectionId: "conn-1", key: "myzset", keyType: "zset", cursor: "50" })

    assert.deepStrictEqual(callsFor(client, "ZRANGE"), [["ZRANGE", "myzset", "50", "99", "WITHSCORES"]])
    const message = getMessageOfType(messages, VALKEY.KEYS.getKeyElementsFulfilled)
    assert.deepStrictEqual(message.payload.elements, members)
    assert.strictEqual(message.payload.nextCursor, undefined)
  })

  it("continues a set scan from the given cursor", async () => {
    const client = createMockClient({ SCARD: 3, SSCAN: ["0", ["c"]] })

    await getKeyElements(client as any, mockWs, { connectionId: "conn-1", key: "myset", keyType: "set", cursor: "42" })

    assert.deepStrictEqual(callsFor(client, "SSCAN"), [["SSCAN", "myset", "42", "COUNT", "50"]])
    const message = getMessageOfType(messages, VALKEY.KEYS.getKeyElementsFulfilled)
    assert.deepStrictEqual(message.payload.elements, ["c"])
    assert.strictEqual(message.payload.nextCursor, undefined)
  })

  it("flags binary elements with indexes relative to the page it returns", async () => {
    const client = createMockClient({
      ZCARD: 53,
      ZRANGE: [{ key: Buffer.from("m50"), value: 1 }, { key: Buffer.from([0xc3, 0x28]), value: 2 }],
    })

    await getKeyElements(client as any, mockWs, { connectionId: "conn-1", key: "myzset", keyType: "zset", cursor: "50" })

    const message = getMessageOfType(messages, VALKEY.KEYS.getKeyElementsFulfilled)
    assert.deepStrictEqual(message.payload.elements, [{ key: "m50", value: 1 }, { key: "\\xc3(", value: 2 }])
    assert.deepStrictEqual(message.payload.binaryIndexes, [1])
    assert.strictEqual(message.payload.nextCursor, "52")
  })

  it("flags binary hash field names and values on a later page", async () => {
    const client = createMockClient({
      HLEN: 3,
      HSCAN: [Buffer.from("0"), [Buffer.from([0xff]), Buffer.from("v"), Buffer.from("f"), Buffer.from([0x80])]],
    })

    await getKeyElements(client as any, mockWs, { connectionId: "conn-1", key: "myhash", keyType: "hash", cursor: "7" })

    const message = getMessageOfType(messages, VALKEY.KEYS.getKeyElementsFulfilled)
    assert.deepStrictEqual(message.payload.elements, [{ key: "\\xff", value: "v" }, { key: "f", value: "\\x80" }])
    assert.deepStrictEqual(message.payload.binaryKeyIndexes, [0])
    assert.deepStrictEqual(message.payload.binaryValueIndexes, [1])
  })

  it("returns an empty page with no next cursor when the cursor is past the end", async () => {
    const client = createMockClient({ LLEN: 10, LRANGE: [] })

    await getKeyElements(client as any, mockWs, { connectionId: "conn-1", key: "mylist", keyType: "list", cursor: "50" })

    const message = getMessageOfType(messages, VALKEY.KEYS.getKeyElementsFulfilled)
    assert.deepStrictEqual(message.payload.elements, [])
    assert.strictEqual(message.payload.nextCursor, undefined)
  })

  it("sends a failure for a key type that is not paged", async () => {
    const client = createMockClient({})

    await getKeyElements(client as any, mockWs, { connectionId: "conn-1", key: "mystring", keyType: "string", cursor: "0" })

    const message = getMessageOfType(messages, VALKEY.KEYS.getKeyElementsFailed)
    assert.deepStrictEqual(message.payload, {
      connectionId: "conn-1",
      key: "mystring",
      error: "Pagination not supported for key type: string",
    })
    assert.strictEqual(client.customCommand.mock.calls.length, 0)
  })

  it("sends a failure when Valkey returns an error", async () => {
    const client = createCommandClient(() => {
      throw new Error("WRONGTYPE Operation against a key holding the wrong kind of value")
    })

    await getKeyElements(client as any, mockWs, { connectionId: "conn-1", key: "mylist", keyType: "list", cursor: "0" })

    const message = getMessageOfType(messages, VALKEY.KEYS.getKeyElementsFailed)
    assert.strictEqual(message.payload.key, "mylist")
    assert.match(message.payload.error, /WRONGTYPE/)
    assert.strictEqual(getMessageOfType(messages, VALKEY.KEYS.getKeyElementsFulfilled), undefined)
  })
})

describe("updateKey set edits", () => {
  let mockWs: any
  let messages: string[]

  beforeEach(() => {
    ({ mockWs, messages } = createMockWs())
  })

  afterEach(() => {
    mock.restoreAll()
  })

  // A client backed by an in-memory set. Emptying the set deletes the key and its TTL.
  function createSetClient(clientType: ClientType, initial: string[], initialTtl: number) {
    const members = new Set(initial)
    let ttl = initialTtl

    const client = createBatchingClient(
      ([command, , ...values]) => {
        if (command === "SADD") values.forEach((value) => members.add(value))
        if (command === "SREM") {
          values.forEach((value) => members.delete(value))
          if (members.size === 0) ttl = -1
        }
      },
      { TYPE: "set", TTL: -1, SCARD: 0, SSCAN: ["0", []] },
      clientType,
    )

    return { client, members, ttl: () => ttl }
  }

  const cases = [
    {
      name: "keeps both members when two members are swapped",
      initial: ["a", "b"],
      edit: { setUpdates: [{ oldValue: "a", newValue: "b" }, { oldValue: "b", newValue: "a" }] },
      expected: ["a", "b"],
    },
    {
      name: "keeps every edited member when edits chain into each other",
      initial: ["1", "2", "3"],
      edit: { setUpdates: [{ oldValue: "1", newValue: "2" }, { oldValue: "2", newValue: "3" }, { oldValue: "3", newValue: "4" }] },
      expected: ["2", "3", "4"],
    },
    {
      name: "keeps the TTL when the only member is replaced",
      initial: ["a"],
      ttl: 100,
      edit: { setUpdates: [{ oldValue: "a", newValue: "b" }] },
      expected: ["b"],
    },
    {
      name: "keeps a member that one row deletes and another row's edit or new item adds",
      initial: ["a", "b", "c"],
      edit: { setUpdates: [{ oldValue: "b", newValue: "a" }], deletedSetItems: ["a", "c"], newSetItems: ["c", "d"] },
      expected: ["a", "c", "d"],
    },
    {
      name: "applies deletes, edits and new items that do not overlap",
      initial: ["a", "b", "c"],
      edit: { setUpdates: [{ oldValue: "a", newValue: "x" }], deletedSetItems: ["b"], newSetItems: ["y"] },
      expected: ["c", "x", "y"],
    },
  ]

  for (const clientType of CLIENT_TYPES) {
    for (const { name, initial, ttl = -1, edit, expected } of cases) {
      it(`${clientType.name}: ${name}`, async () => {
        const { client, members, ttl: ttlAfter } = createSetClient(clientType, initial, ttl)

        await updateKey(client, mockWs, { connectionId: "conn-1", key: "s", keyType: "set", ...edit })

        assert.deepStrictEqual([...members].sort(), expected)
        assert.strictEqual(ttlAfter(), ttl)
        assert.ok(getMessageOfType(messages, VALKEY.KEYS.updateKeyFulfilled))
      })
    }
  }
})
