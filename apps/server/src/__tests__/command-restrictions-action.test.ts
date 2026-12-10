import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { GlideClient, GlideClusterClient } from "@valkey/valkey-glide"
import { VALKEY } from "valkey-common"
import { sendRequested } from "../actions/command"
import { createOwnerState } from "../owner"
import { createSocketBinding } from "../socket-binding"
import type { Deps } from "../actions/utils"
import type WebSocket from "ws"

describe("Send Command connection-state restrictions", () => {
  for (const Client of [GlideClient, GlideClusterClient]) {
    for (const command of ["SELECT 1", "auth user secret", "\"HELLO\" 3", "'reset'", "QUIT"]) {
      it(`rejects ${command.split(" ")[0]} for ${Client.name} before executing it`, async () => {
        const client = Object.create(Client.prototype) as GlideClient | GlideClusterClient
        let calls = 0
        client.customCommand = async () => { calls++; return "OK" }
        const messages: string[] = []
        const connectionId = "test-connection"
        const deps: Deps = {
          ws: { send: (message: string) => messages.push(message) } as unknown as WebSocket,
          connectionId,
          clients: new Map([[connectionId, { client }]]),
          metricsServerMap: new Map(),
          connectedNodesByCluster: new Map(),
          clusterNodesRegistry: new Map(),
          ownerKey: "password~default",
          ownerState: createOwnerState("password~default"),
          binding: createSocketBinding(),
        }
        await sendRequested(deps)({
          type: VALKEY.COMMAND.sendRequested,
          payload: { connectionId, command },
          meta: undefined,
        })
        assert.equal(calls, 0)
        assert.equal(messages.length, 1)
        const reply = JSON.parse(messages[0])
        assert.equal(reply.type, VALKEY.COMMAND.sendFailed)
        assert.match(reply.payload, /^Command blocked:/)
        assert.equal(reply.meta.connectionId, connectionId)
      })
    }
  }
})

describe("Send Command argument parsing", () => {
  const run = async (command: string) => {
    const client = Object.create(GlideClient.prototype) as GlideClient
    const calls: unknown[] = []
    client.customCommand = async (args) => { calls.push(args); return 1 }
    const messages: string[] = []
    const connectionId = "test-connection"
    const deps: Deps = {
      ws: { send: (message: string) => messages.push(message) } as unknown as WebSocket,
      connectionId,
      clients: new Map([[connectionId, { client }]]),
      metricsServerMap: new Map(),
      connectedNodesByCluster: new Map(),
      clusterNodesRegistry: new Map(),
      ownerKey: "password~default",
      ownerState: createOwnerState("password~default"),
      binding: createSocketBinding(),
    }
    await sendRequested(deps)({
      type: VALKEY.COMMAND.sendRequested,
      payload: { connectionId, command },
      meta: undefined,
    })
    return { calls, messages }
  }

  for (const command of ["DEL user:o'neil", "RPUSH q it's", "GET \"unterminated"]) {
    it(`rejects ${command} before executing it`, async () => {
      const { calls, messages } = await run(command)
      assert.equal(calls.length, 0)
      assert.equal(messages.length, 1)
      const reply = JSON.parse(messages[0])
      assert.equal(reply.type, VALKEY.COMMAND.sendFailed)
      assert.equal(reply.payload, "Invalid argument(s)")
      assert.equal(reply.meta.command, command)
    })
  }

  it("sends escapes the way valkey-cli does", async () => {
    const { calls } = await run("SET k \"a\\nb\" 'C:\\tmp'")
    assert.deepEqual(calls, [["SET", "k", "a\nb", "C:\\tmp"]])
  })
})
