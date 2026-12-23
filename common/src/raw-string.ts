// Raw mode shows a string value with valkey-cli style escapes, so line endings and control characters are visible.

export type LineBreakStyle = "\n" | "\r\n" | "\r"

const ESCAPE_TO_BYTE: Record<string, number> = { n: 0x0a, r: 0x0d, t: 0x09, b: 0x08, a: 0x07, "\\": 0x5c, "\"": 0x22 }
const BYTE_TO_ESCAPE: Record<number, string> = { 0x0a: "\\n", 0x0d: "\\r", 0x09: "\\t", 0x08: "\\b", 0x07: "\\a", 0x5c: "\\\\" }

const encoder = new TextEncoder()
const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
const isHexDigit = (c: string | undefined) => c !== undefined && /^[0-9a-fA-F]$/.test(c)

/** Escapes `\` and ASCII control characters; all other text, including non-ASCII, is kept as-is. */
export function encodeRawString(value: string): string {
  let out = ""
  for (const c of value) {
    const code = c.charCodeAt(0)
    if (code in BYTE_TO_ESCAPE) out += BYTE_TO_ESCAPE[code]
    else if (code < 0x20 || code === 0x7f) out += "\\x" + code.toString(16).padStart(2, "0")
    else out += c
  }
  return out
}

/**
 * Escapes text inserted into raw text after `before`. Backslashes are kept as typed escapes and control characters
 * are escaped. A backslash directly before a control character can't start an escape, so it's made literal; this
 * includes an unpaired backslash at the end of `before`.
 */
export function escapeRawInsertion(before: string, text: string): string {
  let run = 0
  while (run < before.length && before[before.length - 1 - run] === "\\") run++
  let out = ""
  for (const c of text) {
    if (c === "\\") {
      out += c
      run++
      continue
    }
    const code = c.charCodeAt(0)
    if (code < 0x20 || code === 0x7f) {
      if (run % 2 === 1) out += "\\"
      out += encodeRawString(c)
    } else {
      out += c
    }
    run = 0
  }
  return out
}

export type RawDecodeResult =
  | { ok: true, value: string }
  | { ok: false, error: string, index: number }

/** Reverses encodeRawString. Unlike valkey-cli, unknown or incomplete escapes are errors. */
export function decodeRawString(text: string): RawDecodeResult {
  const bytes: number[] = []
  let i = 0
  while (i < text.length) {
    const c = text[i]
    if (c === "\n" || c === "\r") {
      return { ok: false, error: "Line breaks must be written as \\n, \\r\\n or \\r", index: i }
    }
    if (c !== "\\") {
      const code = text.codePointAt(i)!
      const char = String.fromCodePoint(code)
      if (code < 0x80) bytes.push(code)
      else for (const b of encoder.encode(char)) bytes.push(b)
      i += char.length
      continue
    }
    const next = text[i + 1]
    if (next === "x") {
      if (!isHexDigit(text[i + 2]) || !isHexDigit(text[i + 3])) {
        return { ok: false, error: "\\x must be followed by two hex digits", index: i }
      }
      bytes.push(parseInt(text.slice(i + 2, i + 4), 16))
      i += 4
    } else if (next !== undefined && next in ESCAPE_TO_BYTE) {
      bytes.push(ESCAPE_TO_BYTE[next])
      i += 2
    } else {
      const shown = next === undefined ? "\\" : `\\${next}`
      return { ok: false, error: `Invalid escape "${shown}". Write a backslash as \\\\`, index: i }
    }
  }
  try {
    return { ok: true, value: strictUtf8.decode(Uint8Array.from(bytes)) }
  } catch {
    return { ok: false, error: "Binary bytes aren't supported yet", index: 0 }
  }
}

/** Returns the value's only line break style, "mixed" if it has more than one, or undefined if it has none. */
export function detectLineBreakStyle(value: string): LineBreakStyle | "mixed" | undefined {
  const styles = new Set(value.match(/\r\n|\r|\n/g))
  if (styles.size > 1) return "mixed"
  return styles.values().next().value as LineBreakStyle | undefined
}
