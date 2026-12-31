import { describe, expect, it, vi } from "vitest"
import { AUTH_FAILED_EXIT_CODE, CollectorAuthError, checkCollectorAuth } from "./collector-auth.js"

const fakeClient = ({ connect = async () => {}, call = async () => "OK" } = {}) => {
  const client = { on: vi.fn(), connect: vi.fn(connect), call: vi.fn(call), disconnect: vi.fn() }
  return { client, createClient: vi.fn(() => client) }
}

describe("checkCollectorAuth", () => {
  it("sends AUTH with the user name and password, and closes the socket", async () => {
    const { client, createClient } = fakeClient()
    await checkCollectorAuth({ host: "h", port: 6379, username: "va_collector", password: "pw" }, { createClient })
    expect(client.call).toHaveBeenCalledWith("AUTH", "va_collector", "pw")
    expect(client.disconnect).toHaveBeenCalled()
    expect(createClient.mock.calls[0][0]).toMatchObject({ host: "h", port: 6379, lazyConnect: true, maxRetriesPerRequest: 0 })
    expect(createClient.mock.calls[0][0].retryStrategy()).toBeNull()
  })

  it("throws CollectorAuthError for WRONGPASS, with no password in the message", async () => {
    const { client, createClient } = fakeClient({
      call: async () => { throw new Error("WRONGPASS invalid username-password pair or user is disabled.") },
    })
    const error = await checkCollectorAuth({ host: "h", port: 1, username: "u", password: "secret-pw" }, { createClient }).catch((e) => e)
    expect(error).toBeInstanceOf(CollectorAuthError)
    expect(error.message).not.toContain("secret-pw")
    expect(client.disconnect).toHaveBeenCalled()
  })

  it("throws the socket error for a node that is down, which is not an AUTH failure", async () => {
    const { createClient } = fakeClient({ connect: async () => { throw new Error("connect ECONNREFUSED") } })
    const error = await checkCollectorAuth({ host: "h", port: 1, password: "pw" }, { createClient }).catch((e) => e)
    expect(error).not.toBeInstanceOf(CollectorAuthError)
    expect(error.message).toContain("ECONNREFUSED")
  })

  it("sends PING when there is no password", async () => {
    const { client, createClient } = fakeClient()
    await checkCollectorAuth({ host: "h", port: 1 }, { createClient })
    expect(client.call).toHaveBeenCalledWith("PING")
  })

  it("uses exit code 78", () => {
    expect(AUTH_FAILED_EXIT_CODE).toBe(78)
  })
})
