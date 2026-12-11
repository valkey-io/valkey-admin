import { VALKEY, type KeyMetadata, type KeyMetadataRequestPayload } from "valkey-common"
import { z } from "zod"
import { toolResult } from "./tool-result"
import type { AdminClient } from "../admin-client"
import type { McpServer } from "@modelcontextprotocol/server"

const MAX_KEYS = 100

const inputSchema = z.object({
  keys: z.array(z.string().min(1)).min(1).max(MAX_KEYS)
    .describe(`Key names to inspect, up to ${MAX_KEYS}, for example from get_big_keys or get_hot_keys`),
})

const keyMetadataSchema = z.object({
  key: z.string(),
  exists: z.boolean(),
  type: z.string().nullable().describe("The Valkey type, such as string, hash, list, set, zset or stream. Null when the key does not exist"),
  ttlSeconds: z.number().nullable().describe("Seconds until the key expires. Null when it has no expiry or does not exist"),
  memoryBytes: z.number().nullable().describe("Approximate memory use from MEMORY USAGE, which samples large collections"),
  elementCount: z.number().nullable()
    .describe("Fields, items, members or entries for hash, list, set, zset and stream keys. Null for other types"),
}) satisfies z.ZodType<KeyMetadata>

const outputSchema = z.object({
  keys: z.array(keyMetadataSchema),
})

const fulfilledPayloadSchema = z.object({
  keys: z.array(keyMetadataSchema),
})

const failedPayloadSchema = z.object({
  error: z.string(),
})

const fetchKeyMetadata = async (admin: AdminClient, { keys }: z.infer<typeof inputSchema>) => {
  const reply = await admin.request(
    VALKEY.KEYS.getKeyMetadataRequested,
    () => {
      const payload: KeyMetadataRequestPayload = { connectionId: admin.connectionId, keys: [...new Set(keys)] }
      return { ...payload }
    },
    [VALKEY.KEYS.getKeyMetadataFulfilled, VALKEY.KEYS.getKeyMetadataFailed],
  )
  if (reply.type === VALKEY.KEYS.getKeyMetadataFailed) {
    throw new Error(failedPayloadSchema.safeParse(reply.payload).data?.error ?? "Valkey Admin could not load key metadata")
  }
  const result: z.infer<typeof outputSchema> = fulfilledPayloadSchema.parse(reply.payload)
  return result
}

export const registerKeyMetadata = (server: McpServer, admin: AdminClient) =>
  server.registerTool(
    "get_key_metadata",
    {
      title: "Key metadata (via Valkey Admin)",
      description:
        "Returns the type, TTL, approximate memory use and element count of each named key, without reading its value. " +
        "Use it to explain why a key from get_big_keys or get_hot_keys stands out, for example a large set with no expiry. " +
        "Keys that do not exist are returned with exists set to false.",
      inputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => toolResult(await fetchKeyMetadata(admin, input)),
  )
