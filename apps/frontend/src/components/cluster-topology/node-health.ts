export type NodeHealthColor = "green" | "yellow" | "red"

export interface NodeHealthStatus {
  color: NodeHealthColor
  label: string
}

export function getNodeHealthStatus(params: {
  isConnected: boolean
  isConnecting: boolean
  isError: boolean
  hasNodeData: boolean
}): NodeHealthStatus {
  if (params.isError) {
    return { color: "red", label: "Unreachable (INFO/PING failed)" }
  }
  if (params.isConnected && params.hasNodeData) {
    return { color: "green", label: "Healthy (responding to INFO)" }
  }
  if (params.isConnecting || params.isConnected) {
    return { color: "yellow", label: "Connecting / awaiting INFO" }
  }
  return { color: "yellow", label: "Not connected" }
}
