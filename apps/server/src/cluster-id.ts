/**
 * The cluster id of a new cluster connection, and the collector of a new
 * standalone connection.
 *
 * Cluster connection:
 * 1. A configured collector whose topology has the most of the connection's
 *    primary node ids gets `POST /bind` with the nonce. When it finds the
 *    nonce, with the expected Valkey user only, the id is the collector name.
 * 2 and 3. An open server-id record of the same Valkey user and client
 *    profile (`findRecord`).
 * 4. A new server id.
 *
 * Standalone connection: the standalone collector with the same `run_id`
 * gets `POST /bind`. The connection then reads that collector.
 *
 * A fake server can choose which collector gets the bind, by the node ids or
 * the `run_id` that it reports. Only the nonce on the collected nodes proves
 * the binding, and the nonce is on the user's own client.
 */
import { isRunId, type Endpoint } from "valkey-common"
import { findRecord, primaryNodeIds, recordFor, type ClusterRecord } from "./cluster-records"
import type { CollectorHandle } from "./collector-supervisor"
import type { ClusterNodeMap } from "./cluster-records"

/** The longest wait for a configured collector that has no topology yet. */
export const COLLECTOR_WAIT_MS = 10_000
/**
 * A connect waits for a collector that was never ready only this long after
 * the collector first started. This covers the reconnects that browsers send
 * at once after a server restart. A collector that is still not ready after
 * that (a seed that is down) does not delay any connect.
 */
export const STARTUP_WAIT_WINDOW_MS = 60_000
const POLL_MS = 200

type Supervisor = { all: () => CollectorHandle[] }
export type BindResult = { found: boolean; users: string[] }
export type CollectorDeps = {
  supervisor: Supervisor | undefined
  bind: (handle: CollectorHandle, nonce: string) => Promise<BindResult>
}
type Deps = CollectorDeps

/** The configured collectors and the bind call. `collectors.ts` sets them at start-up. */
let collectorDeps: CollectorDeps = { supervisor: undefined, bind: async () => ({ found: false, users: [] }) }

export const setCollectorDeps = (deps: CollectorDeps) => {
  collectorDeps = deps
}

export const getCollectorDeps = (): CollectorDeps => collectorDeps

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * A collector that can still get its first topology, so a connect waits for
 * it: ready with no topology yet, or starting and never ready, in the first
 * `STARTUP_WAIT_WINDOW_MS` after it first started. A collector that was ready
 * before and now restarts, or that is still not ready after the window, is
 * not waited for: it can stay in `starting` for a long time (a seed that is
 * down), and a connect that it misses binds on the next reconnect
 * (`bindAgain`).
 */
const isPending = (h: CollectorHandle) =>
  (h.state === "ready" && h.topology === undefined)
  || (h.state === "starting" && !h.everReady && Date.now() - h.firstStartAt < STARTUP_WAIT_WINDOW_MS)

/** Wait at most `COLLECTOR_WAIT_MS` for the collectors that have no topology yet. */
const settledCollectors = async (supervisor: Supervisor): Promise<CollectorHandle[]> => {
  const until = Date.now() + COLLECTOR_WAIT_MS
  while (supervisor.all().some(isPending) && Date.now() < until) await sleep(POLL_MS)
  return supervisor.all().filter((h) => h.state === "ready" && h.topology !== undefined)
}

/** The collector with the most node-id matches among its collected nodes, or undefined. */
export const findCollectorFor = async (nodeIds: Set<string>, supervisor: Supervisor | undefined): Promise<CollectorHandle | undefined> => {
  if (!supervisor || nodeIds.size === 0) return undefined
  let best: CollectorHandle | undefined
  let bestCount = 0
  for (const handle of await settledCollectors(supervisor)) {
    if (handle.topology?.mode !== "cluster") continue
    const count = handle.topology.nodes
      .filter((n) => n.collected && typeof n.valkeyNodeId === "string" && nodeIds.has(n.valkeyNodeId)).length
    if (count > bestCount) {
      best = handle
      bestCount = count
    }
  }
  return best
}

/** The binding passes when the nonce is found, and every connection with it is the expected user. */
const binds = async (handle: CollectorHandle, nonce: string, valkeyUser: string, bind: Deps["bind"]): Promise<boolean> => {
  try {
    const { found, users } = await bind(handle, nonce)
    return found && users.length === 1 && users[0] === valkeyUser
  } catch (err) {
    console.warn(`Collector ${handle.name}: POST /bind failed: ${(err as Error).message}`)
    return false
  }
}

export type ClusterIdInput = {
  /** The record scope of the connection's owner (`OwnerState.recordScope`). */
  scope: string
  /** The Valkey user that the nodes report for the connection. */
  valkeyUser: string
  seed: Endpoint
  topology: ClusterNodeMap
  nonce: string
}

/** Decide the cluster id of a new cluster connection. The caller joins the returned record. */
export const resolveClusterId = async (
  { scope, valkeyUser, seed, topology, nonce }: ClusterIdInput,
  { supervisor, bind }: Deps,
): Promise<{ clusterId: string; collectorName: string | undefined; record: ClusterRecord }> => {
  const collector = await findCollectorFor(primaryNodeIds(topology), supervisor)
  if (collector && await binds(collector, nonce, valkeyUser, bind)) {
    const record = recordFor({ scope, seed, topology, collectorName: collector.name })
    return { clusterId: record.clusterId, collectorName: collector.name, record }
  }
  const record = findRecord(scope, seed, topology) ?? recordFor({ scope, seed, topology, collectorName: undefined })
  return { clusterId: record.clusterId, collectorName: undefined, record }
}

/** The collector of a new standalone connection, by `run_id`, or undefined. */
export const resolveStandaloneCollector = async (
  { runId, valkeyUser, nonce }: { runId: string | undefined; valkeyUser: string; nonce: string },
  { supervisor, bind }: Deps,
): Promise<string | undefined> => {
  if (!supervisor || !isRunId(runId)) return undefined
  const candidate = (await settledCollectors(supervisor)).find((h) =>
    h.topology?.mode === "standalone" && h.topology.nodes.some((n) => n.runId === runId))
  if (!candidate) return undefined
  return await binds(candidate, nonce, valkeyUser, bind) ? candidate.name : undefined
}
