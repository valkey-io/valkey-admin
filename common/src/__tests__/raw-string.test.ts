import { describe, it } from "node:test"
import assert from "node:assert"
import { decodeRawString, detectLineBreakStyle, encodeRawString, escapeRawInsertion, hasHiddenCharacters } from "../raw-string"

// Runs check on every case and reports all failing cases together.
const expectAll = <T>(cases: T[], check: (testCase: T) => void) => {
  const failures: string[] = []
  for (const testCase of cases) {
    try {
      check(testCase)
    } catch (err) {
      failures.push(`${JSON.stringify(testCase)}: ${(err as Error).message}`)
    }
  }
  assert.deepStrictEqual(failures, [])
}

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
    it("round-trips line breaks, control characters, literal escapes and non-ASCII text", () => {
      expectAll(values, (value) => assert.strictEqual(decoded(encodeRawString(value)), value))
    })

    it("round-trips every ASCII character", () => {
      const ascii = Array.from({ length: 128 }, (_, i) => String.fromCharCode(i)).join("")
      assert.strictEqual(decoded(encodeRawString(ascii)), ascii)
    })
  })

  describe("hasHiddenCharacters", () => {
    it("flags Hangul filler characters, which render blank", () => {
      assert.strictEqual(hasHiddenCharacters("a\u3164b"), true)
      assert.strictEqual(encodeRawString("a\u115Fb\u1160c\uFFA0d"), "a\\u{115f}b\\u{1160}c\\u{ffa0}d")
      assert.strictEqual(decoded(encodeRawString("a\u3164b")), "a\u3164b")
      assert.strictEqual(escapeRawInsertion("a\\", "\u3164"), "\\\\u{3164}")
      assert.strictEqual(hasHiddenCharacters("한국어 😀 👍🏽"), false)
    })
  })

  describe("escapeRawInsertion", () => {
    // [before, inserted text, expected insertion, expected decoded before + insertion]
    const cases: [string, string, string, string][] = [
      ["", "plain text", "plain text", "plain text"],
      ["", "café 😀", "café 😀", "café 😀"],
      ["", "\x1b[0m", "\\x1b[0m", "\x1b[0m"],
      ["", "a\r\nb\nc\rd", "a\\r\\nb\\nc\\rd", "a\r\nb\nc\rd"],
      // Escapes in the inserted text are kept as escapes.
      ["", "\\n", "\\n", "\n"],
      ["", "\\x41", "\\x41", "A"],
      ["", "\\\\", "\\\\", "\\"],
      ["", "C:\\\\temp", "C:\\\\temp", "C:\\temp"],
      // A backslash before a control character in the inserted text is literal.
      ["", "\\\n", "\\\\\\n", "\\\n"],
      ["", "\\\\\n", "\\\\\\n", "\\\n"],
      ["", "\\\\\\\n", "\\\\\\\\\\n", "\\\\\n"],
      ["", "a\\\nb\\\tc", "a\\\\\\nb\\\\\\tc", "a\\\nb\\\tc"],
      // An unpaired backslash before the caret is made literal when a control character follows.
      ["abc\\", "\n", "\\\\n", "abc\\\n"],
      ["abc\\", "\r\n", "\\\\r\\n", "abc\\\r\n"],
      ["abc\\", "\t", "\\\\t", "abc\\\t"],
      ["abc\\\\", "\n", "\\n", "abc\\\n"],
      ["abc\\\\\\", "\n", "\\\\n", "abc\\\\\n"],
      // An inserted backslash pairs with the caret's unpaired one.
      ["abc\\", "\\\n", "\\\\n", "abc\\\n"],
      // Text that doesn't start with a control character isn't changed.
      ["abc\\", "n", "n", "abc\n"],
      ["abc\\", "x41", "x41", "abcA"],
      // The run only counts backslashes directly before the caret.
      ["a\\nb", "\n", "\\n", "a\nb\n"],
      ["a\\\\b", "\n", "\\n", "a\\b\n"],
    ]
    for (const [before, text, insertion, value] of cases) {
      it(`inserts ${JSON.stringify(text)} after ${JSON.stringify(before)}`, () => {
        assert.strictEqual(escapeRawInsertion(before, text), insertion)
        assert.strictEqual(decoded(before + insertion), value)
      })
    }

    it("splits an escape when inserting a line break inside it, keeping the line break", () => {
      // The caret sits between the backslash and the n of "\n".
      const insertion = escapeRawInsertion("a\\", "\r\n")
      assert.strictEqual(decoded("a\\" + insertion + "n"), "a\\\r\nn")
    })

    // Every inserted line break and control character must survive, whatever backslashes come before it.
    const befores = ["", "a", "\\\\", "a\\", "a\\\\", "a\\\\\\", "\\n", "\\x41"]
    const controls = ["\n", "\r\n", "\r", "\t", "\0", "\x01", "\x1f", "\x7f"]
    const prefixes = ["", "\\", "\\\\", "\\\\\\", "y", "y\\", "\\n"]
    it("keeps every inserted control character after any run of backslashes", () => {
      const combinations: [string, string, string][] = []
      for (const before of befores) {
        const unpaired = (before.length - before.replace(/\\+$/, "").length) % 2 === 1
        for (const prefix of prefixes) {
          // After an unpaired backslash, a typed letter is the user's own escape, which may be invalid.
          if (unpaired && /^[^\\]/.test(prefix)) continue
          for (const control of controls) combinations.push([before, prefix + control, control])
        }
      }
      expectAll(combinations, ([before, text, control]) => {
        assert.ok(decoded(before + escapeRawInsertion(before, text)).endsWith(control))
      })
    })

    it("never adds anything to text without control characters", () => {
      for (const before of befores) {
        for (const text of ["", "x", "\\", "\\n", "\\\\", "caf\\xc3\\xa9", "😀"]) {
          assert.strictEqual(escapeRawInsertion(before, text), text)
        }
      }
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

  describe("hidden Unicode and control characters", () => {
    it("escapes invisible Unicode characters as \\u{...} and round-trips them", () => {
      const value = "\uFEFFcsv,header\u200Btail\u200D\u2060"
      const encoded = encodeRawString(value)
      assert.strictEqual(encoded, "\\u{feff}csv,header\\u{200b}tail\\u{200d}\\u{2060}")
      assert.strictEqual(decoded(encoded), value)
    })

    it("decodes \\u{...} escapes with 1 to 6 hex digits, including uppercase", () => {
      assert.strictEqual(decoded("\\u{0}"), "\0")
      assert.strictEqual(decoded("\\u{FEFF}hi"), "\uFEFFhi")
      assert.strictEqual(decoded("\\u{1F600}"), "😀")
      assert.strictEqual(decoded("\\u{10ffff}"), "\u{10ffff}")
    })

    it("rejects invalid \\u{...} escapes with the error and index", () => {
      for (const [bad, error] of [
        ["a\\u{}", /1 to 6 hex digits/],
        ["a\\u{1234567}", /1 to 6 hex digits/],
        ["a\\u{zz}", /1 to 6 hex digits/],
        ["a\\u{110000}", /Invalid Unicode code point/],
        ["a\\u{d800}", /Invalid Unicode code point/],
        ["a\\u{dfff}", /Invalid Unicode code point/],
      ] as const) {
        const result = decodeRawString(bad)
        assert.ok(!result.ok, bad)
        assert.match(result.error, error, bad)
        assert.strictEqual(result.index, 1, bad)
      }
    })

    it("escapes a pasted ZWSP after an odd backslash run so the backslash stays literal", () => {
      // The unpaired backslash before the caret can't start an escape for the ZWSP,
      // so it is made literal and the ZWSP gets its own \u{...} escape.
      const insertion = escapeRawInsertion("abc\\", "\u200B")
      assert.strictEqual(insertion, "\\\\u{200b}")
      assert.strictEqual(decoded("abc\\" + insertion), "abc\\\u200B")

      // After an even run the backslashes already pair up, so no extra one is added.
      assert.strictEqual(escapeRawInsertion("abc\\\\", "\u200B"), "\\u{200b}")
      assert.strictEqual(decoded("abc\\\\" + escapeRawInsertion("abc\\\\", "\u200B")), "abc\\\u200B")
      assert.strictEqual(escapeRawInsertion("", "\u200B"), "\\u{200b}")
      // A pasted backslash directly before a ZWSP is literal too.
      assert.strictEqual(decoded(escapeRawInsertion("", "\\\u200B")), "\\\u200B")
    })

    it("escapes tag characters, which can hide invisible text", () => {
      const value = "hi\u{e0001}\u{e0068}\u{e0069}\u{e007f}"
      assert.strictEqual(hasHiddenCharacters(value), true)
      assert.strictEqual(encodeRawString(value), "hi\\u{e0001}\\u{e0068}\\u{e0069}\\u{e007f}")
      assert.strictEqual(decoded(encodeRawString(value)), value)
      assert.strictEqual(escapeRawInsertion("a\\", "\u{e0068}"), "\\\\u{e0068}")
    })

    it("detects hidden ASCII control and invisible Unicode characters", () => {
      assert.strictEqual(hasHiddenCharacters("plain\t\r\n text 😀"), false)
      assert.strictEqual(hasHiddenCharacters("before\x00after"), true)
      assert.strictEqual(hasHiddenCharacters("a\x7fb"), true)
      assert.strictEqual(hasHiddenCharacters("\uFEFFcsv"), true)
      assert.strictEqual(hasHiddenCharacters("a\u200Bb"), true)
    })
  })
})
