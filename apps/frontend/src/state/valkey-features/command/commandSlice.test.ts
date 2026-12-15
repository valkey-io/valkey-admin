import { describe, it, expect } from "vitest"
import { VALKEY } from "@common/src/constants.ts"
import commandReducer, {
  sendRequested,
  setCommandHistoryLimit,
  commandHistoryKey,
  type CommandState
} from "./commandSlice"

describe("commandSlice", () => {
  const initialState: CommandState = {
    limit: 10,
    connections: {},
  }

  it("handles sendRequested by setting pending to true", () => {
    const state = commandReducer(
      initialState,
      sendRequested({ command: "PING", connectionId: "conn-1" }),
    )
    expect(state.connections["conn-1"].pending).toBe(true)
  })

  it("handles sendFulfilled with durationMs", () => {
    const action = {
      type: VALKEY.COMMAND.sendFulfilled,
      payload: "PONG",
      meta: {
        command: "PING",
        connectionId: "conn-1",
        durationMs: 1.45,
      },
    }
    // @ts-expect-error Action structure for slice
    const state = commandReducer(initialState, action)
    expect(state.connections["conn-1"].pending).toBe(false)
    expect(state.connections["conn-1"].commands.length).toBe(1)
    const cmd = state.connections["conn-1"].commands[0]
    expect(cmd.command).toBe("PING")
    expect(cmd.response).toBe("PONG")
    expect(cmd.isFulfilled).toBe(true)
    expect(cmd.durationMs).toBe(1.45)
  })

  it("handles sendFailed with durationMs", () => {
    const action = {
      type: VALKEY.COMMAND.sendFailed,
      payload: "ERR unknown command",
      meta: {
        command: "FOO",
        connectionId: "conn-1",
        durationMs: 0.82,
      },
    }
    // @ts-expect-error Action structure for slice
    const state = commandReducer(initialState, action)
    expect(state.connections["conn-1"].pending).toBe(false)
    expect(state.connections["conn-1"].commands.length).toBe(1)
    const cmd = state.connections["conn-1"].commands[0]
    expect(cmd.command).toBe("FOO")
    expect(cmd.error).toBe("ERR unknown command")
    expect(cmd.isFulfilled).toBe(false)
    expect(cmd.durationMs).toBe(0.82)
  })

  it("updates history limit", () => {
    const state = commandReducer(initialState, setCommandHistoryLimit(25))
    expect(state.limit).toBe(25)
  })

  describe("node pages", () => {
    it("keys the history of a node page by connectionId and nodeId", () => {
      let state = commandReducer(initialState, sendRequested({ command: "INFO", connectionId: "c-7001-db0", nodeId: "n-7002" }))
      expect(state.connections["c-7001-db0|n-7002"].pending).toBe(true)
      const fulfilled = (command: string, meta: Record<string, string>) =>
        ({ type: VALKEY.COMMAND.sendFulfilled, payload: "ok", meta: { command, ...meta } })
      state = commandReducer(state, fulfilled("INFO", { connectionId: "c-7001-db0", nodeId: "n-7002" }))
      state = commandReducer(state, fulfilled("PING", { connectionId: "c-7001-db0" }))
      expect(state.connections["c-7001-db0|n-7002"].commands.map((c) => c.command)).toEqual(["INFO"])
      expect(state.connections["c-7001-db0"].commands.map((c) => c.command)).toEqual(["PING"])
    })

    it("selects the history of a node page with commandHistoryKey", () => {
      expect(commandHistoryKey("c-7001-db0", "n-7002")).toBe("c-7001-db0|n-7002")
      expect(commandHistoryKey("c-7001-db0")).toBe("c-7001-db0")
    })
  })
})
