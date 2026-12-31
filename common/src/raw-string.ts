// Raw mode shows a string value with valkey-cli style escapes, so line endings and control characters are visible.

import { DOUBLE_QUOTE_ESCAPES, isHexDigit } from "./command-restrictions"

export type LineBreakStyle = "\n" | "\r\n" | "\r"

const ESCAPE_TO_BYTE: Record<string, number> = { ...DOUBLE_QUOTE_ESCAPES, "\\": 0x5c, "\"": 0x22 }
const BYTE_TO_ESCAPE: Record<number, string> = { 0x0a: "\\n", 0x0d: "\\r", 0x09: "\\t", 0x08: "\\b", 0x07: "\\a", 0x5c: "\\\\" }

const encoder = new TextEncoder()
const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

/** Returns true if `code` is an invisible ASCII control (excluding \t, \n, \r) or invisible Unicode formatting char. */
export function isHiddenCharacterCode(code: number): boolean {
  if ((code >= 0x00 && code <= 0x08) || code === 0x0b || code === 0x0c || (code >= 0x0e && code <= 0x1f) || code === 0x7f) {
    return true
  }
  return (
    code === 0x00ad ||
    code === 0x034f ||
    code === 0x061c ||
    code === 0x180e ||
    // Hangul fillers, which render blank.
    code === 0x115f ||
    code === 0x1160 ||
    code === 0x3164 ||
    code === 0xffa0 ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x2064) ||
    (code >= 0x2066 && code <= 0x206f) ||
    code === 0xfeff ||
    // Tag characters, which can hide whole strings of invisible text.
    (code >= 0xe0000 && code <= 0xe007f)
  )
}

/** Returns true when `value` contains ASCII control chars (except \t/\n/\r) or invisible Unicode characters. */
export function hasHiddenCharacters(value: string): boolean {
  for (const c of value) {
    const code = c.codePointAt(0)!
    if (isHiddenCharacterCode(code)) return true
  }
  return false
}

/** Escapes `\`, ASCII control characters, and invisible Unicode characters; all other text is kept as-is. */
export function encodeRawString(value: string): string {
  let out = ""
  for (const c of value) {
    const code = c.codePointAt(0)!
    if (code in BYTE_TO_ESCAPE) out += BYTE_TO_ESCAPE[code]
    else if (code < 0x20 || code === 0x7f) out += "\\x" + code.toString(16).padStart(2, "0")
    else if (isHiddenCharacterCode(code)) out += `\\u{${code.toString(16)}}`
    else out += c
  }
  return out
}

/**
 * Escapes text inserted into raw text after `before`. Backslashes are kept as typed escapes and control or hidden
 * characters are escaped. A backslash directly before such a character can't start an escape, so it's made literal;
 * this includes an unpaired backslash at the end of `before`.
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
    const code = c.codePointAt(0)!
    if (code < 0x20 || code === 0x7f || isHiddenCharacterCode(code)) {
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
    } else if (next === "u" && text[i + 2] === "{") {
      const closeIdx = text.indexOf("}", i + 3)
      const hex = closeIdx === -1 ? "" : text.slice(i + 3, closeIdx)
      if (!hex || hex.length > 6 || !/^[0-9a-fA-F]+$/.test(hex)) {
        return { ok: false, error: "\\u{...} must contain 1 to 6 hex digits", index: i }
      }
      const cp = parseInt(hex, 16)
      if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
        return { ok: false, error: "Invalid Unicode code point in \\u{...}", index: i }
      }
      for (const b of encoder.encode(String.fromCodePoint(cp))) bytes.push(b)
      i = closeIdx + 1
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
