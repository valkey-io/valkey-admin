import { Heap } from "heap-js"
import { Batch, ClusterBatch, Decoder } from "@valkey/valkey-glide"
import { toDisplayKey, toDisplayText } from "../utils/valkey-bytes.js"
import { VALKEY_CLIENT } from "../../../../common/src/constants.js"

/**
 * Scan one node for its largest keys.
 *
 * With `route`, the client is a cluster client: every command and batch goes
 * to that node, and the batches are `ClusterBatch`. With no route, the client
 * is a standalone client.
 */
export const scanBigKeys = async (client, { scanLimit = 10000, topN = 50, batchSize = VALKEY_CLIENT.PIPELINE_CHUNK_SIZE, route } = {}) => {
  const heap = new Heap((a, b) => a.sizeBytes - b.sizeBytes)
  const routed = route ? { route } : {}
  const newBatch = () => (route ? new ClusterBatch(false) : new Batch(false))

  const totalKeys = Number(await client.customCommand(["DBSIZE"], routed))

  let cursor = "0"
  let scanned = 0

  do {
    // Bytes, so a key that is not valid UTF-8 does not fail the scan. Each key
    // goes back to Valkey as the same bytes.
    const [nextCursor, keys] = await client.customCommand(
      ["SCAN", cursor, "COUNT", batchSize.toString()],
      { decoder: Decoder.Bytes, ...routed },
    )
    cursor = nextCursor.toString()

    if (keys.length === 0) continue

    // Pipeline all per-key commands in a single round trip
    const batch = newBatch()
    for (const key of keys) {
      batch.customCommand(["MEMORY", "USAGE", key, "SAMPLES", "5"])
      batch.customCommand(["TYPE", key])
      batch.customCommand(["TTL", key])
    }
    const results = await client.exec(batch, undefined, { decoder: Decoder.Bytes, ...routed })

    for (let i = 0; i < keys.length; i++) {
      const [sizeBytes, type, ttl] = results.slice(i * 3, i * 3 + 3)
      const entry = { key: keys[i], sizeBytes: Number(sizeBytes), type: toDisplayText(type), ttl: Number(ttl) }

      if (heap.size() < topN) {
        heap.push(entry)
      } else if (entry.sizeBytes > heap.peek().sizeBytes) {
        heap.pop()
        heap.push(entry)
      }

      scanned++
    }
    // scanLimit controls how many keys are scanned, not how many are returned
  } while (cursor !== "0" && scanned < scanLimit)

  // topN keys returned in descending order of sizeBytes
  const topKeys = heap.toArray().sort((a, b) => b.sizeBytes - a.sizeBytes)

  // Pipeline OBJECT FREQ for all top keys
  const freqBatch = newBatch()
  for (const entry of topKeys) {
    freqBatch.customCommand(["OBJECT", "FREQ", entry.key])
  }

  let freqResults
  try {
    freqResults = await client.exec(freqBatch, undefined, routed)
  } catch {
    freqResults = null
  }

  const keys = topKeys.map((entry, i) => {
    const freq = Number(freqResults?.[i])
    return { ...entry, key: toDisplayKey(entry.key), freq: Number.isNaN(freq) ? null : freq }
  })

  return { keys, scanned, totalKeys, scannedAt: Date.now() }
}
