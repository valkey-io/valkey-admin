import { profileKeyOf, type ClientProfile } from "./client-profile"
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
 * The separator before the profile key in an owner key and a record scope.
 * The identity uses `~`, the endpoint uses `@` and `:`, and compound keys
 * such as `scopedId` join an owner key to another id with `|`. A normalized
 * host, a port and a hex profile key never contain `#`.
 */
export const PROFILE_KEY_SEPARATOR = "#"

/**
 * Owner key: one Valkey user on one Valkey deployment with one client profile,
 * `<identity>@<host>:<port>#<profileKey>`. The endpoint is from
 * `normalizeEndpoint`, and the profile key is from `profileKeyOf`.
 *
 * Every piece of server state that holds a client is keyed by this value. The endpoint is the one the AUTH probe just
 * succeeded against, so an owner state can hold only resources that this
 * identity proved access to on this deployment. A user who authenticates as
 * `alice` against their own server never reaches `alice`'s state for another
 * server, whatever connectionId or clusterId they send. A connect never gets a
 * client that was made with other client settings, for example without TLS
 * certificate verification. The key is not secret and never grants access by
 * itself: every connect runs a fresh AUTH.
 *
 * For a cluster, the endpoint is the seed of the connection. A connection
 * through another seed gets its own owner, and shares only the cluster's
 * topology through the cluster record (`cluster-records.ts`).
 */
export const ownerOf = (details: IdentityDetails, endpoint: Endpoint, profile: ClientProfile): string =>
  `${identityOf(details)}@${endpoint.host}:${endpoint.port}${PROFILE_KEY_SEPARATOR}${profileKeyOf(profile)}`

type OwnerKeyParts = { identity: string; seed: Endpoint | undefined; profileKey: string | undefined }

/**
 * The parts of a raw owner key, for test fixtures. The profile key starts after
 * the last `PROFILE_KEY_SEPARATOR`, the identity ends at the last `@` before
 * it, and the host ends at the last `:` after that. A key with no separator
 * has no profile key.
 */
const splitOwnerKey = (ownerKey: string): OwnerKeyParts => {
  const separator = ownerKey.lastIndexOf(PROFILE_KEY_SEPARATOR)
  const profileKey = separator < 0 ? undefined : ownerKey.slice(separator + PROFILE_KEY_SEPARATOR.length)
  const endpointKey = separator < 0 ? ownerKey : ownerKey.slice(0, separator)
  const at = endpointKey.lastIndexOf("@")
  const colon = endpointKey.lastIndexOf(":")
  if (at < 0 || colon < at) return { identity: endpointKey, seed: undefined, profileKey }
  const port = Number(endpointKey.slice(colon + 1))
  if (!Number.isInteger(port)) return { identity: endpointKey, seed: undefined, profileKey }
  return { identity: endpointKey.slice(0, at), seed: { host: endpointKey.slice(at + 1, colon), port }, profileKey }
}

/**
 * The scope of the cluster records of an owner: `<identity>#<profileKey>`, or
 * the identity alone when the owner has no profile key (test fixtures).
 * A record shares a topology between its members, and the topology comes from
 * the client of one member. So only connections with the same client profile
 * share a record: a connection that verifies certificates never shows a
 * topology that a connection without verification read.
 */
export const recordScopeOf = (identity: string, profileKey: string | undefined): string =>
  profileKey === undefined ? identity : `${identity}${PROFILE_KEY_SEPARATOR}${profileKey}`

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
  /**
   * The address the client connects to (`clientAddressOf`): the IP address
   * that the AUTH probe proved, or the host name for verified TLS. A connect
   * reuses the client only when it selects the same address, so with verified
   * TLS the reuse depends on the host name and the certificate check, not on
   * the IP address. Undefined only in test fixtures.
   */
  address?: { host: string; port: number }
}

/** All server state that belongs to one owner: one Valkey user on one deployment with one client profile. */
export type OwnerState = {
  ownerKey: string
  /** The identity part of the key (`identityOf`). */
  identity: string
  /** The profile key part of the key (`profileKeyOf`). Undefined only in test fixtures. */
  profileKey: string | undefined
  /** The scope of the owner's cluster records (`recordScopeOf`). */
  recordScope: string
  /** The endpoint this owner authenticated against. For a cluster owner it is the seed node. */
  seed: Endpoint | undefined
  clients: Map<string, ClientEntry>
  connectInFlight: Map<string, Promise<GlideClient | GlideClusterClient | undefined>>
}

/**
 * `parts` defaults to the parts of `ownerKey` (`splitOwnerKey`). Production
 * callers pass them; the defaults keep test fixtures short.
 */
export const createOwnerState = (
  ownerKey: string,
  { identity, seed, profileKey }: OwnerKeyParts = splitOwnerKey(ownerKey),
): OwnerState => ({
  ownerKey,
  identity,
  profileKey,
  recordScope: recordScopeOf(identity, profileKey),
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
export function getOwnerState(details: IdentityDetails, seed: Endpoint, profile: ClientProfile): OwnerState
/** Test form: by raw owner key. Identity, seed and profile key are read from the key. */
export function getOwnerState(ownerKey: string): OwnerState
export function getOwnerState(detailsOrKey: IdentityDetails | string, seed?: Endpoint, profile?: ClientProfile): OwnerState {
  const ownerKey = typeof detailsOrKey === "string" ? detailsOrKey : ownerOf(detailsOrKey, seed!, profile!)
  let state = findOwnerState(ownerKey)
  if (!state) {
    state = typeof detailsOrKey === "string"
      ? createOwnerState(ownerKey)
      : createOwnerState(ownerKey, { identity: identityOf(detailsOrKey), seed, profileKey: profileKeyOf(profile!) })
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
