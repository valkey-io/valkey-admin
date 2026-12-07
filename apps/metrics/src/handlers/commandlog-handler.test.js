import { describe, it, expect, vi, afterEach } from "vitest"
import { COMMANDLOG_TYPE } from "../utils/constants.js"

vi.mock("../init-collectors.js", () => ({
  getCollectorMeta: vi.fn(() => ({ lastUpdatedAt: 1000, nextCycleAt: 2000 })),
}))

vi.mock("../effects/ndjson-streamer.js", () => ({
  commandlog_slow: vi.fn(),
  commandlog_large_request: vi.fn(),
  commandlog_large_reply: vi.fn(),
}))

const makeRes = () => {
  const res = { status: vi.fn(), json: vi.fn() }
  res.status.mockReturnValue(res)
  return res
}

describe("getCommandLogs", () => {
  afterEach(() => {
    vi.clearAllMocks()
  })

  it("returns no rows instead of failing when no entries have been saved yet", async () => {
    const Streamer = await import("../effects/ndjson-streamer.js")
    Streamer.commandlog_slow.mockImplementation(async (fold) => fold.finalize(fold.seed))
    const { getCommandLogs } = await import("./commandlog-handler.js")
    const res = makeRes()

    await getCommandLogs({ query: { type: COMMANDLOG_TYPE.SLOW, count: "10" } }, res, "node-1")

    expect(res.status).not.toHaveBeenCalled()
    expect(res.json).toHaveBeenCalledWith({ count: 10, rows: [], lastUpdatedAt: 1000, nodeId: "node-1" })
  })
})
