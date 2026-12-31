/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it } from "node:test"
import assert from "node:assert"
import { VALKEY } from "valkey-common"
import { replyToRejectedAction } from "../action-rejected"
import { resolveAction, createSocketBinding } from "../socket-binding"

const socket = (readyState = 1) => {
  const sent: string[] = []
  return { OPEN: 1, readyState, send: (message: string) => sent.push(message), sent } as any
}

describe("replyToRejectedAction", () => {
  it("sends actionRejected with the action type, the connectionId and the reason", () => {
    const ws = socket()
    replyToRejectedAction(ws, { type: VALKEY.COMMAND.sendRequested, payload: { connectionId: "h-6379-db0" } }, "not bound")
    assert.deepStrictEqual(ws.sent.map((m: string) => JSON.parse(m)), [{
      type: VALKEY.ERROR.actionRejected,
      payload: { actionType: VALKEY.COMMAND.sendRequested, connectionId: "h-6379-db0", reason: "not bound" },
    }])
  })

  it("leaves out a connectionId that is not a string", () => {
    const ws = socket()
    replyToRejectedAction(ws, { type: "x/y", payload: { connectionId: { $ne: 1 } } }, "missing connectionId")
    assert.deepStrictEqual(JSON.parse(ws.sent[0]).payload, { actionType: "x/y", reason: "missing connectionId" })
  })

  it("sends nothing to a closed socket", () => {
    const ws = socket(3)
    replyToRejectedAction(ws, { type: "x/y", payload: {} }, "r")
    assert.deepStrictEqual(ws.sent, [])
  })

  it("replies to an action that resolveAction rejects, with the resolveAction reason", () => {
    const ws = socket()
    const action = { type: VALKEY.COMMAND.sendRequested, payload: { connectionId: "h-6379-db0", command: "PING" } }
    const resolved = resolveAction(createSocketBinding(), action)
    assert.strictEqual(resolved.ok, false)
    if (!resolved.ok) replyToRejectedAction(ws, action, resolved.reason)
    const reply = JSON.parse(ws.sent[0])
    assert.strictEqual(reply.type, "error/actionRejected")
    assert.match(reply.payload.reason, /not bound to this socket/)
    assert.doesNotMatch(ws.sent[0], /PING/)
  })
})
