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
