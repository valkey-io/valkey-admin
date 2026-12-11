import { WebSocket } from "ws"
import { GlideClient, GlideClusterClient, Batch, ClusterBatch, type GlideReturnType } from "@valkey/valkey-glide"
import {
  VALKEY,
  type KeyMetadata,
  type KeyMetadataFailedPayload,
  type KeyMetadataFulfilledPayload,
  type KeyMetadataRequestPayload
} from "valkey-common"

const ELEMENT_COUNT_COMMANDS = new Map([
  ["hash", "HLEN"],
  ["list", "LLEN"],
  ["set", "SCARD"],
  ["zset", "ZCARD"],
  ["stream", "XLEN"],
])

const runBatch = async (
  client: GlideClient | GlideClusterClient,
  commands: string[][],
): Promise<GlideReturnType[]> => {
  if (commands.length === 0) return []
  if (client instanceof GlideClusterClient) {
    const batch = new ClusterBatch(false)
    for (const command of commands) batch.customCommand(command)
    return await client.exec(batch, true) as GlideReturnType[]
  }
  const batch = new Batch(false)
  for (const command of commands) batch.customCommand(command)
  return await client.exec(batch, true) as GlideReturnType[]
}

const toNumberOrNull = (value: GlideReturnType) => (value === null || value === undefined ? null : Number(value))

export async function getKeyMetadata(
  client: GlideClient | GlideClusterClient,
  ws: WebSocket,
  { connectionId, keys }: KeyMetadataRequestPayload,
) {
  try {
    const metadata = await runBatch(client, keys.flatMap((key) => [["TYPE", key], ["TTL", key], ["MEMORY", "USAGE", key]]))
    const types = keys.map((_, i) => String(metadata[i * 3]))
    const counted = keys.flatMap((key, i) => {
      const command = ELEMENT_COUNT_COMMANDS.get(types[i].toLowerCase())
      return command ? [{ index: i, command: [command, key] }] : []
    })
    const counts = await runBatch(client, counted.map(({ command }) => command))
    const elementCounts = new Map(counted.map(({ index }, i) => [index, toNumberOrNull(counts[i])]))

    const result: KeyMetadata[] = keys.map((key, i) => {
      const exists = types[i] !== "none"
      const ttl = Number(metadata[i * 3 + 1])
      return {
        key,
        exists,
        type: exists ? types[i] : null,
        ttlSeconds: exists && ttl >= 0 ? ttl : null,
        memoryBytes: exists ? toNumberOrNull(metadata[i * 3 + 2]) : null,
        elementCount: elementCounts.get(i) ?? null,
      }
    })

    const payload: KeyMetadataFulfilledPayload = { connectionId, keys: result }
    ws.send(JSON.stringify({ type: VALKEY.KEYS.getKeyMetadataFulfilled, payload }))
  } catch (err) {
    console.error(`Failed to fetch key metadata for ${connectionId}:`, err)
    const payload: KeyMetadataFailedPayload = {
      connectionId,
      error: err instanceof Error ? err.message : String(err),
    }
    ws.send(JSON.stringify({ type: VALKEY.KEYS.getKeyMetadataFailed, payload }))
  }
}
