import { ClosingError, ConnectionError, TimeoutError } from "@valkey/valkey-glide"
import { NODE_PAGES, NONCE_PATTERN, PAGE_FEATURES, isValkeyUserName } from "valkey-common"
import { bindNonce, isNoPermission } from "./bind.js"
import { allowsDatabase, canReadAllKeys, readGetUser } from "./getuser.js"

/** The probe key. The key gate decides key access, so this key only fills the key argument. */
const PROBE_KEY = Buffer.from([0x01])

const SELECTORS_REASON = "ACL selectors are not supported for this check yet."
const ALL_KEYS_REASON = "The user needs read access to all keys (~* or %R~*) for this data."

/**
 * A DRYRUN denial for the probe key. The probe key only fills the key
 * argument, so a user must not see it: the reason is the key rule that the
 * user needs. Valkey names the key in quotes.
 */
const PROBE_KEY_DENIAL = `no permissions to access the '${PROBE_KEY.toString("latin1")}' key`
const userReason = (reason) => (reason.includes(PROBE_KEY_DENIAL) ? ALL_KEYS_REASON : reason)

/**
 * The commands that `ACL DRYRUN` checks for each feature.
 *
 * `keyGate` marks a feature of stored key names. Its key gate needs read
 * access to all keys and to the database of the connection, and the
 * collector must scan that database. `noDryrun` is the state when the
 * collector account may not run `ACL DRYRUN`: "check-unavailable", or
 * "probe" when the server can probe the user's own client.
 */
const feature = (name, commands, { keyGate = false, noDryrun = "probe" } = {}) => ({ name, commands, keyGate, noDryrun })

const FEATURES = new Map([
  feature("dashboard", [["INFO", "cpu"], ["INFO", "memory"], ["INFO", "keyspace"]]),
  feature("nodeDashboard", [["INFO"], ["MEMORY", "STATS"]]),
  feature("commandLogs", [
    ["COMMANDLOG", "GET", "50", "slow"], ["COMMANDLOG", "GET", "50", "large-request"], ["COMMANDLOG", "GET", "50", "large-reply"],
  ]),
  // The key gate checks the database, so there is no SELECT.
  feature("bigKeys", [
    ["SCAN", "0"], ["DBSIZE"], ["MEMORY", "USAGE", PROBE_KEY], ["TYPE", PROBE_KEY], ["TTL", PROBE_KEY], ["OBJECT", "FREQ", PROBE_KEY],
  ], { keyGate: true, noDryrun: "check-unavailable" }),
  feature("hotKeysSlots", [
    ["CLUSTER", "SLOT-STATS", "ORDERBY", "CPU-USEC", "LIMIT", "1"], ["SCAN", "0"],
    ["OBJECT", "FREQ", PROBE_KEY], ["MEMORY", "USAGE", PROBE_KEY], ["TTL", PROBE_KEY],
  ], { keyGate: true, noDryrun: "check-unavailable" }),
  feature("hotKeysMonitor", [["MONITOR"], ["MEMORY", "USAGE", PROBE_KEY], ["TTL", PROBE_KEY]], {
    noDryrun: "check-unavailable",
  }),
  feature("monitor", [["MONITOR"]], { noDryrun: "check-unavailable" }),
  feature("settings", [["INFO"]]),
].map((f) => [f.name, f]))

/**
 * The pages that the access check knows, and their features, in the order of
 * `PAGE_FEATURES` from `valkey-common`. A feature name with no commands here
 * stops the collector at start-up.
 *
 * `dashboard` is a page of the collector only: the server never sends it
 * (`isAccessPage`). The collector tests use it as a page with one feature.
 */
export const PAGES = Object.freeze(Object.fromEntries([
  ...Object.entries(PAGE_FEATURES),
  ["dashboard", ["dashboard"]],
].map(([page, names]) => [
  page,
  Object.freeze(Object.fromEntries(names.map((name) => {
    if (!FEATURES.has(name)) throw new Error(`The access check has no commands for the feature "${name}"`)
    return [name, FEATURES.get(name)]
  }))),
])))

const pageOf = (page) => {
  if (typeof page !== "string" || !Object.hasOwn(PAGES, page)) throw new TypeError("Unknown page")
  return PAGES[page]
}

/** The feature names of a page. */
export const featuresOf = (page) => Object.keys(pageOf(page))

const routeOptions = (isCluster, { host, port }) => (isCluster ? { route: { type: "routeByAddress", host, port } } : undefined)

/**
 * Run `ACL GETUSER` and the DRYRUN commands of the page on one node, in one
 * round trip.
 *
 * @returns {{ status: "ok", user: object | null, results: Map<string, (string | null)[]> }
 *   | { status: "unreachable" | "no-dryrun", error: string }}
 *   `results` gives, for each feature, the DRYRUN result of each command:
 *   `null` for `OK`, else the reason.
 */
const checkNode = async ({ client, isCluster, target, user, features, needsGetUser }) => {
  const commands = []
  if (needsGetUser) commands.push(["ACL", "GETUSER", user])
  for (const f of features) for (const args of f.commands) commands.push(["ACL", "DRYRUN", user, ...args])

  // One command for each check, all sent at once. Glide 2.5.2 runs routed
  // batches to different nodes one after another, but sends routed commands
  // at once, so this keeps the check to one round trip on each node.
  const options = routeOptions(isCluster, target)
  const settled = await Promise.allSettled(commands.map((args) => client.customCommand(args, options)))
  if (settled.every((r) => r.status === "rejected" && !isNoPermission(r.reason) && isTransportError(r.reason))) {
    const error = settled[0].reason
    return { status: "unreachable", error: error?.message ?? String(error) }
  }
  const replies = settled.map((r) => (r.status === "fulfilled" ? r.value : asError(r.reason)))
  const getUserReply = needsGetUser ? replies.shift() : undefined
  if (replies.some((reply) => reply instanceof Error && isNoPermission(reply))) {
    return { status: "no-dryrun", error: "The collector account may not run ACL DRYRUN" }
  }
  const results = new Map()
  let at = 0
  for (const f of features) {
    results.set(f.name, f.commands.map(() => {
      const reply = replies[at++]
      if (reply instanceof Error) return isTransportError(reply) ? NO_REPLY : reply.message
      return reply === "OK" ? null : userReason(String(reply))
    }))
  }
  // A user that does not exist gives a DRYRUN error, so `user` is only for the key gate.
  let parsedUser
  if (getUserReply instanceof Error) parsedUser = isTransportError(getUserReply) ? NO_REPLY : undefined
  else parsedUser = readGetUser(getUserReply)
  return { status: "ok", user: parsedUser, results }
}

/** A command of a node that got no reply: a timeout or a connection error. It is not a denial. */
const NO_REPLY = Symbol("no reply")

const asError = (reason) => (reason instanceof Error ? reason : new Error(String(reason)))

/** A timeout or a connection error: the node did not answer. A Valkey error reply is an answer. */
const isTransportError = (err) => err instanceof TimeoutError || err instanceof ConnectionError || err instanceof ClosingError

/** The state of one feature on one node, from its DRYRUN results and its key gate for database `db`. */
const nodeState = (f, node, db) => {
  if (node.status === "unreachable") return { state: "not-verified" }
  if (node.status === "no-dryrun") return { state: f.noDryrun === "probe" ? "not-verified" : "check-unavailable", probe: f.noDryrun === "probe" }
  const results = node.results.get(f.name)
  // A denial wins over a command with no reply.
  const reason = results.find((r) => typeof r === "string")
  if (reason) return { state: "denied", reason }
  if (results.includes(NO_REPLY)) return { state: "not-verified" }
  if (f.keyGate) {
    if (node.user === NO_REPLY) return { state: "not-verified" }
    if (!node.user) return { state: "denied", reason: "The user does not exist on this node." }
    if (node.user.selectors.length > 0) return { state: "denied", reason: SELECTORS_REASON }
    if (!canReadAllKeys(node.user)) return { state: "denied", reason: ALL_KEYS_REASON }
    if (!allowsDatabase(node.user, db)) return { state: "denied", reason: `The user needs access to database ${db}.` }
  }
  return { state: "allowed" }
}

const ORDER = ["denied", "check-unavailable", "not-verified", "allowed"]

/**
 * The verdict of one feature on every node: `allowed` only when every node
 * passes. `denied` on any node wins over the other states.
 */
const combine = (perNode) => {
  const state = ORDER.find((s) => perNode.some((n) => n.state === s)) ?? "not-verified"
  const result = { state, nodes: perNode }
  if (state === "denied") result.reasons = perNode.filter((n) => n.state === "denied").map(({ nodeId, reason }) => ({ nodeId, reason }))
  if (state === "not-verified") {
    result.nodeIds = perNode.filter((n) => n.state === "not-verified").map((n) => n.nodeId)
    if (perNode.some((n) => n.probe)) result.probe = true
  }
  return result
}

/**
 * The access check for one user connection and one page, on every target.
 *
 * Round 1 finds the nonce with `CLIENT LIST` (the binding). Round 2 runs
 * `ACL GETUSER` and the DRYRUN commands of the page on every node, all sent
 * at once. Both rounds run on all nodes at the same time.
 *
 * The verdict has no password hash and no nonce.
 *
 * @param {object} options
 * @param {string} options.nonce - the client name of the user's client
 * @param {string} options.expectedUser - the Valkey user of the owner, from the server
 * @param {string} options.page - a key of `PAGES`
 * @param {string} [options.nodeId] - for a node page, the collected node of
 *   the page. Both rounds then run on that node only, so another node that is
 *   slow or down does not delay the check.
 * @param {number} [options.db] - the database of the user connection, for the
 *   key gate. The default is 0.
 * @param {number[]} [options.databases] - the databases that the collector
 *   scans. A feature with a key gate is `not-collected` for any other
 *   database, and its commands are not checked.
 */
export const checkAccess = async ({
  client, isCluster, targets: allTargets, nonce, expectedUser, page, nodeId, db = 0, databases = [0],
}) => {
  if (!isValkeyUserName(expectedUser)) throw new TypeError("expectedUser is not a Valkey user name")
  if (nodeId !== undefined && (typeof nodeId !== "string" || !NODE_PAGES.has(page))) {
    throw new TypeError("nodeId is only for a node page, and must be a string")
  }
  if (!Number.isInteger(db) || db < 0) throw new TypeError("db must be a database number")
  const pageFeatures = Object.values(pageOf(page))
  const notCollected = pageFeatures.filter((f) => f.keyGate && !databases.includes(db))
  // The features to check: a feature that is not collected sends no command.
  const features = pageFeatures.filter((f) => !notCollected.includes(f))
  const NOT_COLLECTED = { state: "not-collected", reason: `The collector does not scan database ${db}.` }
  const allIn = (state, extra = {}) => Object.fromEntries([
    ...features.map((f) => [f.name, { state, ...extra }]),
    ...notCollected.map((f) => [f.name, NOT_COLLECTED]),
  ])

  let targets = allTargets
  if (nodeId !== undefined) {
    targets = allTargets.filter((t) => t.nodeId === nodeId)
    // A node that is not collected now, for example a new primary: no
    // command, and the server checks again when the topology changes.
    if (targets.length === 0) {
      if (!NONCE_PATTERN.test(nonce ?? "")) throw new TypeError("The nonce does not have the form of a Valkey Admin client name")
      return {
        binding: { bound: false, users: [] }, nodeIds: [nodeId], checkedAt: Date.now(), features: allIn("not-verified", { nodeIds: [nodeId] }),
      }
    }
  }

  const binding = await bindNonce({ client, isCluster, targets, nonce })
  const bound = binding.found && binding.users.length === 1 && binding.users[0] === expectedUser
  const checkedAt = Date.now()
  const nodeIds = targets.map((t) => t.nodeId)

  if (binding.unavailable) {
    return { binding: { bound: false, users: [] }, nodeIds, checkedAt, features: allIn("check-unavailable") }
  }
  // No reachable node has the nonce, and some node did not answer: the nonce
  // can be on that node, so the binding is not verified, not refused.
  const unreachable = binding.nodes.filter((n) => n.status === "unreachable").map((n) => n.nodeId)
  if (!binding.found && unreachable.length > 0) {
    return {
      binding: { bound: false, users: [] }, nodeIds, checkedAt, features: allIn("not-verified", { nodeIds: unreachable }),
    }
  }
  // A node page whose node has no connection with the nonce yet: the user's
  // client opens it to a new primary within the Glide topology check (about
  // 60 s). The binding is not verified there, not refused.
  if (nodeId !== undefined && !binding.found) {
    return { binding: { bound: false, users: [] }, nodeIds, checkedAt, features: allIn("not-verified", { nodeIds }) }
  }
  if (!bound) {
    return { binding: { bound: false, users: binding.users }, nodeIds, checkedAt, features: allIn("not-bound") }
  }

  const needsGetUser = features.some((f) => f.keyGate)
  const results = await Promise.all(targets.map((target) =>
    checkNode({ client, isCluster, target, user: expectedUser, features, needsGetUser })))

  return {
    binding: { bound: true, users: binding.users },
    nodeIds,
    checkedAt,
    features: Object.fromEntries(pageFeatures.map((f) => [
      f.name,
      notCollected.includes(f)
        ? NOT_COLLECTED
        : combine(targets.map(({ nodeId }, i) => ({ nodeId, ...nodeState(f, results[i], db) }))),
    ])),
  }
}
