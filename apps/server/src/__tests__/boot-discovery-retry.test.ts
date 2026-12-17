import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { retryBootDiscovery } from "../boot-discovery-retry"

describe("retryBootDiscovery", () => {
  it("returns immediately on first success without sleeping", async () => {
    const delays: number[] = []
    const result = await retryBootDiscovery(async () => "ok", {
      sleep: async (ms) => { delays.push(ms) },
      logger: () => {},
    })
    assert.equal(result, "ok")
    assert.deepEqual(delays, [])
  })

  it("retries transient failures with capped exponential backoff and succeeds", async () => {
    let attempts = 0
    const delays: number[] = []
    const logs: string[] = []

    const result = await retryBootDiscovery(
      async () => {
        attempts++
        if (attempts < 4) {
          throw new Error(`DNS not ready (${attempts})`)
        }
        return "connected"
      },
      {
        maxAttempts: 5,
        initialDelayMs: 100,
        maxDelayMs: 250,
        sleep: async (ms) => { delays.push(ms) },
        logger: (msg) => { logs.push(msg) },
      },
    )

    assert.equal(result, "connected")
    assert.equal(attempts, 4)
    assert.deepEqual(delays, [100, 200, 250])
    assert.equal(logs.length, 3)
  })

  it("throws the last error after exhausting maxAttempts", async () => {
    let attempts = 0
    const delays: number[] = []

    await assert.rejects(
      () =>
        retryBootDiscovery(
          async () => {
            attempts++
            throw new Error(`attempt ${attempts} failed`)
          },
          {
            maxAttempts: 3,
            initialDelayMs: 50,
            maxDelayMs: 500,
            sleep: async (ms) => { delays.push(ms) },
            logger: () => {},
          },
        ),
      /attempt 3 failed/,
    )

    assert.equal(attempts, 3)
    assert.deepEqual(delays, [50, 100])
  })
})
