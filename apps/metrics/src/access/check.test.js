import { describe, expect, it, vi } from "vitest"

vi.mock("@valkey/valkey-glide", () => {
  class RequestError extends Error {}
  class TimeoutError extends RequestError {}
  class ConnectionError extends RequestError {}
  class ClosingError extends Error {}
  return { RequestError, TimeoutError, ConnectionError, ClosingError }
})

import { TimeoutError } from "@valkey/valkey-glide"
import { PAGE_FEATURES } from "valkey-common"

import { PAGES, checkAccess, featuresOf } from "./check.js"
import { parseClientList } from "./bind.js"
import { readGetUser } from "./getuser.js"

const A = { nodeId: "10-0-0-1-7001", host: "10.0.0.1", port: 7001 }
const B = { nodeId: "10-0-0-2-7002", host: "10.0.0.2", port: 7002 }
const NONCE = "valkey_admin_0123456789abcdef01234567"
const HASH = "3fefba7a994c7ad58b039c08ead62750a38144233c1ff3d8b6a6fce310f7cfbe"

const kv = (record) => Object.entries(record).map(([key, value]) => ({ key, value }))
const getUserReply = ({ keys = "~*", databases = "alldbs", selectors = [], commands = "+@all" } = {}) => kv({
  flags: ["on"], passwords: [HASH], commands, keys, channels: "&*", databases, selectors,
})
const clientLine = (fields) => Object.entries({
  id: 7, addr: "127.0.0.1:5000", laddr: "127.0.0.1:7001", fd: 9, name: NONCE, age: 0, idle: 0, flags: "N", db: 0, cmd: "ping", user: "alice",
  ...fields,
}).map(([k, v]) => `${k}=${v}`).join(" ")

class NoPerm extends Error {}

/**
 * A fake cluster client. `nodes` maps a port to the behavior of that node:
 * `{ list, getUser, dryrun(user, args), down, dryrunNoPerm, version }`.
 */
const fakeClient = (nodes) => {
  const calls = []
  /** The ACL commands that were sent before the first reply of each port. */
  const firstRound = new Map()
  const answered = new Set()
  const answer = (port, args) => {
    const node = nodes[port]
    if (node.down) throw new TimeoutError("timed out")
    if (node.timeoutOn?.(args.map(String))) throw new TimeoutError("timed out")
    const [cmd, sub] = args.map(String)
    if (cmd === "CLIENT" && sub === "LIST") {
      if (node.clientListNoPerm) throw new NoPerm("User va_collector has no permissions to run the 'client|list' command")
      if (args[2] === "NAME" && node.noNameFilter) throw new Error("ERR syntax error")
      return node.list ?? ""
    }
    if (cmd === "ACL" && sub === "GETUSER") {
      if (node.dryrunNoPerm) throw new NoPerm("User va_collector has no permissions to run the 'acl|getuser' command")
      return node.getUser === undefined ? getUserReply() : node.getUser
    }
    if (cmd === "ACL" && sub === "DRYRUN") {
      if (node.dryrunNoPerm) throw new NoPerm("User va_collector has no permissions to run the 'acl|dryrun' command")
      return node.dryrun ? node.dryrun(String(args[2]), args.slice(3)) : "OK"
    }
    throw new Error(`unexpected ${args.join(" ")}`)
  }
  return {
    calls,
    firstRound,
    customCommand: vi.fn(async (args, options) => {
      const port = options.route.port
      calls.push({ kind: "command", port, args })
      if (String(args[0]) === "ACL" && !answered.has(port)) {
        if (!firstRound.has(port)) firstRound.set(port, [])
        firstRound.get(port).push(args)
      }
      // Every reply comes after the commands of this tick, as from a node.
      await new Promise((resolve) => setTimeout(resolve, 0))
      if (String(args[0]) === "ACL") answered.add(port)
      return answer(port, args)
    }),
  }
}

const twoNodes = (a = {}, b = {}) => ({
  7001: { list: clientLine({ laddr: "127.0.0.1:7001" }), ...a },
  7002: { list: clientLine({ laddr: "127.0.0.1:7002" }), ...b },
})

const run = (client, { page = "activity", expectedUser = "alice", nonce = NONCE, targets = [A, B], db, databases } = {}) =>
  checkAccess({ client, isCluster: true, targets, nonce, expectedUser, page, db, databases })

const deepKeys = (value, out = new Set()) => {
  if (Array.isArray(value)) value.forEach((v) => deepKeys(v, out))
  else if (value && typeof value === "object") Object.entries(value).forEach(([k, v]) => { out.add(k); deepKeys(v, out) })
  return out
}

describe("parseClientList", () => {
  it("reads name, user and the other fields into a Map", () => {
    const [entry] = parseClientList(clientLine({}) + "\n")
    expect(entry).toBeInstanceOf(Map)
    expect(entry.get("name")).toBe(NONCE)
    expect(entry.get("user")).toBe("alice")
  })

  it("keeps a field named __proto__ as data", () => {
    const [entry] = parseClientList("id=1 __proto__=x user=alice name=n\n")
    expect(entry.get("__proto__")).toBe("x")
    expect(Object.prototype.x).toBeUndefined()
  })
})

describe("readGetUser", () => {
  it("keeps only keys, databases and selectors, and drops the password hashes", () => {
    const fields = readGetUser(getUserReply({ keys: "~app:* %R~*" }))
    expect(fields).toEqual({ keys: ["~app:*", "%R~*"], databases: "alldbs", selectors: [] })
    expect(JSON.stringify(fields)).not.toContain(HASH)
  })

  it("is null for a user that does not exist", () => {
    expect(readGetUser(null)).toBeNull()
  })
})

describe("checkAccess: binding", () => {
  it("passes when the nonce is on a node with the expected user", async () => {
    const verdict = await run(fakeClient(twoNodes({}, { list: "" })), { page: "dashboard" })
    expect(verdict.binding).toEqual({ bound: true, users: ["alice"] })
    expect(verdict.features.dashboard.state).toBe("allowed")
  })

  it("is not-bound when no node has the nonce", async () => {
    const verdict = await run(fakeClient(twoNodes({ list: "" }, { list: "" })))
    expect(verdict.binding).toEqual({ bound: false, users: [] })
    for (const feature of Object.values(verdict.features)) expect(feature.state).toBe("not-bound")
  })

  it("is not-bound when the nonce shows another user", async () => {
    const verdict = await run(fakeClient(twoNodes({ list: clientLine({ user: "mallory" }) })), { page: "dashboard" })
    expect(verdict.binding).toEqual({ bound: false, users: ["alice", "mallory"] })
    expect(verdict.features.dashboard.state).toBe("not-bound")
  })

  it("is not-bound for two users on one nonce on one node", async () => {
    const list = [clientLine({ user: "alice" }), clientLine({ id: 8, user: "bob" })].join("\n")
    const verdict = await run(fakeClient(twoNodes({ list })))
    expect(verdict.binding.bound).toBe(false)
  })

  it("gives not-verified, not not-bound, when no node answers CLIENT LIST", async () => {
    const timeoutOn = (args) => args[0] === "CLIENT"
    const verdict = await run(fakeClient(twoNodes({ timeoutOn }, { timeoutOn })), { page: "dashboard" })
    expect(verdict.binding.bound).toBe(false)
    expect(verdict.features.dashboard).toMatchObject({ state: "not-verified", nodeIds: [A.nodeId, B.nodeId] })
  })

  it("gives not-verified when no reachable node has the nonce and a node did not answer", async () => {
    const timeoutOn = (args) => args[0] === "CLIENT"
    const verdict = await run(fakeClient(twoNodes({ list: "" }, { timeoutOn })), { page: "dashboard" })
    expect(verdict.features.dashboard).toMatchObject({ state: "not-verified", nodeIds: [B.nodeId] })
  })

  it("stays bound when the nonce is found and another node did not answer CLIENT LIST", async () => {
    const timeoutOn = (args) => args[0] === "CLIENT"
    const verdict = await run(fakeClient(twoNodes({}, { timeoutOn })), { page: "dashboard" })
    expect(verdict.binding.bound).toBe(true)
  })

  it("does not match a client name that only starts with the nonce", async () => {
    const verdict = await run(fakeClient(twoNodes({ list: clientLine({ name: `${NONCE}x` }) }, { list: "" })))
    expect(verdict.binding.bound).toBe(false)
  })

  it("uses CLIENT LIST TYPE normal before Valkey 9.0, and finds the nonce in it", async () => {
    const list = [clientLine({ name: "other", user: "bob" }), clientLine({})].join("\n")
    const client = fakeClient(twoNodes({ list, noNameFilter: true }, { list: "", noNameFilter: true }))
    const verdict = await run(client, { page: "dashboard" })
    expect(verdict.binding).toEqual({ bound: true, users: ["alice"] })
    expect(client.calls.filter((c) => c.kind === "command").map((c) => c.args.join(" "))).toEqual(expect.arrayContaining([
      "CLIENT LIST TYPE normal",
    ]))
  })

  it("rejects a nonce that does not have the server's form, with no command", async () => {
    const client = fakeClient(twoNodes())
    await expect(run(client, { nonce: "valkey_admin_x" })).rejects.toThrow(/nonce/)
    await expect(run(client, { nonce: "a b" })).rejects.toThrow(/nonce/)
    expect(client.customCommand).not.toHaveBeenCalled()
  })

  it.each([["__proto__"], ["constructor"]])("works for the user name %s", async (user) => {
    const verdict = await run(fakeClient(twoNodes({ list: clientLine({ user }) }, { list: "" })), { expectedUser: user, page: "dashboard" })
    expect(verdict.binding).toEqual({ bound: true, users: [user] })
    expect(verdict.features.dashboard.state).toBe("allowed")
  })

  it("rejects an empty user name", async () => {
    await expect(run(fakeClient(twoNodes()), { expectedUser: "" })).rejects.toThrow(/user/)
  })
})

describe("checkAccess: commands", () => {
  it("allows every feature of the page when DRYRUN is OK on every node", async () => {
    const verdict = await run(fakeClient(twoNodes()))
    expect(Object.keys(verdict.features).sort()).toEqual(featuresOf("activity").sort())
    for (const [name, feature] of Object.entries(verdict.features)) expect(feature.state, name).toBe("allowed")
    expect(verdict.nodeIds).toEqual([A.nodeId, B.nodeId])
  })

  it("denies a feature with the DRYRUN reason and the node", async () => {
    const denial = "User alice has no permissions to run the 'commandlog|get' command"
    const dryrun = (user, args) => (String(args[0]) === "COMMANDLOG" ? denial : "OK")
    const verdict = await run(fakeClient(twoNodes({}, { dryrun })))
    expect(verdict.features.commandLogs).toMatchObject({
      state: "denied",
      reasons: [{ nodeId: B.nodeId, reason: "User alice has no permissions to run the 'commandlog|get' command" }],
    })
    expect(verdict.features.hotKeysMonitor.state).toBe("allowed")
  })

  it("denies when the user does not exist on a node", async () => {
    const client = fakeClient(twoNodes({}, { getUser: null, dryrun: () => { throw new Error("ERR User 'alice' not found") } }))
    const verdict = await run(client)
    expect(verdict.features.commandLogs.state).toBe("denied")
    expect(verdict.features.commandLogs.reasons[0].nodeId).toBe(B.nodeId)
  })

  it("gives not-verified for a node that does not reply, and names it", async () => {
    const verdict = await run(fakeClient(twoNodes({}, { down: true })))
    expect(verdict.features.commandLogs).toMatchObject({ state: "not-verified", nodeIds: [B.nodeId] })
  })

  it("gives not-verified, not denied, when one DRYRUN of a node times out and the others reply", async () => {
    const timeoutOn = (args) => args[0] === "ACL" && args[1] === "DRYRUN" && args[3] === "INFO" && args[4] === "cpu"
    const verdict = await run(fakeClient(twoNodes({}, { timeoutOn })), { page: "dashboard" })
    expect(verdict.features.dashboard).toMatchObject({ state: "not-verified", nodeIds: [B.nodeId] })
    expect(verdict.features.dashboard.reasons).toBeUndefined()
  })

  it("gives not-verified for the key-gate features when ACL GETUSER times out, and keeps the others", async () => {
    const timeoutOn = (args) => args[0] === "ACL" && args[1] === "GETUSER"
    const verdict = await run(fakeClient(twoNodes({}, { timeoutOn })))
    expect(verdict.features.bigKeys).toMatchObject({ state: "not-verified", nodeIds: [B.nodeId] })
    expect(verdict.features.hotKeysSlots).toMatchObject({ state: "not-verified", nodeIds: [B.nodeId] })
    expect(verdict.features.commandLogs.state).toBe("allowed")
  })

  it("keeps a DRYRUN denial when another command of the node times out", async () => {
    const timeoutOn = (args) => args[0] === "ACL" && args[1] === "DRYRUN" && args[3] === "COMMANDLOG" && args[6] === "slow"
    const dryrun = (user, args) => (String(args[0]) === "COMMANDLOG" && String(args[3]) === "large-reply"
      ? "User alice has no permissions to run the 'commandlog|get' command" : "OK")
    const verdict = await run(fakeClient(twoNodes({}, { timeoutOn, dryrun })))
    expect(verdict.features.commandLogs.state).toBe("denied")
  })

  it("lets denied win over not-verified", async () => {
    const dryrun = () => "User alice has no permissions to run the 'commandlog|get' command"
    const verdict = await run(fakeClient(twoNodes({ dryrun }, { down: true })))
    expect(verdict.features.commandLogs.state).toBe("denied")
  })

  it("keeps the state of each node in the verdict", async () => {
    const dryrun = () => "User alice has no permissions to run the 'info' command"
    const verdict = await run(fakeClient(twoNodes({}, { dryrun })), { page: "dashboard" })
    expect(verdict.features.dashboard.nodes).toEqual([
      { nodeId: A.nodeId, state: "allowed" },
      { nodeId: B.nodeId, state: "denied", reason: "User alice has no permissions to run the 'info' command" },
    ])
  })

  it("sends every DRYRUN command and ACL GETUSER of a node before any reply, so the check is one round", async () => {
    const client = fakeClient(twoNodes())
    await run(client)
    const acl = (port) => client.calls.filter((c) => c.port === port && String(c.args[0]) === "ACL").map((c) => c.args)
    for (const port of [7001, 7002]) {
      expect(acl(port).filter((args) => String(args[1]) === "GETUSER")).toHaveLength(1)
      expect(client.firstRound.get(port)).toEqual(acl(port))
      expect(acl(port).length).toBe(1 + featuresOf("activity").reduce((n, name) => n + PAGES.activity[name].commands.length, 0))
    }
  })

  it("is denied, not not-verified, when Valkey answers with an error", async () => {
    const client = fakeClient(twoNodes({}, { getUser: null, dryrun: () => { throw new Error("ERR User 'alice' not found") } }))
    const verdict = await run(client, { page: "dashboard" })
    expect(verdict.features.dashboard.state).toBe("denied")
  })

  it("checks TTL in every feature with a key gate", () => {
    for (const page of Object.keys(PAGES)) {
      for (const feature of Object.values(PAGES[page])) {
        if (feature.keyGate) expect(feature.commands.some((args) => args[0] === "TTL"), feature.name).toBe(true)
      }
    }
  })

  it("has no SELECT in big keys: the key gate checks the database", () => {
    expect(PAGES.activity.bigKeys.commands.some((args) => args[0] === "SELECT")).toBe(false)
  })

  it("has the pages and features of PAGE_FEATURES in valkey-common, in the same order, and the collector-only dashboard", () => {
    for (const [page, names] of Object.entries(PAGE_FEATURES)) expect(featuresOf(page)).toEqual([...names])
    expect(Object.keys(PAGES).sort()).toEqual([...Object.keys(PAGE_FEATURES), "dashboard"].sort())
  })
})

describe("checkAccess: key gate", () => {
  const verdictFor = (getUser, dryrun) => run(fakeClient(twoNodes({ getUser, dryrun }, { getUser, dryrun })))

  it.each([["~*"], ["%R~*"], ["~app:* ~*"], ["%RW~*"]])("allows big keys and hot keys from slots for keys %s", async (keys) => {
    const verdict = await verdictFor(getUserReply({ keys }))
    expect(verdict.features.bigKeys.state).toBe("allowed")
    expect(verdict.features.hotKeysSlots.state).toBe("allowed")
  })

  it.each([["~app:*"], ["%W~*"], [""], ["resetkeys"]])("denies big keys for keys %j with the key gate reason", async (keys) => {
    const verdict = await verdictFor(getUserReply({ keys }))
    expect(verdict.features.bigKeys.state).toBe("denied")
    expect(verdict.features.bigKeys.reasons[0].reason).toMatch(/read access to all keys/)
    expect(verdict.features.commandLogs.state).toBe("allowed")
  })

  it("denies a user with selectors", async () => {
    const verdict = await verdictFor(getUserReply({ selectors: [kv({ commands: "+@all", keys: "~other:*" })] }))
    expect(verdict.features.bigKeys).toMatchObject({ state: "denied" })
    expect(verdict.features.bigKeys.reasons[0].reason).toBe("ACL selectors are not supported for this check yet.")
  })

  it("allows big keys and hot keys from slots for a database rule that has the connection's database", async () => {
    for (const feature of ["bigKeys", "hotKeysSlots"]) {
      expect((await verdictFor(getUserReply({ databases: "db=0,2" }))).features[feature].state, feature).toBe("allowed")
      const denied = await verdictFor(getUserReply({ databases: "db=2" }))
      expect(denied.features[feature].state, feature).toBe("denied")
      expect(denied.features[feature].reasons[0].reason).toBe("The user needs access to database 0.")
    }
  })

  it("checks the key gate for the database of the connection", async () => {
    const getUser = getUserReply({ databases: "db=0,2" })
    const run2 = (db) => run(fakeClient(twoNodes({ getUser }, { getUser })), { db, databases: [0, 1, 2] })
    expect((await run2(2)).features.bigKeys.state).toBe("allowed")
    const denied = await run2(1)
    expect(denied.features.bigKeys.state).toBe("denied")
    expect(denied.features.hotKeysSlots.reasons[0].reason).toBe("The user needs access to database 1.")
  })

  it("is not-collected for a database that the collector does not scan, and sends no command for it", async () => {
    const client = fakeClient(twoNodes({ getUser: getUserReply() }, { getUser: getUserReply() }))
    const verdict = await run(client, { db: 3, databases: [0, 1] })
    for (const feature of ["bigKeys", "hotKeysSlots"]) {
      expect(verdict.features[feature]).toEqual({ state: "not-collected", reason: "The collector does not scan database 3." })
    }
    expect(verdict.features.commandLogs.state).toBe("allowed")
    const dryruns = client.calls.filter((c) => String(c.args[0]) === "ACL" && String(c.args[1]) === "DRYRUN").map((c) => c.args)
    expect(dryruns.some((args) => String(args[3]) === "DBSIZE")).toBe(false)
    // No feature with a key gate is checked, so there is no ACL GETUSER.
    expect(client.calls.some((c) => String(c.args[1]) === "GETUSER")).toBe(false)
  })

  it("keeps not-collected when the binding fails", async () => {
    const verdict = await run(fakeClient(twoNodes({ list: "" }, { list: "" })), { db: 3 })
    expect(verdict.features.bigKeys.state).toBe("not-collected")
    expect(verdict.features.commandLogs.state).toBe("not-bound")
  })

  it("refuses a db that is not a database number", async () => {
    for (const db of [-1, 1.5, "1"]) await expect(run(fakeClient(twoNodes({}, {})), { db })).rejects.toBeInstanceOf(TypeError)
  })

  it("lets a DRYRUN denial win over a passed key gate, with the key rule as the reason", async () => {
    const dryrun = (user, args) => (String(args[0]) === "TTL" ? "User alice has no permissions to access the '\u0001' key" : "OK")
    const verdict = await verdictFor(getUserReply({ keys: "~*" }), dryrun)
    expect(verdict.features.bigKeys.state).toBe("denied")
    // The probe key is internal, so the reason names the key rule that the user needs.
    expect(verdict.features.bigKeys.reasons[0].reason).toBe("The user needs read access to all keys (~* or %R~*) for this data.")
    expect(JSON.stringify(verdict)).not.toContain("\u0001")
  })

  it("keeps a DRYRUN denial for a command as it is", async () => {
    const reason = "User alice has no permissions to run the 'ttl' command"
    const verdict = await verdictFor(getUserReply({ keys: "~*" }), (user, args) => (String(args[0]) === "TTL" ? reason : "OK"))
    expect(verdict.features.bigKeys.reasons[0].reason).toBe(reason)
  })

  it("has no password hash and no passwords field anywhere in the verdict", async () => {
    const verdict = await verdictFor(getUserReply({ keys: "~app:*" }))
    expect(deepKeys(verdict).has("passwords")).toBe(false)
    expect(JSON.stringify(verdict)).not.toContain(HASH)
  })
})

describe("checkAccess: an account with no ACL DRYRUN", () => {
  it("gives check-unavailable for big keys, hot keys from slots and MONITOR, and probe for the rest", async () => {
    const verdict = await run(fakeClient(twoNodes({ dryrunNoPerm: true }, { dryrunNoPerm: true })))
    expect(verdict.features.bigKeys.state).toBe("check-unavailable")
    expect(verdict.features.hotKeysSlots.state).toBe("check-unavailable")
    expect(verdict.features.hotKeysMonitor.state).toBe("check-unavailable")
    expect(verdict.features.monitor.state).toBe("check-unavailable")
    expect(verdict.features.commandLogs).toMatchObject({ state: "not-verified", probe: true })
  })

  it("gives check-unavailable when the account has no CLIENT LIST", async () => {
    const verdict = await run(fakeClient(twoNodes({ clientListNoPerm: true }, { clientListNoPerm: true })))
    expect(verdict.binding.bound).toBe(false)
    for (const feature of Object.values(verdict.features)) expect(feature.state).toBe("check-unavailable")
  })
})

describe("checkAccess: pages", () => {
  it("rejects a page that does not exist", async () => {
    for (const page of ["nope", "__proto__", "constructor", "toString"]) {
      await expect(run(fakeClient(twoNodes()), { page })).rejects.toThrow(/page/)
    }
  })

  it("checks the node dashboard and its history for that page", async () => {
    const client = fakeClient(twoNodes())
    const verdict = await run(client, { page: "nodeDashboard", targets: [A] })
    expect(Object.keys(verdict.features)).toEqual(["nodeDashboard", "dashboard"])
    const dryruns = client.calls.filter((c) => String(c.args[1]) === "DRYRUN")
    expect(dryruns.map((c) => c.args.slice(3).map(String).join(" "))).toEqual([
      "INFO", "MEMORY STATS", "INFO cpu", "INFO memory", "INFO keyspace",
    ])
    expect(client.calls.some((c) => String(c.args[1]) === "GETUSER")).toBe(false)
  })
})

describe("checkAccess: one node of a node page", () => {
  const runNode = (client, nodeId, options = {}) =>
    checkAccess({ client, isCluster: true, targets: [A, B], nonce: NONCE, expectedUser: "alice", page: "nodeDashboard", nodeId, ...options })

  it("runs both rounds on the page node only", async () => {
    const client = fakeClient(twoNodes())
    const verdict = await runNode(client, B.nodeId)
    expect(client.calls.every((c) => c.port === B.port)).toBe(true)
    expect(verdict.features.nodeDashboard.state).toBe("allowed")
    expect(verdict.nodeIds).toEqual([B.nodeId])
  })

  it("is not held back by another node that does not answer", async () => {
    const verdict = await runNode(fakeClient(twoNodes({ down: true })), B.nodeId)
    expect(verdict.features.nodeDashboard.state).toBe("allowed")
    expect(verdict.features.dashboard.state).toBe("allowed")
  })

  it("gives not-verified, not not-bound, when the page node has no connection with the nonce", async () => {
    const verdict = await runNode(fakeClient(twoNodes({}, { list: "" })), B.nodeId)
    expect(verdict.features.nodeDashboard).toMatchObject({ state: "not-verified", nodeIds: [B.nodeId] })
    expect(verdict.features.dashboard).toMatchObject({ state: "not-verified", nodeIds: [B.nodeId] })
  })

  it("still refuses the binding when the nonce on the page node is another user", async () => {
    const verdict = await runNode(fakeClient(twoNodes({}, { list: clientLine({ user: "mallory" }) })), B.nodeId)
    expect(verdict.features.nodeDashboard.state).toBe("not-bound")
  })

  it("denies on the page node with the reason", async () => {
    const dryrun = (_user, args) => (args.map(String).join(" ") === "MEMORY STATS" ? "no permissions to run the 'memory|stats' command" : "OK")
    const verdict = await runNode(fakeClient(twoNodes({}, { dryrun })), B.nodeId)
    expect(verdict.features.nodeDashboard).toMatchObject({ state: "denied", reasons: [{ nodeId: B.nodeId }] })
    expect(verdict.features.dashboard.state).toBe("allowed")
  })

  it("gives not-verified with no command for a nodeId that is not collected", async () => {
    const client = fakeClient(twoNodes())
    const verdict = await runNode(client, "10-0-0-9-7009")
    expect(client.calls).toHaveLength(0)
    expect(verdict.features.nodeDashboard).toMatchObject({ state: "not-verified", nodeIds: ["10-0-0-9-7009"] })
  })

  it("rejects a nodeId on a page that covers the whole cluster, and a nodeId that is not a string", async () => {
    await expect(runNode(fakeClient(twoNodes()), A.nodeId, { page: "activity" })).rejects.toThrow(TypeError)
    await expect(runNode(fakeClient(twoNodes()), 7001)).rejects.toThrow(TypeError)
    await expect(runNode(fakeClient(twoNodes()), "__proto__")).resolves.toMatchObject({
      features: { nodeDashboard: { state: "not-verified" } },
    })
  })
})
