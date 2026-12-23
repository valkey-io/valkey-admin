import type { GlideClient, GlideClusterClient } from "@valkey/valkey-glide"
import type { Endpoint } from "valkey-common"
import type { ConnectionDetails } from "./actions/connection"

export type IdentityDetails = Pick<ConnectionDetails,
  "authType" | "username" | "password" | "awsRegion" | "awsReplicationGroupId">

export type OwnerDetails = IdentityDetails & Pick<ConnectionDetails, "tls" | "verifyTlsCertificate">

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
 * Transport scope for owner and cluster-record isolation:
 * - plaintext (`!details.tls`): empty suffix (keeps `<identity>@<host>:<port>`)
 * - TLS with verification (`details.tls && details.verifyTlsCertificate !== false`): `~tls-verified`
 * - TLS without verification (`details.tls && details.verifyTlsCertificate === false`): `~tls-unverified`
 */
export const tlsScopeOf = (details: Pick<ConnectionDetails, "tls" | "verifyTlsCertificate">): string => {
  if (!details.tls) return ""
  return details.verifyTlsCertificate === false ? "~tls-unverified" : "~tls-verified"
}

/**
 * Owner key: one Valkey user on one Valkey deployment with one TLS verification
 * setting, `<identity>@<host>:<port>[~tls-verified|~tls-unverified]`.
 *
 * Every piece of server state that holds a client is keyed by this value. The endpoint is the one the AUTH probe just
 * succeeded against, so an owner state can hold only resources that this
 * identity proved access to on this deployment under these TLS settings. A user who authenticates as
 * `alice` against their own server never reaches `alice`'s state for another
 * server, and a verified TLS connect never shares a client with an unverified
 * TLS connect, whatever connectionId or clusterId they send. The key is not secret
 * and never grants access by itself: every connect runs a fresh AUTH.
 *
 * For a cluster, the endpoint is the seed of the connection. A connection
 * through another seed gets its own owner, and shares only the cluster's
 * topology through the cluster record (`cluster-records.ts`) for the same TLS
 * transport scope.
 */
export const ownerOf = (details: OwnerDetails, endpoint: Endpoint): string =>
  `${identityOf(details)}@${endpoint.host}:${endpoint.port}${tlsScopeOf(details)}`

const splitOwnerKey = (ownerKey: string): { identity: string; seed: Endpoint | undefined; tlsScope: string } => {
  const at = ownerKey.lastIndexOf("@")
  const colon = ownerKey.lastIndexOf(":")
  if (at < 0 || colon < at) return { identity: ownerKey, seed: undefined, tlsScope: "" }
  const tilde = ownerKey.indexOf("~", colon + 1)
  const port = Number(tilde < 0 ? ownerKey.slice(colon + 1) : ownerKey.slice(colon + 1, tilde))
  if (!Number.isInteger(port)) return { identity: ownerKey, seed: undefined, tlsScope: "" }
  const tlsScope = tilde < 0 ? "" : ownerKey.slice(tilde)
  return { identity: ownerKey.slice(0, at), seed: { host: ownerKey.slice(at + 1, colon), port }, tlsScope }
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
  /** The TLS setting this client was opened with. */
  tls?: boolean
  /** Whether this client verifies TLS certificates. */
  verifyTlsCertificate?: boolean
}

/** All server state that belongs to one owner: one Valkey user on one deployment under one TLS setting. */
export type OwnerState = {
  ownerKey: string
  /** The identity part of the key (`identityOf`). */
  identity: string
  /** The TLS transport scope (`tlsScopeOf`), empty for plaintext. */
  tlsScope: string
  /** The endpoint this owner authenticated against. For a cluster owner it is the seed node. */
  seed: Endpoint | undefined
  clients: Map<string, ClientEntry>
  connectInFlight: Map<string, Promise<GlideClient | GlideClusterClient | undefined>>
}

/** Key used to scope shared cluster records per Valkey user and TLS verification mode. */
export const clusterRecordIdentity = (owner: Pick<OwnerState, "identity" | "tlsScope">): string =>
  `${owner.identity}${owner.tlsScope ?? ""}`

/**
 * `identity`, `seed` and `tlsScope` default to the parts of `ownerKey` split at the last
 * `@` and `:`, or to the whole key with no seed when there is none. Production callers
 * pass them; the defaults keep test fixtures short.
 */
export const createOwnerState = (
  ownerKey: string,
  identity: string = splitOwnerKey(ownerKey).identity,
  seed: Endpoint | undefined = splitOwnerKey(ownerKey).seed,
  tlsScope: string = splitOwnerKey(ownerKey).tlsScope,
): OwnerState => ({
  ownerKey,
  identity,
  tlsScope,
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
export function getOwnerState(details: OwnerDetails, seed: Endpoint): OwnerState
/** Test form: by raw owner key. Identity and seed are read from the key. */
export function getOwnerState(ownerKey: string): OwnerState
export function getOwnerState(detailsOrKey: OwnerDetails | string, seed?: Endpoint): OwnerState {
  const ownerKey = typeof detailsOrKey === "string" ? detailsOrKey : ownerOf(detailsOrKey, seed!)
  let state = findOwnerState(ownerKey)
  if (!state) {
    state = typeof detailsOrKey === "string"
      ? createOwnerState(ownerKey)
      : createOwnerState(ownerKey, identityOf(detailsOrKey), seed, tlsScopeOf(detailsOrKey))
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
