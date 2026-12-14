import { GlideClusterClient } from "@valkey/valkey-glide"

/**
 * Send one INFO with `sections` to each target.
 *
 * Returns a `Map` from "host:port" to the reply text, or to the `Error` of a
 * node that timed out or failed. One slow node does not hold back the others:
 * the request timeout bounds each result.
 *
 * GLIDE-2.7: After @valkey/valkey-glide 2.7.0 GA, change this module only:
 *   1. Replace the fan-out below with
 *        client.infoWithPartialResults({ route: "allPrimaries", sections })
 *      and convert the returned record to the same Map. Its error entries are already
 *      TimeoutError, ConnectionError or RequestError (valkey-glide#7566).
 *   2. Remove the Promise.allSettled code. Keep `targets` for the topology view only.
 *   3. Change the dependency in apps/metrics/package.json to ^2.7.0.
 *   4. Run poll-info.contract.test.js against the new implementation.
 *   5. Change the server cluster dashboard to use infoWithPartialResults too.
 *
 * @param {import("@valkey/valkey-glide").GlideClient | GlideClusterClient} client
 * @param {{ host: string, port: number }[]} targets
 * @param {string[]} sections
 * @returns {Promise<Map<string, string | Error>>}
 */
export const pollInfo = async (client, targets, sections) => {
  // A standalone client has one target and takes no route. The Glide 2.7 change keeps this branch.
  if (!(client instanceof GlideClusterClient)) {
    const [{ host, port }] = targets
    return new Map([[`${host}:${port}`, await client.info(sections).catch((error) => error)]])
  }
  const settled = await Promise.allSettled(targets.map(({ host, port }) =>
    client.info({ sections, route: { type: "routeByAddress", host, port } })))
  return new Map(targets.map(({ host, port }, i) =>
    [`${host}:${port}`, settled[i].status === "fulfilled" ? settled[i].value : settled[i].reason]))
}
