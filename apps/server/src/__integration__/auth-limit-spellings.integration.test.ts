import { after, before, describe, it } from "node:test"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { GlideClient } from "@valkey/valkey-glide"
import { VALKEY, buildNormalizedConnectionId } from "valkey-common"
import { WsClient } from "./harness/wsClient"
import { defaultStandaloneConnectionDetails, WS_URL } from "./harness/fixture"

const AUTH_FAILURE_LIMIT = 10

/** Failed AUTH attempts that Valkey logged for `username` (see `auth-probe-retry.integration.test.ts`). */
const failedAuthCount = async (client: GlideClient, username: string): Promise<number> => {
  const entries = await client.customCommand(["ACL", "LOG"]) as Array<Array<{ key: string; value: unknown }> | Record<string, unknown>>
  return entries
    .map((entry) => Array.isArray(entry) ? Object.fromEntries(entry.map(({ key, value }) => [key, value])) : entry)
    .filter((entry) => entry.reason === "auth" && entry.username === username)
    .reduce((total, entry) => total + Number(entry.count), 0)
}

/** The text of a Send Command reply, as in `collector-access.integration.test.ts`. */
const replyText = (payload: unknown) => (typeof payload === "string"
  ? payload
  : Object.entries(payload ?? {}).map(([k, v]) => `${k}:${String(v)}`).join("\n"))

/** The IPv4 address of `valkey-standalone` on the compose network, from the server's own connection. */
const standaloneIp = async (ws: WsClient): Promise<string> => {
  const connectionDetails = defaultStandaloneConnectionDetails()
  const connectionId = buildNormalizedConnectionId(connectionDetails.host, connectionDetails.port, 0)
  ws.send({ type: VALKEY.CONNECTION.connectPending, payload: { connectionId, connectionDetails } })
  await ws.waitFor(VALKEY.CONNECTION.standaloneConnectFulfilled, 30000)
  ws.send({ type: VALKEY.COMMAND.sendRequested, payload: { connectionId, command: "CLIENT INFO" } })
  const info = await ws.waitFor(VALKEY.COMMAND.sendFulfilled, 10000)
  const laddr = / laddr=(\d+\.\d+\.\d+\.\d+):6379/.exec(replyText(info.payload))?.[1]
  assert.ok(laddr, `the IP of valkey-standalone from CLIENT INFO: ${replyText(info.payload).slice(0, 120)}`)
  return laddr
}

/** Other spellings of one IPv4 address that the OS resolver accepts: `a.b.d`, one 32-bit number, and hex octets. */
const spellingsOf = (ip: string): string[] => {
  const [a, b, c, d] = ip.split(".").map(Number)
  return [
    ip,
    `${a}.${b}.${c * 256 + d}`,
    String(((a << 24) >>> 0) + (b << 16) + (c << 8) + d),
    [a, b, c, d].map((n) => `0x${n.toString(16)}`).join("."),
  ]
}

/**
 * H1: the failed-AUTH limit was keyed on the host text, so every spelling of
 * one node got its own 10 attempts. The limit is now keyed on the address the
 * probe's socket reached, so the node gets no more than 10 in a window,
 * whatever names the attempts use.
 */
describe("integration / failed-AUTH limit across host spellings", async () => {
  const ws = await WsClient.connect(WS_URL)
  let observer: GlideClient
  let hosts: string[]

  before(async () => {
    // The standalone node's `default` user has no password.
    observer = await GlideClient.createClient({ addresses: [{ host: "localhost", port: 6379 }], requestTimeout: 5000 })
    hosts = ["valkey-standalone", "VALKEY-STANDALONE", ...spellingsOf(await standaloneIp(ws))]
  })

  after(async () => {
    observer?.close()
    await ws.close()
  })

  it(`lets no more than ${AUTH_FAILURE_LIMIT} wrong passwords reach the node through other spellings`, { timeout: 120_000 }, async () => {
    // A user that does not exist gets WRONGPASS. A new name keeps this test
    // apart from other tests and from earlier runs.
    const username = `h1-${randomUUID()}`
    const outcomes: Record<string, number> = {}
    for (const host of hosts) {
      const connectionDetails = { ...defaultStandaloneConnectionDetails(), host, username, password: "wrong" }
      const connectionId = buildNormalizedConnectionId(host, connectionDetails.port, 0)
      for (let i = 0; i < AUTH_FAILURE_LIMIT; i++) {
        ws.send({ type: VALKEY.CONNECTION.connectPending, payload: { connectionId, connectionDetails } })
        const msg = await ws.waitFor(VALKEY.CONNECTION.connectRejected, 30000)
        const outcome = /WRONGPASS/.test(msg.payload?.errorMessage ?? "") ? "WRONGPASS"
          : /Too many failed authentication attempts/.test(msg.payload?.errorMessage ?? "") ? "locked"
            : String(msg.payload?.errorMessage)
        outcomes[outcome] = (outcomes[outcome] ?? 0) + 1
      }
    }
    const total = hosts.length * AUTH_FAILURE_LIMIT
    assert.deepEqual(outcomes, { WRONGPASS: AUTH_FAILURE_LIMIT, locked: total - AUTH_FAILURE_LIMIT }, `hosts: ${hosts.join(", ")}`)
    assert.equal(await failedAuthCount(observer, username), AUTH_FAILURE_LIMIT, "Valkey saw no more than the limit")
  })
})
