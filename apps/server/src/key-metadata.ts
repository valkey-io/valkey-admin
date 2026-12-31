import { WebSocket } from "ws"
import { GlideClient, GlideClusterClient, Batch, ClusterBatch, type GlideReturnType } from "@valkey/valkey-glide"
import {
  VALKEY,
  VALKEY_CLIENT,
  type KeyMetadata,
  type KeyMetadataFailedPayload,
  type KeyMetadataFulfilledPayload,
  type KeyMetadataRequestPayload
} from "valkey-common"

export const ELEMENT_COUNT_COMMANDS = {
  hash: "HLEN",
  list: "LLEN",
  set: "SCARD",
  zset: "ZCARD",
  stream: "XLEN",
} as const

const elementCountCommands = new Map<string, string>(Object.entries(ELEMENT_COUNT_COMMANDS))

export type BasicKeyMetadata = { type: string; ttl: number; size: number | null }

const runBatch = async (
  client: GlideClient | GlideClusterClient,
  commands: string[][],
  raiseOnError: boolean,
): Promise<GlideReturnType[]> => {
  if (commands.length === 0) return []
  if (client instanceof GlideClusterClient) {
    const batch = new ClusterBatch(false)
    for (const command of commands) batch.customCommand(command)
    return await client.exec(batch, raiseOnError) as GlideReturnType[]
  }
  const batch = new Batch(false)
  for (const command of commands) batch.customCommand(command)
  return await client.exec(batch, raiseOnError) as GlideReturnType[]
}

export async function fetchKeyMetadataBatch(
  client: GlideClient | GlideClusterClient,
  keys: string[],
  raiseOnError: boolean,
): Promise<BasicKeyMetadata[]> {
  const results: GlideReturnType[] = []

  for (let i = 0; i < keys.length; i += VALKEY_CLIENT.PIPELINE_CHUNK_SIZE) {
    const chunk = keys.slice(i, i + VALKEY_CLIENT.PIPELINE_CHUNK_SIZE)
    const commands = chunk.flatMap((key) => [["TYPE", key], ["TTL", key], ["MEMORY", "USAGE", key]])
    results.push(...await runBatch(client, commands, raiseOnError))
  }

  return keys.map((_, i) => {
    const [type, ttl, size] = results.slice(i * 3, i * 3 + 3)
    return { type: (type ?? "unknown") as string, ttl: (ttl ?? -1) as number, size: (size ?? null) as number | null }
  })
}

const toNumberOrNull = (value: GlideReturnType) => (value === null || value === undefined ? null : Number(value))

export async function getKeyMetadata(
  client: GlideClient | GlideClusterClient,
  ws: WebSocket,
  { connectionId, keys }: KeyMetadataRequestPayload,
) {
  try {
    const metadata = await fetchKeyMetadataBatch(client, keys, true)
    const counted = keys.flatMap((key, i) => {
      const command = elementCountCommands.get(metadata[i].type.toLowerCase())
      return command ? [{ index: i, command: [command, key] }] : []
    })
    const counts = await runBatch(client, counted.map(({ command }) => command), true)
    const elementCounts = new Map(counted.map(({ index }, i) => [index, toNumberOrNull(counts[i])]))

    const result: KeyMetadata[] = keys.map((key, i) => {
      const { type, ttl, size } = metadata[i]
      const exists = type !== "none"
      return {
        key,
        exists,
        type: exists ? type : null,
        ttlSeconds: exists && Number(ttl) >= 0 ? Number(ttl) : null,
        memoryBytes: exists ? toNumberOrNull(size) : null,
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
