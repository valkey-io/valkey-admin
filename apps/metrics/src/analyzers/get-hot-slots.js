import { FeatureUnavailable } from "../utils/errors.js"

// Must have cluster-slot-stats-enabled set to yes. With `route`, the stats come from that node.
// A node with slot stats off rejects the CPU-USEC order, and the error says so.
export const getHotSlots = async (client, limit = 50, route) => {
  let rawSlots
  try {
    rawSlots = await client.customCommand([
      "CLUSTER", "SLOT-STATS", "ORDERBY", "CPU-USEC", "LIMIT", limit.toString(),
    ], route ? { route } : undefined)
  } catch (error) {
    if (/unrecognized sort metric/i.test(error?.message ?? "")) throw new FeatureUnavailable("cluster-slot-stats-enabled is not yes on this node")
    throw error
  }

  return rawSlots
    .map(([slotId, slotStats]) => {
      // Find the cpu-usec object
      const cpuStat = slotStats.find((stat) => stat.key === "cpu-usec")
      if (!cpuStat || cpuStat.value <= 0) return null

      return { slotId, cpuUsec: cpuStat.value }
    })
    .filter(Boolean)
}

