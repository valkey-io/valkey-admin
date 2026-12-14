/**
 * Read the fields of an `ACL GETUSER` reply that the key gate needs.
 *
 * The reply also holds `passwords`, the SHA-256 hashes of the user's
 * passwords. Only `keys`, `databases` and the key rules of the selectors are
 * kept. The reply is not stored, logged or returned.
 *
 * Glide returns the reply as a list of `{ key, value }`, so the fields go
 * through a `Map` and no name from the reply becomes an object key.
 *
 * @returns {{ keys: string[], databases: string, selectors: string[] } | null}
 *   `null` when the user does not exist on the node.
 */
export const readGetUser = (reply) => {
  if (reply === null || reply === undefined) return null
  const fields = toFields(reply)
  const keys = String(fields.get("keys") ?? "").split(" ").filter(Boolean)
  // Valkey before 9.0 has no database rules, so every database is allowed.
  const databases = fields.has("databases") ? String(fields.get("databases")) : "alldbs"
  const selectors = Array.isArray(fields.get("selectors"))
    ? fields.get("selectors").map((selector) => String(toFields(selector).get("keys") ?? ""))
    : []
  return { keys, databases, selectors }
}

const toFields = (raw) => {
  if (Array.isArray(raw)) {
    return new Map(raw.filter((entry) => entry && typeof entry === "object" && "key" in entry).map(({ key, value }) => [String(key), value]))
  }
  if (raw && typeof raw === "object") return new Map(Object.entries(raw))
  return new Map()
}

/** `ACL GETUSER` gives every all-keys read rule as `~*`, except `%R~*`. `%RW~*` is accepted too. */
const ALL_KEYS_READ = /^(~\*|%(?=[RW]*R)[RW]+~\*)$/

export const canReadAllKeys = ({ keys }) => keys.some((rule) => ALL_KEYS_READ.test(rule))

/** Whether the database rule allows database `db`, or every database when `db` is "all". */
export const allowsDatabase = ({ databases }, db) => {
  if (databases === "alldbs") return true
  if (db === "all") return false
  const match = /^db=([0-9,]+)$/.exec(databases)
  return match !== null && match[1].split(",").map(Number).includes(db)
}
