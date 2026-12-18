import type { GlideClient, GlideClusterClient } from "@valkey/valkey-glide"
import type { Endpoint } from "valkey-common"
import type { ConnectionDetails } from "./actions/connection"

export type IdentityDetails = Pick<ConnectionDetails,
  "authType" | "username" | "password" | "awsRegion" | "awsReplicationGroupId">

/**
 * Identity: the Valkey user a connection authenticates as, without the server.
 *
 * - password: `password~<username>`. Without a password Glide sends no
 *   credentials and the connection runs as `default`, whatever username the
 *   user typed, so the identity is `default` too.
 * - ElastiCache IAM: `iam~<region>~<replicationGroupId>~<username>`.
 * - GCP IAM: `gcp-iam~default` (the only user GCP IAM supports).
 */
export const identityOf = (details: IdentityDetails): string => {
  if (details.authType === "iam") {
    return ["iam", details.awsRegion ?? "", details.awsReplicationGroupId ?? "", details.username ?? ""].join("~")
  }
  if (details.authType === "gcp-iam") return "gcp-iam~default"
  const username = details.password && details.username ? details.username : "default"
  return `password~${username}`
}

/**
 * Owner key: one Valkey user on one Valkey deployment,
 * `<identity>@<host>:<port>` with the endpoint from `normalizeEndpoint`.
 *
 * Every piece of server state that holds a client is keyed by this value. The endpoint is the one the AUTH probe just
 * succeeded against, so an owner state can hold only resources that this
 * identity proved access to on this deployment. A user who authenticates as
 * `alice` against their own server never reaches `alice`'s state for another
 * server, whatever connectionId or clusterId they send. The key is not secret
 * and never grants access by itself: every connect runs a fresh AUTH.
 *
 * For a cluster, the endpoint is the seed of the connection. A connection
 * through another seed gets its own owner, and shares only the cluster's
 * topology through the cluster record (`cluster-records.ts`).
 */
export const ownerOf = (details: IdentityDetails, endpoint: Endpoint): string =>
  `${identityOf(details)}@${endpoint.host}:${endpoint.port}`

const splitOwnerKey = (ownerKey: string): { identity: string; seed: Endpoint | undefined } => {
  const at = ownerKey.lastIndexOf("@")
  const colon = ownerKey.lastIndexOf(":")
  if (at < 0 || colon < at) return { identity: ownerKey, seed: undefined }
  const port = Number(ownerKey.slice(colon + 1))
  if (!Number.isInteger(port)) return { identity: ownerKey, seed: undefined }
  return { identity: ownerKey.slice(0, at), seed: { host: ownerKey.slice(at + 1, colon), port } }
}

/**
 * The Valkey user that the nodes report in `CLIENT LIST` for a connection:
 * the user name with a password, `default` with no password, the
 * user name for ElastiCache IAM, and `default` for GCP IAM.
 */
export const valkeyUserOf = (details: IdentityDetails): string => {
  if (details.authType === "iam") return details.username ?? ""
  if (details.authType === "gcp-iam") return "default"
  return details.password && details.username ? details.username : "default"
}

export type ClientEntry = {
  client: GlideClient | GlideClusterClient
  clusterId?: string
  /** The nonce client name of the user client (`mintClientName`). Never sent to a browser or a log. */
  clientName?: string
  /** The configured collector that bound this connection at connect, if any. */
  collectorName?: string
  /** The Valkey user that the nodes report for this connection (`valkeyUserOf`). */
  valkeyUser?: string
  /** The database of the client. Unset means 0. The key gate of the access check reads it. */
  db?: number
}

/** All server state that belongs to one owner: one Valkey user on one deployment. */
export type OwnerState = {
  ownerKey: string
  /** The identity part of the key (`identityOf`). Cluster records are kept by it. */
  identity: string
  /** The endpoint this owner authenticated against. For a cluster owner it is the seed node. */
  seed: Endpoint | undefined
  clients: Map<string, ClientEntry>
  connectInFlight: Map<string, Promise<GlideClient | GlideClusterClient | undefined>>
}

/**
 * `identity` and `seed` default to the parts of `ownerKey` split at the last
 * `@`, or to the whole key with no seed when there is none. Production callers
 * pass them; the defaults keep test fixtures short.
 */
export const createOwnerState = (
  ownerKey: string,
  identity: string = splitOwnerKey(ownerKey).identity,
  seed: Endpoint | undefined = splitOwnerKey(ownerKey).seed,
): OwnerState => ({
  ownerKey,
  identity,
  seed,
  clients: new Map(),
  connectInFlight: new Map(),
})

const owners = new Map<string, OwnerState>()

/**
 * The owner's state if it exists. Does not create one: use this for any
 * request whose credentials Valkey has not accepted yet.
 */
export const findOwnerState = (ownerKey: string): OwnerState | undefined => owners.get(ownerKey)

/**
 * The owner's state, created on first use. Call it only after Valkey accepted
 * the owner's credentials, so unauthenticated requests cannot add entries.
 */
export function getOwnerState(details: IdentityDetails, seed: Endpoint): OwnerState
/** Test form: by raw owner key. Identity and seed are read from the key. */
export function getOwnerState(ownerKey: string): OwnerState
export function getOwnerState(detailsOrKey: IdentityDetails | string, seed?: Endpoint): OwnerState {
  const ownerKey = typeof detailsOrKey === "string" ? detailsOrKey : ownerOf(detailsOrKey, seed!)
  let state = findOwnerState(ownerKey)
  if (!state) {
    state = typeof detailsOrKey === "string"
      ? createOwnerState(ownerKey)
      : createOwnerState(ownerKey, identityOf(detailsOrKey), seed)
    owners.set(ownerKey, state)
  }
  return state
}

/** Remove an owner's entry when the owner has no client and no connect in progress. */
export const removeOwnerStateIfUnused = (state: OwnerState): boolean => {
  if (owners.get(state.ownerKey) !== state) return false
  const unused = state.clients.size === 0 && state.connectInFlight.size === 0
  if (unused) owners.delete(state.ownerKey)
  return unused
}

/** Every owner state. */
export const allOwnerStates = (): OwnerState[] => [...owners.values()]
