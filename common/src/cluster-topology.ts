export type MemoryBasis = "maxmemory" | "total_system_memory" | "none"

export interface NodeUtilization {
  nodeId: string
  memory_utilization_percent: number | null
  memory_basis: MemoryBasis
  used_memory: number | null
  memory_limit_bytes: number | null
  cpu_utilization_percent: number | null
  cpu_sample_interval_seconds: number | null
  warnings: string[]
}

export type ParsedClusterInfo = {
  [host: string]: {
    [section: string]: {
      [key: string]: string
    }
  }
}

export interface ClusterReplicaNode {
  id: string
  host: string
  port: number
}

export interface ClusterTopologyNode {
  host: string
  port: number | string
  replicas?: ClusterReplicaNode[]
}

export interface ClusterDataRequestPayload {
  connectionId: string
  clusterId: string
}

export interface ClusterDataPayload {
  clusterId: string
  info: ParsedClusterInfo
  utilization: Record<string, NodeUtilization>
  clusterNodes?: Record<string, ClusterTopologyNode>
  topologyError?: string
}
