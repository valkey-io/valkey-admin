import { describe, it } from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import {
  bindHttpServer,
  resolveLoopbackConnectHost,
  resolveServerPort
} from "../server-listen.js"

describe("resolveServerPort", () => {
  it("uses ephemeral port 0 in Electron mode when PORT is unset", () => {
    assert.equal(resolveServerPort(undefined, "Electron"), 0)
    assert.equal(resolveServerPort("", "Electron"), 0)
  })

  it("honors explicit PORT=0 instead of falling back to 8080", () => {
    assert.equal(resolveServerPort("0", undefined), 0)
    assert.equal(resolveServerPort("0", "Web"), 0)
  })

  it("defaults to 8080 in non-Electron modes and respects explicit valid ports", () => {
    assert.equal(resolveServerPort(undefined, undefined), 8080)
    assert.equal(resolveServerPort("9090", "Electron"), 9090)
    assert.equal(resolveServerPort("not-a-port", "Web"), 8080)
  })
})

describe("resolveLoopbackConnectHost", () => {
  it("maps bind hosts to explicit loopback IP literals instead of localhost", () => {
    assert.equal(resolveLoopbackConnectHost("127.0.0.1"), "127.0.0.1")
    assert.equal(resolveLoopbackConnectHost("0.0.0.0"), "127.0.0.1")
    assert.equal(resolveLoopbackConnectHost("::1"), "[::1]")
    assert.equal(resolveLoopbackConnectHost("[::1]"), "[::1]")
    assert.equal(resolveLoopbackConnectHost("::"), "[::1]")
  })
})

describe("bindHttpServer", () => {
  it("reports an ephemeral port on listen and invokes onError on EADDRINUSE", async () => {
    const primary = http.createServer()
    const occupant = http.createServer()
    try {
      const boundPort = await new Promise<number>((resolve, reject) => {
        bindHttpServer(primary, {
          port: 0,
          bindHost: "127.0.0.1",
          onListening: resolve,
          onError: reject,
        })
      })
      assert.ok(boundPort > 0)

      const bindError = await new Promise<NodeJS.ErrnoException>((resolve) => {
        bindHttpServer(occupant, {
          port: boundPort,
          bindHost: "127.0.0.1",
          onListening: () => assert.fail("expected EADDRINUSE"),
          onError: resolve,
        })
      })
      assert.equal(bindError.code, "EADDRINUSE")
    } finally {
      primary.close()
      occupant.close()
    }
  })
})
