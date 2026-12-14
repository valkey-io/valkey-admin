// Must have cluster-slot-stats-enabled set to yes. With `route`, the stats come from that node.
export const getHotSlots = async (client, limit = 50, route) => {
  try {
    const rawSlots = await client.customCommand([
      "CLUSTER", "SLOT-STATS", "ORDERBY", "CPU-USEC", "LIMIT", limit.toString(),
    ], route ? { route } : undefined)

    return rawSlots
      .map(([slotId, slotStats]) => {
        // Find the cpu-usec object
        const cpuStat = slotStats.find((stat) => stat.key === "cpu-usec")
        if (!cpuStat || cpuStat.value <= 0) return null

        return { slotId, cpuUsec: cpuStat.value }
      })
      .filter(Boolean)
  } catch (error) {
    console.error("ERROR:", error.message)
    return []
  }
}

