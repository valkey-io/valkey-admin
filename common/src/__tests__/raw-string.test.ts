import { describe, it } from "node:test"
import assert from "node:assert"
import { decodeRawString, detectLineBreakStyle, encodeRawString } from "../raw-string"

const decoded = (text: string): string => {
  const result = decodeRawString(text)
  assert.ok(result.ok, `expected ${JSON.stringify(text)} to decode`)
  return result.value
}

describe("raw string", () => {
  describe("encodeRawString", () => {
    it("escapes line breaks, tabs and backslashes", () => {
      assert.strictEqual(encodeRawString("a\r\nb\nc\rd\te\\f"), "a\\r\\nb\\nc\\rd\\te\\\\f")
    })

    it("escapes other control characters as \\xHH", () => {
      assert.strictEqual(encodeRawString("a\0b\x1bc\x7f"), "a\\x00b\\x1bc\\x7f")
    })

    it("keeps printable and non-ASCII text", () => {
      assert.strictEqual(encodeRawString("café \"quoted\" 😀"), "café \"quoted\" 😀")
    })
  })

  describe("decodeRawString", () => {
    it("decodes valkey-cli escapes", () => {
      assert.strictEqual(decoded("a\\r\\nb\\tc\\\\d\\\"e\\x41\\a\\b"), "a\r\nb\tc\\d\"eA\x07\x08")
    })

    it("decodes \\xHH sequences that form UTF-8 text", () => {
      assert.strictEqual(decoded("caf\\xc3\\xa9"), "café")
    })

    it("keeps a leading BOM", () => {
      assert.strictEqual(decoded("\\xef\\xbb\\xbfhi"), "\uFEFFhi")
    })

    for (const [text, index] of [["a\\q", 1], ["a\\", 1], ["\\x4", 0], ["\\xzz", 0]] as const) {
      it(`rejects the invalid escape in ${JSON.stringify(text)}`, () => {
        const result = decodeRawString(text)
        assert.ok(!result.ok)
        assert.strictEqual(result.index, index)
      })
    }

    it("rejects real line breaks", () => {
      assert.ok(!decodeRawString("a\nb").ok)
      assert.ok(!decodeRawString("a\rb").ok)
    })

    it("rejects bytes that aren't valid UTF-8", () => {
      const result = decodeRawString("\\xff")
      assert.ok(!result.ok)
      assert.match(result.error, /Binary/)
    })
  })

  describe("round trip", () => {
    const values = [
      "", "plain", "a\r\nb\nc\rd", "line1\nline2\nline3\n10%\r20%", "tab\there", "nul\0byte",
      "\\x41 is literal", "\\\\", "\\r\\n as text", "\uFEFFbom", "emoji 😀 café", "\x01\x02\x1f\x7f",
    ]
    for (const value of values) {
      it(`round-trips ${JSON.stringify(value)}`, () => {
        assert.strictEqual(decoded(encodeRawString(value)), value)
      })
    }

    it("round-trips every ASCII character", () => {
      const ascii = Array.from({ length: 128 }, (_, i) => String.fromCharCode(i)).join("")
      assert.strictEqual(decoded(encodeRawString(ascii)), ascii)
    })
  })

  describe("detectLineBreakStyle", () => {
    it("returns undefined when there are no line breaks", () => {
      assert.strictEqual(detectLineBreakStyle("hello"), undefined)
    })

    it("returns the only style used", () => {
      assert.strictEqual(detectLineBreakStyle("a\nb\nc"), "\n")
      assert.strictEqual(detectLineBreakStyle("a\r\nb\r\nc"), "\r\n")
      assert.strictEqual(detectLineBreakStyle("a\rb\rc"), "\r")
    })

    it("returns mixed for more than one style", () => {
      assert.strictEqual(detectLineBreakStyle("a\r\nb\nc"), "mixed")
      assert.strictEqual(detectLineBreakStyle("a\nb\rc"), "mixed")
    })
  })
})
