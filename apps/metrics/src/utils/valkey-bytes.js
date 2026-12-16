/**
 * Keys and text from a Valkey reply that uses `Decoder.Bytes`. A key is a
 * byte string, so it can hold bytes that are not valid UTF-8.
 */

const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

/**
 * The key to send back to Valkey: a string when the bytes are valid UTF-8,
 * so the reply shape stays the same as before, or the `Buffer` itself.
 */
export const toValkeyKey = (bytes) => {
  try {
    return utf8Decoder.decode(bytes)
  } catch {
    return bytes
  }
}

/**
 * The display name of a key. A string stays as it is. A `Buffer` that is not
 * valid UTF-8 shows printable ASCII as it is and every other byte as `\xHH`,
 * the same rule as the key browser (`apps/server/src/keys-browser.ts`).
 */
export const toDisplayKey = (key) => {
  if (key == null) return ""
  if (typeof key === "string") return key
  const text = toValkeyKey(key)
  if (typeof text === "string") return text
  return key.reduce((out, byte) =>
    out + (byte >= 0x20 && byte <= 0x7e ? String.fromCharCode(byte) : `\\x${byte.toString(16).padStart(2, "0")}`), "")
}

/** Display text of one value of a `Decoder.Bytes` reply: a `Buffer`, a number or a string. */
export const toDisplayText = (value) =>
  Buffer.isBuffer(value) ? toDisplayKey(value) : String(value)
