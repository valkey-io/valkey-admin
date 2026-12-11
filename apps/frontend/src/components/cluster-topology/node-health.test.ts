import { describe, expect, it } from "vitest"
import { getNodeHealthStatus } from "./node-health"

describe("getNodeHealthStatus", () => {
  it("returns red when node is in error state", () => {
    expect(getNodeHealthStatus({
      isConnected: false,
      isConnecting: false,
      isError: true,
      hasNodeData: false,
    })).toEqual({ color: "red", label: "Unreachable (INFO/PING failed)" })
  })

  it("returns green when connected and nodeData is present", () => {
    expect(getNodeHealthStatus({
      isConnected: true,
      isConnecting: false,
      isError: false,
      hasNodeData: true,
    })).toEqual({ color: "green", label: "Healthy (responding to INFO)" })
  })

  it("returns yellow when connecting or awaiting INFO", () => {
    expect(getNodeHealthStatus({
      isConnected: false,
      isConnecting: true,
      isError: false,
      hasNodeData: false,
    })).toEqual({ color: "yellow", label: "Connecting / awaiting INFO" })

    expect(getNodeHealthStatus({
      isConnected: true,
      isConnecting: false,
      isError: false,
      hasNodeData: false,
    })).toEqual({ color: "yellow", label: "Connecting / awaiting INFO" })
  })

  it("returns yellow when not connected", () => {
    expect(getNodeHealthStatus({
      isConnected: false,
      isConnecting: false,
      isError: false,
      hasNodeData: false,
    })).toEqual({ color: "yellow", label: "Not connected" })
  })
})
