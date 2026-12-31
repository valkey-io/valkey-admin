import type { NavigateFunction, Params, Location } from "react-router"

// the path user refreshed from
const refreshPath = window.location.hash.replace(/^#/, "").split("?")[0]

const history = {
  location: null as unknown as Location,
  navigate: null as unknown as NavigateFunction,
  params: null as unknown as Readonly<Params<string>>,
  refreshedFrom: (refreshPath.startsWith("/") ? refreshPath : null) as string | null,
}

export const wasRefreshedFrom = (connectionId: string): boolean => {
  if (history.refreshedFrom === null) return false

  const segments = history.refreshedFrom.split("/")
  return segments.includes(connectionId) &&
    !history.refreshedFrom.endsWith("/valkey-reconnect")
}

/**
 * True when `path` is a route with a cluster segment, `/:clusterId/:id/...`,
 * and `id` is its connection id.
 */
export const clusterRouteConnection = (path: string): string | undefined => {
  const [, first, second, third] = path.split("/")
  return first && second && third ? second : undefined
}

/**
 * The route `path` with the cluster id from the connect reply. A restored
 * route keeps the cluster id of the page that saved it, and the server can
 * give the cluster another id on the next connect. A route of another
 * connection, a route with no cluster segment, or a reply with no cluster id
 * keeps `path` as it is.
 */
export const withClusterId = (path: string, connectionId: string, clusterId: string | undefined): string => {
  if (!clusterId || clusterRouteConnection(path) !== connectionId) return path
  const [, , ...rest] = path.split("/")
  return ["", clusterId, ...rest].join("/")
}

export default history
