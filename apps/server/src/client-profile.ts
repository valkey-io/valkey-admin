import { createHash } from "node:crypto"
import type { ConnectionDetails } from "./actions/connection"

/**
 * The CA file Glide trusts, if any. Always the operator's `VALKEY_CA_CERT_PATH`.
 * A client-supplied `caCertPath` is ignored: the client must not choose which
 * file on the server's disk becomes a trust root, and for `gcp-iam` this file
 * is what keeps the server's access token from reaching a stranger's host.
 * An empty value counts as missing, hence `||`.
 */
export const serverCaCertPath = (): string | undefined => process.env.VALKEY_CA_CERT_PATH || undefined

/**
 * Every setting that changes how a client talks to Valkey, other than the
 * address, the credentials, the client name and the database. The database is
 * part of the connection id, so it does not need to be here.
 *
 * Two connects share a client only when their profiles are equal. The client
 * factory (`valkey-client.ts`) takes its transport settings only from a
 * profile, so a new setting cannot reach Glide unless it is in the profile,
 * and so in the owner key (`profileKeyOf`).
 *
 * The field names match `AuthProbeOptions`, so the AUTH probe uses the same
 * settings.
 */
export type ClientProfile = {
  useTLS: boolean
  /** Always false without TLS. */
  verifyTlsCertificate: boolean
  /** Set only for TLS with certificate verification. */
  caCertPath?: string
}

/**
 * The profile of a connect. A setting that has no effect is dropped, so
 * connects that make the same client get the same profile: without TLS the
 * verification and the CA file have no effect, and without verification the
 * CA file has no effect.
 *
 * `caCertPath` has no default: a production caller passes
 * `serverCaCertPath()`, so this function never reads the environment, and a
 * test passes the CA file it wants.
 */
export const clientProfileOf = (
  details: Pick<ConnectionDetails, "tls" | "verifyTlsCertificate">,
  caCertPath: string | undefined,
): ClientProfile => {
  const useTLS = details.tls === true
  const verifyTlsCertificate = useTLS && details.verifyTlsCertificate !== false
  return {
    useTLS,
    verifyTlsCertificate,
    ...(verifyTlsCertificate && caCertPath !== undefined && { caCertPath }),
  }
}

const PROFILE_KEY_HEX_LENGTH = 16

/**
 * A short, fixed-length key for a profile: the first 16 hex characters of the
 * SHA-256 of the profile as JSON with sorted field names. A new profile field
 * changes the key with no change here, and the owner key keeps its shape.
 * The key is not secret, and it never grants access by itself.
 */
export const profileKeyOf = (profile: ClientProfile): string => {
  const canonical = JSON.stringify(profile, Object.keys(profile).sort())
  return createHash("sha256").update(canonical).digest("hex").slice(0, PROFILE_KEY_HEX_LENGTH)
}
