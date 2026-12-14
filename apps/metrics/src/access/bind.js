import { isValkeyUserName } from "valkey-common"

/** The client name that the server gives a user client: `valkey_admin_` and 24 hex characters. */
export const NONCE_PATTERN = /^valkey_admin_[0-9a-f]{24}$/

/** The collector account has no permission for a command. */
export const isNoPermission = (err) => /no permissions to run/i.test(err?.message ?? "")

// Valkey before 9.0 has no NAME filter for CLIENT LIST, and answers with a syntax error.
const isNoNameFilter = (err) => /syntax error|wrong number of arguments|unknown subcommand/i.test(err?.message ?? "")

/**
 * Parse a `CLIENT LIST` reply. Each connection is a `Map` of its fields, so
 * no field name from Valkey becomes an object key.
 */
export const parseClientList = (raw) => String(raw ?? "")
  .split(/\r?\n/)
  .filter((line) => line.trim() !== "")
  .map((line) => new Map(line.trim().split(" ").map((pair) => {
    const at = pair.indexOf("=")
    return at === -1 ? [pair, ""] : [pair.slice(0, at), pair.slice(at + 1)]
  })))

/** The nodes that do not support `CLIENT LIST NAME`, for each client, so the next check skips it. */
const noNameFilter = new WeakMap()

/**
 * Find the connections with the nonce on one node.
 *
 * @returns {Promise<{ nodeId: string, status: "ok", users: string[] }
 *   | { nodeId: string, status: "unreachable" | "no-permission", error: string }>}
 */
const findOnNode = async ({ client, isCluster, target, nonce }) => {
  const options = isCluster ? { route: { type: "routeByAddress", host: target.host, port: target.port } } : undefined
  const skipName = noNameFilter.get(client)?.has(target.nodeId)
  const list = async (args) => parseClientList(await client.customCommand(args, options))
  try {
    let entries
    if (!skipName) {
      try {
        entries = await list(["CLIENT", "LIST", "NAME", nonce])
      } catch (err) {
        if (!isNoNameFilter(err)) throw err
        if (!noNameFilter.has(client)) noNameFilter.set(client, new Set())
        noNameFilter.get(client).add(target.nodeId)
      }
    }
    entries ??= await list(["CLIENT", "LIST", "TYPE", "normal"])
    const users = entries.filter((entry) => entry.get("name") === nonce).map((entry) => entry.get("user") ?? "")
    return { nodeId: target.nodeId, status: "ok", users }
  } catch (err) {
    return { nodeId: target.nodeId, status: isNoPermission(err) ? "no-permission" : "unreachable", error: err?.message ?? String(err) }
  }
}

/**
 * Find a nonce on every target, in parallel: one `CLIENT LIST` round.
 *
 * @returns {Promise<{ found: boolean, users: string[], nodeIds: string[],
 *   unavailable: boolean, nodes: object[] }>} `users` are the Valkey user names
 *   of the connections with the nonce. `nodeIds` are the nodes with the nonce.
 *   `unavailable` is true when the collector account may not run `CLIENT LIST`
 *   on any node.
 */
export const bindNonce = async ({ client, isCluster, targets, nonce }) => {
  if (!NONCE_PATTERN.test(nonce ?? "")) throw new TypeError("The nonce does not have the form of a Valkey Admin client name")
  const nodes = await Promise.all(targets.map((target) => findOnNode({ client, isCluster, target, nonce })))
  const found = nodes.filter((n) => n.status === "ok" && n.users.length > 0)
  const users = [...new Set(found.flatMap((n) => n.users))].map((user) => (isValkeyUserName(user) ? user : "")).sort()
  return {
    found: found.length > 0,
    users,
    nodeIds: found.map((n) => n.nodeId),
    unavailable: nodes.length > 0 && nodes.every((n) => n.status === "no-permission"),
    nodes,
  }
}
