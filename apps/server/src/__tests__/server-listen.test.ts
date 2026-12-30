import { describe, it } from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import { bindHttpServer } from "../server-listen"
import type { AddressInfo } from "node:net"

const listen = (server: http.Server, port: number) =>
  new Promise<void>((resolve, reject) => {
    bindHttpServer(server, { port, bindHost: "127.0.0.1", onListening: resolve, onError: reject })
  })

describe("bindHttpServer", () => {
  it("calls onListening when the bind succeeds", async () => {
    const server = http.createServer()
    try {
      await listen(server, 0)
      assert.ok((server.address() as AddressInfo).port > 0)
    } finally {
      server.close()
    }
  })

  it("calls onError with EADDRINUSE when another process holds the port", async () => {
    const holder = http.createServer()
    const server = http.createServer()
    try {
      await listen(holder, 0)
      const { port } = holder.address() as AddressInfo
      const err = await new Promise<NodeJS.ErrnoException>((resolve) => {
        bindHttpServer(server, {
          port,
          bindHost: "127.0.0.1",
          onListening: () => assert.fail("expected EADDRINUSE"),
          onError: resolve,
        })
      })
      assert.equal(err.code, "EADDRINUSE")
    } finally {
      holder.close()
      server.close()
    }
  })

  it("removes its error listener after a successful bind", async () => {
    const server = http.createServer()
    try {
      const before = server.listenerCount("error")
      await listen(server, 0)
      assert.equal(server.listenerCount("error"), before)
    } finally {
      server.close()
    }
  })
})
