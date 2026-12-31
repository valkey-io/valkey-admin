import { Decoder } from "@valkey/valkey-glide"
import { normalizeNodeScopedResponse, parseInfo } from "../utils/helpers.js"

// gets the dashboard payload ({ info, memory }) for the node (dashboard data are per node).
// With `route`, the client is a cluster client and both commands go to that node.
export const getDashboardInfo = async (client, route) => {
  const rawInfo = normalizeNodeScopedResponse(route ? await client.info({ route }) : await client.info())
  const info = parseInfo(rawInfo)

  const rawMemoryStats = await client
    .customCommand(["MEMORY", "STATS"], { decoder: Decoder.String, ...(route && { route }) })
    .catch(() => [])

  const memory = rawMemoryStats.reduce((acc, { key, value }) => {
    acc[key] = value
    return acc
  }, {})

  return { info, memory }
}
