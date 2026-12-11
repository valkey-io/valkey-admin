/**
 * Decode MONITOR arguments.
 *
 * Valkey writes each MONITOR argument with `sdscatrepr`: printable ASCII as
 * it is, `\\` and `\"` for a backslash and a quote, `\n`, `\r`, `\t`, `\a`,
 * `\b`, and `\xHH` for every other byte. iovalkey splits the line into
 * arguments and turns each `\"` back into `"`, but keeps the other escapes.
 *
 * Known gap: iovalkey splits the line on `" "`, so an argument that contains
 * a quote followed by a space arrives as two wrong arguments. This module
 * cannot repair that.
 */

const SIMPLE_ESCAPES = { n: 0x0a, r: 0x0d, t: 0x09, a: 0x07, b: 0x08, "\\": 0x5c, "\"": 0x22 }
const HEX_BYTE = /^[0-9a-fA-F]{2}$/
const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

/** The bytes of one MONITOR argument, from its iovalkey escaped form. */
export const decodeMonitorArg = (escaped) => {
  const bytes = []
  for (let i = 0; i < escaped.length; i++) {
    const char = escaped[i]
    if (char === "\\" && i + 1 < escaped.length) {
      const next = escaped[i + 1]
      if (Object.hasOwn(SIMPLE_ESCAPES, next)) {
        bytes.push(SIMPLE_ESCAPES[next])
        i += 1
        continue
      }
      const hex = escaped.slice(i + 2, i + 4)
      if (next === "x" && HEX_BYTE.test(hex)) {
        bytes.push(parseInt(hex, 16))
        i += 3
        continue
      }
    }
    // sdscatrepr writes only ASCII, so this is a printable byte. UTF-8 keeps
    // any other character exact.
    bytes.push(...Buffer.from(char, "utf8"))
  }
  return Buffer.from(bytes)
}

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
