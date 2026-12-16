/**
 * Access sessions: the access check of each page that shows collector data.
 *
 * A session belongs to one WebSocket, one connection, one page and, for a
 * node page, one node. The key is `connectionId|page|nodeId`, kept in a `Map`
 * for each socket, so no Valkey string becomes an object key.
 *
 * - A check sends `POST /access` to the collector that bound the connection
 *   at connect. A node page sends the collector's `nodeId` of its node, so
 *   the check runs on that node only.
 * - A timer runs the check again every `recheckMs` (at least 5000 ms).
 * - One check runs at a time for each session. A data request during a
 *   check waits for its result.
 * - A failed check never keeps an old `allowed`: every feature becomes
 *   `not-verified`.
 * - A new collected node makes a cluster-wide feature `not-verified` at once,
 *   and starts a check. A node page starts one only for its own node.
 * - A state change sends `collectorAccessFulfilled` again.
 *
 * The nonce goes only in the body of `POST /access`. No reply holds it.
 */
import { GlideClusterClient, type GlideClient } from "@valkey/valkey-glide"
import { VALKEY } from "valkey-common"
import { topologyOf } from "./cluster-records"
import type WebSocket from "ws"
import type { CollectorHandle } from "./collector-supervisor"
import type { OwnerState } from "./owner"

export const ACCESS_RECHECK_ENV = "VALKEY_ADMIN_ACCESS_RECHECK_MS"
export const DEFAULT_RECHECK_MS = 30_000
export const MIN_RECHECK_MS = 5_000

export type AccessState = "allowed" | "denied" | "not-bound" | "not-configured" | "not-ready" | "check-unavailable" | "not-verified"
export type AccessPage = "nodeDashboard" | "activity" | "settings"
export type Feature = "nodeDashboard" | "dashboard" | "commandLogs" | "bigKeys" | "hotKeysSlots" | "hotKeysMonitor" | "monitor" | "settings"

/** The features of each page, as the collector's `PAGES`. */
export const PAGE_FEATURES: Record<AccessPage, Feature[]> = {
  nodeDashboard: ["nodeDashboard", "dashboard"],
  activity: ["commandLogs", "bigKeys", "hotKeysSlots", "hotKeysMonitor", "monitor"],
  settings: ["settings"],
}

const pageOfFeature = (feature: Feature): AccessPage =>
  (Object.keys(PAGE_FEATURES) as AccessPage[]).find((page) => PAGE_FEATURES[page].includes(feature))!

export const isAccessPage = (page: unknown): page is AccessPage => typeof page === "string" && Object.hasOwn(PAGE_FEATURES, page)

/** One feature for the browser: the state, the reason and the node (`host:port`) when they are known. */
export type FeatureAccess = { state: AccessState; reason?: string; node?: string }

/** The reply of `POST /access`. */
type CollectorVerdict = {
  binding?: { bound: boolean }
  features: Record<string, {
    state: AccessState
    probe?: boolean
    nodeIds?: string[]
    reasons?: Array<{ nodeId: string; reason?: string }>
    nodes?: Array<{ nodeId: string; state: AccessState; probe?: boolean; reason?: string }>
  }>
}

type CollectorNode = { nodeId: string; host?: string; port?: number; valkeyNodeId?: string | null; collected: boolean }

export type AccessSessionDeps = {
  collector: (name: string) => CollectorHandle | undefined
  /** True when the collector file has at least one entry. */
  configured: () => boolean
  postAccess: (handle: CollectorHandle, body: Record<string, unknown>) => Promise<CollectorVerdict>
  recheckMs: number
  timers?: {
    setTimeout: (fn: () => void, ms: number) => unknown
    clearTimeout: (timer: unknown) => void
  }
}

type Session = {
  ws: WebSocket
  owner: OwnerState
  connectionId: string
  page: AccessPage
  /** The record `nodeId` of a node page, or undefined. */
  nodeId: string | undefined
  features: Record<Feature, FeatureAccess> | undefined
  /** The collected node ids of the last check (cluster-wide pages), or the page node. */
  checkedNodes: Set<string>
  running: Promise<void> | undefined
  /** A check was asked for while one ran. */
  again: boolean
  timer: unknown
  ended: boolean
  /** The number of replies sent, so a request sends one reply. */
  sent: number
}

export type AccessRequest = { connectionId: string; clusterId?: unknown; page: AccessPage; nodeId?: string }

const realTimers = {
  setTimeout: (fn: () => void, ms: number) => {
    const id = setTimeout(fn, ms)
    id.unref?.()
    return id
  },
  clearTimeout: (id: unknown) => clearTimeout(id as NodeJS.Timeout),
}

const sessionKey = (connectionId: string, page: string, nodeId: string | undefined) => `${connectionId}|${page}|${nodeId ?? ""}`

const allIn = (page: AccessPage, access: FeatureAccess) =>
  Object.fromEntries(PAGE_FEATURES[page].map((f) => [f, { ...access }])) as Record<Feature, FeatureAccess>

const sameFeatures = (a: Record<string, FeatureAccess> | undefined, b: Record<string, FeatureAccess>) =>
  a !== undefined && JSON.stringify(a) === JSON.stringify(b)

/** Probe commands on the user's own client for a collector that may not run `ACL DRYRUN`. */
const PROBES: Partial<Record<Feature, string[][]>> = {
  dashboard: [["INFO", "cpu"], ["INFO", "memory"], ["INFO", "keyspace"]],
  nodeDashboard: [["INFO"], ["MEMORY", "STATS"]],
  commandLogs: [["COMMANDLOG", "GET", "0", "slow"], ["COMMANDLOG", "GET", "0", "large-request"], ["COMMANDLOG", "GET", "0", "large-reply"]],
  settings: [["INFO"]],
}

export const createAccessSessions = (deps: AccessSessionDeps) => {
  const timers = deps.timers ?? realTimers
  const recheckMs = Math.max(MIN_RECHECK_MS, Number.isFinite(deps.recheckMs) ? deps.recheckMs : DEFAULT_RECHECK_MS)
  const bySocket = new WeakMap<WebSocket, Map<string, Session>>()
  /** Every live session, for the topology changes and the pushes. */
  const live = new Set<Session>()

  const entryOf = (owner: OwnerState, connectionId: string) => owner.clients.get(connectionId)

  const collectorNodes = (handle: CollectorHandle): CollectorNode[] =>
    (handle.topology?.nodes ?? []).filter((n) => n.collected) as CollectorNode[]

  const addressOf = (handle: CollectorHandle, nodeId: string): string | undefined => {
    const node = collectorNodes(handle).find((n) => n.nodeId === nodeId)
    return node?.host !== undefined && node.port !== undefined ? `${node.host}:${node.port}` : undefined
  }

  /**
   * The collector `nodeId` of the page node. A cluster node maps by Valkey
   * node id, so the address spelling of the record does not matter. A
   * standalone connection has one collected node.
   */
  const collectorNodeOf = (session: Session, handle: CollectorHandle): CollectorNode | undefined => {
    if (handle.topology?.mode === "standalone") return collectorNodes(handle)[0]
    const clusterId = entryOf(session.owner, session.connectionId)?.clusterId
    if (!clusterId || !session.nodeId) return undefined
    const valkeyNodeId = topologyOf(session.owner, clusterId)?.[session.nodeId]?.id
    return valkeyNodeId ? collectorNodes(handle).find((n) => n.valkeyNodeId === valkeyNodeId) : undefined
  }

  const isNodePage = (session: Session) => session.page === "nodeDashboard"

  /** The browser view of one feature of a verdict: the worst node first, with its reason and address. */
  const toFeature = (handle: CollectorHandle, raw: CollectorVerdict["features"][string] | undefined): FeatureAccess => {
    if (!raw) return { state: "not-verified" }
    if (raw.state === "denied") {
      const first = raw.reasons?.[0] ?? raw.nodes?.find((n) => n.state === "denied")
      const node = first ? addressOf(handle, first.nodeId) : undefined
      return { state: "denied", ...(first?.reason && { reason: first.reason }), ...(node && { node }) }
    }
    if (raw.state === "not-verified") {
      const nodeId = raw.nodeIds?.[0] ?? raw.nodes?.find((n) => n.state === "not-verified")?.nodeId
      const node = nodeId ? addressOf(handle, nodeId) : undefined
      return { state: "not-verified", ...(node && { node }) }
    }
    return { state: raw.state }
  }

  /** Run the probes of a feature on the user's client, on each collected node of the check. */
  const probe = async (session: Session, handle: CollectorHandle, feature: Feature, nodes: CollectorNode[]): Promise<FeatureAccess> => {
    const commands = PROBES[feature]
    const client = entryOf(session.owner, session.connectionId)?.client as GlideClient | GlideClusterClient | undefined
    if (!commands || !client) return { state: "check-unavailable" }
    const routed = client instanceof GlideClusterClient || handle.topology?.mode === "cluster"
    for (const node of nodes) {
      const options = routed && node.host !== undefined
        ? { route: { type: "routeByAddress" as const, host: node.host, port: node.port! } }
        : undefined
      for (const args of commands) {
        try {
          await (client as GlideClusterClient).customCommand(args, options as never)
        } catch (err) {
          const message = (err as Error)?.message ?? String(err)
          if (/no permissions|NOPERM/i.test(message)) {
            return { state: "denied", reason: message, ...(node.host !== undefined && { node: `${node.host}:${node.port}` }) }
          }
          return { state: "not-verified", ...(node.host !== undefined && { node: `${node.host}:${node.port}` }) }
        }
      }
    }
    return { state: "allowed" }
  }

  const send = (session: Session) => {
    if (session.ended || session.ws.readyState !== session.ws.OPEN) return
    session.sent += 1
    const entry = entryOf(session.owner, session.connectionId)
    session.ws.send(JSON.stringify({
      type: VALKEY.COLLECTOR_ACCESS.collectorAccessFulfilled,
      payload: {
        connectionId: session.connectionId,
        ...(entry?.clusterId && { clusterId: entry.clusterId }),
        page: session.page,
        ...(session.nodeId && { nodeId: session.nodeId }),
        user: entry?.valkeyUser,
        recheckMs,
        checkedAt: Date.now(),
        features: session.features,
      },
    }))
  }

  const setFeatures = (session: Session, features: Record<Feature, FeatureAccess>) => {
    const changed = !sameFeatures(session.features, features)
    session.features = features
    if (changed) send(session)
  }

  /** Run one check and set the features. */
  const runCheck = async (session: Session): Promise<void> => {
    const entry = entryOf(session.owner, session.connectionId)
    if (!entry) return setFeatures(session, allIn(session.page, { state: "not-bound" }))
    if (!deps.configured()) return setFeatures(session, allIn(session.page, { state: "not-configured" }))
    if (!entry.collectorName || !entry.clientName || !entry.valkeyUser) {
      return setFeatures(session, allIn(session.page, { state: "not-bound" }))
    }
    const handle = deps.collector(entry.collectorName)
    if (!handle || handle.state !== "ready" || !handle.metricsURI || !handle.topology) {
      return setFeatures(session, allIn(session.page, { state: "not-ready" }))
    }
    const body: Record<string, unknown> = { nonce: entry.clientName, expectedUser: entry.valkeyUser, page: session.page }
    let nodes = collectorNodes(handle)
    if (isNodePage(session)) {
      const node = collectorNodeOf(session, handle)
      if (!node) {
        session.checkedNodes = new Set()
        return setFeatures(session, allIn(session.page, { state: "not-verified" }))
      }
      body.nodeId = node.nodeId
      nodes = [node]
    }
    let verdict: CollectorVerdict
    try {
      verdict = await deps.postAccess(handle, body)
    } catch (err) {
      console.warn(`Collector ${handle.name}: POST /access failed: ${(err as Error).message}`)
      session.checkedNodes = new Set(nodes.map((n) => n.nodeId))
      return setFeatures(session, allIn(session.page, { state: "not-verified" }))
    }
    session.checkedNodes = new Set(nodes.map((n) => n.nodeId))
    const features = {} as Record<Feature, FeatureAccess>
    for (const feature of PAGE_FEATURES[session.page]) {
      const raw = verdict.features?.[feature]
      features[feature] = raw?.probe ? await probe(session, handle, feature, nodes) : toFeature(handle, raw)
    }
    setFeatures(session, features)
  }

  const schedule = (session: Session) => {
    timers.clearTimeout(session.timer)
    if (session.ended) return
    session.timer = timers.setTimeout(() => { void check(session) }, recheckMs)
  }

  /**
   * One check at a time for each session. A request during a check gets the
   * result of that check. `fresh` (a topology change) runs one more check
   * after the running one, because the running one can predate the change.
   */
  const check = (session: Session, { fresh = false } = {}): Promise<void> => {
    if (session.running) {
      if (fresh) session.again = true
      return session.running
    }
    const run = (async () => {
      try {
        do {
          session.again = false
          await runCheck(session)
        } while (session.again && !session.ended)
      } finally {
        session.running = undefined
        schedule(session)
      }
    })()
    session.running = run
    return run
  }

  const sessionsOf = (ws: WebSocket) => {
    let map = bySocket.get(ws)
    if (!map) {
      map = new Map()
      bySocket.set(ws, map)
    }
    return map
  }

  const open = (ws: WebSocket, owner: OwnerState, connectionId: string, page: AccessPage, nodeId: string | undefined): Session => {
    const map = sessionsOf(ws)
    const key = sessionKey(connectionId, page, nodeId)
    let session = map.get(key)
    if (session && session.owner.ownerKey !== owner.ownerKey) {
      end(session)
      session = undefined
    }
    if (!session) {
      session = {
        ws, owner, connectionId, page, nodeId, features: undefined, checkedNodes: new Set(),
        running: undefined, again: false, timer: undefined, ended: false, sent: 0,
      }
      map.set(key, session)
      live.add(session)
    }
    return session
  }

  const end = (session: Session) => {
    session.ended = true
    timers.clearTimeout(session.timer)
    live.delete(session)
    bySocket.get(session.ws)?.delete(sessionKey(session.connectionId, session.page, session.nodeId))
  }

  /** The page node of a data action: the record `nodeId` of a cluster, or none for standalone. */
  const pageNodeOf = (owner: OwnerState, connectionId: string, nodeId: string | undefined): string | undefined => {
    if (!entryOf(owner, connectionId)?.clusterId) return undefined
    return nodeId
  }

  return {
    recheckMs,

    /** `collectorAccessRequested`: open or reuse the session, check, and reply once. */
    async request(ws: WebSocket, owner: OwnerState, { connectionId, page, nodeId }: AccessRequest): Promise<void> {
      const session = open(ws, owner, connectionId, page, page === "nodeDashboard" ? pageNodeOf(owner, connectionId, nodeId) : undefined)
      const before = session.sent
      await check(session)
      // A changed state was sent by the check. Else the request still gets one reply.
      if (session.sent === before) send(session)
    },

    /** `collectorAccessReleased`. */
    release(ws: WebSocket, { connectionId, page, nodeId }: { connectionId: string; page: string; nodeId?: string }) {
      const map = bySocket.get(ws)
      for (const key of [sessionKey(connectionId, page, nodeId), sessionKey(connectionId, page, undefined)]) {
        const session = map?.get(key)
        if (session) end(session)
      }
    },

    /** The socket closed. */
    releaseSocket(ws: WebSocket) {
      for (const session of [...(bySocket.get(ws)?.values() ?? [])]) end(session)
    },

    /** The connection of `owner` was torn down. */
    releaseConnection(owner: OwnerState, connectionId: string) {
      for (const session of [...live]) {
        if (session.owner.ownerKey === owner.ownerKey && session.connectionId === connectionId) end(session)
      }
    },

    /**
     * The access of one feature for a data action. With no session, it opens
     * one and checks first. During a check, it waits for the result.
     * `immediate` reads the current state with no wait.
     */
    async featureAccess(
      ws: WebSocket,
      owner: OwnerState,
      { connectionId, feature, nodeId, immediate = false }: { connectionId: string; feature: Feature; nodeId?: string; immediate?: boolean },
    ): Promise<FeatureAccess & { allowed: boolean }> {
      const page = pageOfFeature(feature)
      const session = open(ws, owner, connectionId, page, page === "nodeDashboard" ? pageNodeOf(owner, connectionId, nodeId) : undefined)
      if (!immediate) {
        // A session with no result, or one that waits for its collector, checks now.
        if (!session.features || Object.values(session.features).some((f) => f.state === "not-ready")) await check(session)
        else if (session.running) await session.running
      }
      const access = session.features?.[feature] ?? { state: "not-verified" as const }
      return { ...access, allowed: access.state === "allowed" }
    },

    /**
     * The topology of a collector changed. A cluster-wide session with a
     * collected node that its last check did not cover becomes `not-verified`
     * at once and checks again. A node page checks again only when its own
     * node was missing and is now collected.
     */
    async onCollectorTopology(name: string): Promise<void> {
      const handle = deps.collector(name)
      if (!handle) return
      const collected = new Set(collectorNodes(handle).map((n) => n.nodeId))
      const pending: Promise<void>[] = []
      for (const session of [...live]) {
        if (entryOf(session.owner, session.connectionId)?.collectorName !== name || !session.features) continue
        if (isNodePage(session)) {
          const node = collectorNodeOf(session, handle)
          if (node && !session.checkedNodes.has(node.nodeId)) pending.push(check(session, { fresh: true }))
          continue
        }
        if ([...collected].some((id) => !session.checkedNodes.has(id))) {
          setFeatures(session, Object.fromEntries(Object.entries(session.features).map(([f, a]) => [
            f, a.state === "allowed" ? { state: "not-verified" as const } : a,
          ])) as Record<Feature, FeatureAccess>)
          pending.push(check(session, { fresh: true }))
        }
      }
      await Promise.all(pending)
    },

    /**
     * The sockets whose session of a connection of `collectorName` allows
     * `feature`, for pushes: one entry for each socket and connection.
     */
    allowedTargets(collectorName: string, feature: Feature): Array<{ ws: WebSocket; owner: OwnerState; connectionId: string }> {
      const seen = new Map<WebSocket, Set<string>>()
      const out: Array<{ ws: WebSocket; owner: OwnerState; connectionId: string }> = []
      for (const session of live) {
        if (session.features?.[feature]?.state !== "allowed") continue
        if (entryOf(session.owner, session.connectionId)?.collectorName !== collectorName) continue
        const key = `${session.owner.ownerKey}|${session.connectionId}`
        const ofSocket = seen.get(session.ws) ?? new Set<string>()
        if (ofSocket.has(key)) continue
        ofSocket.add(key)
        seen.set(session.ws, ofSocket)
        out.push({ ws: session.ws, owner: session.owner, connectionId: session.connectionId })
      }
      return out
    },
  }
}

export type AccessSessions = ReturnType<typeof createAccessSessions>

/** The recheck interval from the env, with the default and the minimum. */
export const recheckMsFromEnv = (env: NodeJS.ProcessEnv = process.env): number => {
  const value = Number(env[ACCESS_RECHECK_ENV])
  return Number.isFinite(value) && value > 0 ? Math.max(MIN_RECHECK_MS, value) : DEFAULT_RECHECK_MS
}
