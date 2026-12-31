import { Batch, ClusterBatch } from "@valkey/valkey-glide"
import { VALKEY_CLIENT } from "../../../../common/src/constants.js"

const { PIPELINE_CHUNK_SIZE } = VALKEY_CLIENT

/**
 * Add the memory usage and the TTL to each `[key, count, ...]` pair.
 *
 * With `route`, the client is a cluster client and each batch is a
 * `ClusterBatch` sent to that node.
 */
export const enrichHotKeys = (client, { route } = {}) => async (hotKeyPairs) => {
  if (hotKeyPairs.length === 0) return []

  const results = []
  for (let i = 0; i < hotKeyPairs.length; i += PIPELINE_CHUNK_SIZE) {
    const chunk = hotKeyPairs.slice(i, i + PIPELINE_CHUNK_SIZE)
    const batch = route ? new ClusterBatch(false) : new Batch(false)
    for (const [keyName] of chunk) {
      batch.customCommand(["TTL", keyName])
      batch.customCommand(["MEMORY", "USAGE", keyName])
    }
    try {
      const chunkResults = await client.exec(batch, undefined, route ? { route } : undefined)
      results.push(...chunkResults)
    } catch {
      results.push(...chunk.flatMap(() => [-1, null]))
    }
  }

  return hotKeyPairs.map(([keyName, count, ...rest], i) => {
    const [ttl, memoryUsage] = results.slice(i * 2, i * 2 + 2)
    return [keyName, count, memoryUsage ?? null, ttl ?? -1, ...rest]
  })
}
