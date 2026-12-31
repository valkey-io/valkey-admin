import { GlideClient, GlideClusterClient, NodeDiscoveryMode, type ServerCredentials } from "@valkey/valkey-glide"
import { randomBytes } from "node:crypto"
import { readFileSync, statSync } from "node:fs"
import { APP_VERSION, NONCE_HEX_LENGTH, NONCE_PREFIX, deploymentSuffix } from "valkey-common"
import type { ClientProfile } from "./client-profile"

type Address = {
  host: string
  port: number
}

type ClientOptions = {
  addresses: Address[]
  credentials?: ServerCredentials
  /**
   * The transport settings, from `clientProfileOf`. They come only from a
   * profile, so every setting that changes the client is in the owner key.
   */
  profile: ClientProfile
  databaseId?: number
  /** The client name. A user client gets a nonce from `mintClientName`. */
  clientName?: string
}

/**
 * A nonce client name for a user client: `NONCE_PREFIX` and 24 hex
 * characters (96 random bits), the form of `NONCE_PATTERN` in `valkey-common`.
 * A collector finds it with `CLIENT LIST` to bind the connection (design,
 * Access check step 1). The server never logs it and never sends it to a
 * browser.
 */
export const mintClientName = (): string => `${NONCE_PREFIX}${randomBytes(NONCE_HEX_LENGTH / 2).toString("hex")}`

const clientInfoTag = `valkey-admin-${deploymentSuffix()}:${APP_VERSION}`

// A connection's `caCertPath` can originate from a client-supplied connection
// request, so guard the synchronous read: reject non-regular files (FIFOs or
// devices that would block the event loop) and oversized files before reading.
const MAX_CA_CERT_BYTES = 1024 * 1024

export const readCaCertificate = (caCertPath: string): Buffer => {
  const stats = statSync(caCertPath)
  if (!stats.isFile()) {
    throw new Error(`CA certificate path is not a regular file: ${caCertPath}`)
  }
  if (stats.size > MAX_CA_CERT_BYTES) {
    throw new Error(
      `CA certificate file exceeds ${MAX_CA_CERT_BYTES} bytes (${stats.size}): ${caCertPath}`,
    )
  }
  return readFileSync(caCertPath)
}

// Surface any insecure TLS connection: disabling certificate validation exposes the
// connection to MITM, so it must never happen silently (see #445).
export const warnIfTlsUnverified = (useTLS: boolean, verifyTlsCertificate: boolean): void => {
  if (useTLS && verifyTlsCertificate === false) {
    console.warn(
      "WARNING: TLS certificate validation is DISABLED (insecure: true). "
        + "The connection is vulnerable to man-in-the-middle attacks. "
        + "Set VALKEY_VERIFY_CERT=true (or enable certificate verification) to secure it.",
    )
  }
}

const buildSharedOptions = ({
  addresses,
  credentials,
  profile: { useTLS, verifyTlsCertificate, caCertPath },
  databaseId,
}: Omit<ClientOptions, "clientName">) => {
  warnIfTlsUnverified(useTLS, verifyTlsCertificate)

  // Glide's TLS runs in its Rust core, so a private CA (the profile's
  // `caCertPath`) must be passed via `rootCertificates`; Node's trust store
  // and NODE_EXTRA_CA_CERTS do not apply.
  const tlsAdvancedConfiguration = !useTLS
    ? undefined
    : verifyTlsCertificate === false
      ? { insecure: true }
      : caCertPath
        ? { rootCertificates: readCaCertificate(caCertPath) }
        : undefined

  return {
    addresses,
    credentials,
    useTLS,
    clientInfoTag,
    // Only forward `databaseId` when it's a non-zero integer. Glide issues a
    // `SELECT` on the connection whenever `databaseId` is set, and cluster
    // nodes reject `SELECT` (even `SELECT 0`). DB 0 is the default at the
    // server side, so omitting it here is equivalent for standalone and
    // mandatory for cluster.
    ...(typeof databaseId === "number" && databaseId > 0 && { databaseId }),
    advancedConfiguration: {
      ...(tlsAdvancedConfiguration && { tlsAdvancedConfiguration }),
      connectionTimeout: 30000,
    },
    requestTimeout: 5000,
  }
}

export const createStandaloneValkeyClient = ({
  clientName = "valkey_admin_standalone_client",
  ...options
}: ClientOptions) =>
  GlideClient.createClient({
    ...buildSharedOptions(options),
    clientName,
    nodeDiscoveryMode: NodeDiscoveryMode.Static,
  })

export const createClusterValkeyClient = ({
  clientName = "valkey_admin_cluster_client",
  ...options
}: ClientOptions) =>
  GlideClusterClient.createClient({
    ...buildSharedOptions(options),
    clientName,
  })

export const createOrchestratorValkeyClient = ({
  ...options
}: ClientOptions) =>
  GlideClient.createClient({
    ...buildSharedOptions(options),
    clientName: "valkey_admin_orchestrator_client",
    nodeDiscoveryMode: NodeDiscoveryMode.Static,
  })
