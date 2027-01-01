export const TRUST_PROXY_ENV = "VALKEY_ADMIN_TRUST_PROXY"

export type TrustProxySetting = boolean | number | string

/**
 * Parses `VALKEY_ADMIN_TRUST_PROXY` into a value accepted by Express `app.set("trust proxy", ...)`.
 * Defaults to `false` when unset or empty.
 */
export function resolveTrustProxy(raw: string | undefined): TrustProxySetting {
  const trimmed = raw?.trim()
  if (!trimmed) return false
  if (trimmed === "true") return true
  if (trimmed === "false") return false
  if (/^\d+$/.test(trimmed)) return Number(trimmed)
  return trimmed
}
