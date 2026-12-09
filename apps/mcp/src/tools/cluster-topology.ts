// The get_cluster_topology tool: every node in a cluster with its role and
// primary, plus memory and CPU use per primary, as on the Cluster Topology view.
import { setTimeout as sleep } from "node:timers/promises"
import {
  VALKEY,
  type ClusterDataPayload,
  type ClusterDataRequestPayload,
  type ClusterReplicaNode,
  type ClusterTopologyNode,
  type NodeUtilization
} from "valkey-common"
import { z } from "zod"
import { toolResult } from "./tool-result"
import type { AdminClient } from "../admin-client"
import type { McpServer } from "@modelcontextprotocol/server"

const MEMORY_BASES = ["maxmemory", "total_system_memory", "none"] as const

// CPU use is the difference between two samples taken at least a second apart,
// so the first request after connecting has none. Wait this long and ask again.
const CPU_SAMPLE_WAIT_MS = 1500

const inputSchema = z.object({})

const utilizationSchema = z.object({
  nodeId: z.string(),
  memory_utilization_percent: z.number().nullable(),
  memory_basis: z.enum(MEMORY_BASES),
  used_memory: z.number().nullable(),
  memory_limit_bytes: z.number().nullable(),
  cpu_utilization_percent: z.number().nullable(),
  cpu_sample_interval_seconds: z.number().nullable(),
  warnings: z.array(z.string()),
}) satisfies z.ZodType<NodeUtilization>

const replicaSchema = z.object({
  id: z.string(),
  host: z.string(),
  port: z.number(),
}) satisfies z.ZodType<ClusterReplicaNode>

const topologyNodeSchema = z.object({
  host: z.string(),
  port: z.union([z.number(), z.string()]),
  replicas: z.array(replicaSchema).optional(),
}) satisfies z.ZodType<ClusterTopologyNode>

const payloadSchema = z.object({
  clusterId: z.string(),
  utilization: z.record(z.string(), utilizationSchema).default({}),
  clusterNodes: z.record(z.string(), topologyNodeSchema).optional(),
  topologyError: z.string().optional(),
}) satisfies z.ZodType<Pick<ClusterDataPayload, "clusterId" | "utilization" | "clusterNodes" | "topologyError">>

const connectRejectedSchema = z.object({
  errorMessage: z.string(),
})

const nodeSchema = z.object({
  address: z.string(),
  role: z.enum(["primary", "replica"]),
  primary: z.string().optional().describe("For a replica, the address of the primary it replicates"),
  replicaCount: z.number().optional().describe("For a primary, how many replicas it has"),
  memoryUsedBytes: z.number().nullable().optional(),
  memoryLimitBytes: z.number().nullable().optional(),
  memoryLimitSource: z.enum(MEMORY_BASES).optional()
    .describe("maxmemory when set, otherwise the host's total memory, or none when neither is known"),
  memoryUsedPercent: z.number().nullable().optional(),
  cpuPercent: z.number().nullable().optional()
    .describe("Share of one CPU core used between the last two samples. Can exceed 100 on several cores"),
  warnings: z.array(z.string()).optional(),
})

const outputSchema = z.object({
  nodes: z.array(nodeSchema),
  topologyWarning: z.string().optional(),
})

type Payload = z.infer<typeof payloadSchema>

const addressOf = ({ host, port }: { host: string; port: number | string }) => `${host}:${port}`

const metricsFor = (utilization: NodeUtilization | undefined) =>
  utilization && {
    memoryUsedBytes: utilization.used_memory,
    memoryLimitBytes: utilization.memory_limit_bytes,
    memoryLimitSource: utilization.memory_basis,
    memoryUsedPercent: utilization.memory_utilization_percent,
    cpuPercent: utilization.cpu_utilization_percent,
    warnings: utilization.warnings,
  }

// Lists each primary followed by its replicas. Memory and CPU come from INFO on
// the primaries only, so replicas carry their role and primary but no metrics.
// A primary's clusterNodes key is also its utilization key, as in the topology view.
const toNodes = ({ clusterNodes = {}, utilization }: Payload): z.infer<typeof nodeSchema>[] =>
  Object.entries(clusterNodes).flatMap(([primaryKey, primary]) => {
    const replicas = primary.replicas ?? []
    return [
      {
        address: addressOf(primary),
        role: "primary" as const,
        replicaCount: replicas.length,
        ...metricsFor(utilization[primaryKey]),
      },
      ...replicas.map((replica) => ({
        address: addressOf(replica),
        role: "replica" as const,
        primary: addressOf(primary),
      })),
    ]
  })

const hasNoCpuSample = ({ utilization }: Payload) => {
  const samples = Object.values(utilization)
  return samples.length > 0 && samples.every(({ cpu_utilization_percent }) => cpu_utilization_percent === null)
}

// Requests the cluster data the topology view uses. Fails at once on a
// standalone connection, where the server sends no reply.
const requestClusterData = async (admin: AdminClient): Promise<Payload> => {
  const reply = await admin.request(
    VALKEY.CLUSTER.setClusterData,
    ({ clusterId }) => {
      if (!clusterId) throw new Error("Cluster topology needs cluster mode, and this connection is to a standalone node")
      const payload: ClusterDataRequestPayload = { connectionId: admin.connectionId, clusterId }
      return { ...payload }
    },
    [VALKEY.CLUSTER.setClusterData, VALKEY.CONNECTION.connectRejected],
  )
  if (reply.type === VALKEY.CONNECTION.connectRejected) {
    throw new Error(connectRejectedSchema.safeParse(reply.payload).data?.errorMessage ?? "Valkey Admin could not load the cluster topology")
  }
  return payloadSchema.parse(reply.payload)
}

// Loads the topology, asking once more when CPU use has no earlier sample yet.
const fetchClusterTopology = async (admin: AdminClient) => {
  let payload = await requestClusterData(admin)
  if (hasNoCpuSample(payload)) {
    await sleep(CPU_SAMPLE_WAIT_MS)
    payload = await requestClusterData(admin)
  }
  const nodes = toNodes(payload)
  if (nodes.length === 0) throw new Error(payload.topologyError ?? "Valkey Admin returned no cluster nodes")
  const result: z.infer<typeof outputSchema> = {
    nodes,
    ...(payload.topologyError && { topologyWarning: payload.topologyError }),
  }
  return result
}

// Registers get_cluster_topology on the MCP server.
export const registerClusterTopology = (server: McpServer, admin: AdminClient) =>
  server.registerTool(
    "get_cluster_topology",
    {
      title: "Cluster topology (via Valkey Admin)",
      description:
        "Returns every node in the cluster, as shown on the Valkey Admin Cluster Topology view: its address, whether it is a " +
        "primary or a replica, and the primary each replica replicates. For each primary it adds memory used against maxmemory " +
        "(or the host's memory when maxmemory is not set), CPU use and any warnings. Replicas have no memory or CPU figures. " +
        "Use it to find overloaded shards or primaries with no replica. Requires cluster mode.",
      inputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async () => toolResult(await fetchClusterTopology(admin)),
  )
