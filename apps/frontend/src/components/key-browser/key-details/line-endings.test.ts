import { describe, expect, it } from "vitest"
import { restoreLineEndings } from "./line-endings"

describe("restoreLineEndings", () => {
  it("returns the edit unchanged when the original has no CR", () => {
    expect(restoreLineEndings("a\nb\nc", "a\nb\nc!")).toBe("a\nb\nc!")
  })

  it("preserves CRLF and lone CR when editing at the end", () => {
    expect(restoreLineEndings("a\r\nb\rc", "a\nb\nc!")).toBe("a\r\nb\rc!")
  })

  it("preserves CRLF and lone CR when editing a line in the middle", () => {
    expect(restoreLineEndings("a\r\nb\rc", "a\nB\nc")).toBe("a\r\nB\rc")
  })

  it("uses LF for the separator added by an inserted line", () => {
    expect(restoreLineEndings("a\r\nb\rc", "a\nb\nX\nc")).toBe("a\r\nb\rX\nc")
  })

  it("preserves remaining line endings when deleting a line", () => {
    expect(restoreLineEndings("a\r\nb\rc", "a\nc")).toBe("a\r\nc")
  })

  it("handles a trailing CRLF", () => {
    expect(restoreLineEndings("a\r\n", "a\n!")).toBe("a\r\n!")
  })

  it("returns the original when saving a mixed-ending draft without typing", () => {
    expect(restoreLineEndings("a\r\nb\rc", "a\r\nb\rc")).toBe("a\r\nb\rc")
  })

  it("returns the original when saving a CRLF-only draft without typing", () => {
    expect(restoreLineEndings("a\r\nb", "a\r\nb")).toBe("a\r\nb")
  })

  it("returns LF-normalized edit when the original is empty", () => {
    expect(restoreLineEndings("", "a\r\nb")).toBe("a\nb")
  })

  it("extends a lone CR to CRLF when an inserted blank line would otherwise collapse it", () => {
    // "a\rb" + press Enter before b → draft "a\n\nb"; without the fix eols join as \r\n, losing the blank line
    expect(restoreLineEndings("a\rb", "a\n\nb")).toBe("a\r\n\nb")
  })

  it("keeps the original separator on the replacement line when replacing and inserting", () => {
    // "a\r\nb\rc" → replace b with B and insert X → B keeps b's CR, X gets LF
    expect(restoreLineEndings("a\r\nb\rc", "a\nB\nX\nc")).toBe("a\r\nB\rX\nc")
  })

  it("assigns the original separator to the continuation line when splitting a line", () => {
    // ab\r\nc → user inserts Enter after a → a\nb\r\nc (CRLF follows the second fragment, not the new break)
    expect(restoreLineEndings("ab\r\nc", "a\nb\nc")).toBe("a\nb\r\nc")
  })

  it("assigns the surviving separator when merging two lines", () => {
    // a\r\nb\rc → user deletes the \r\n between a and b → ab\rc
    expect(restoreLineEndings("a\r\nb\rc", "ab\nc")).toBe("ab\rc")
  })

  it("does not shift separators when the line count stays the same", () => {
    expect(restoreLineEndings("a\nb\r\nc\nd", "b\nc\nd\ne")).toBe("b\r\nc\nd\ne")
  })

  it("preserves separators between two separate edits", () => {
    expect(restoreLineEndings("a\r\nb\r\nc\r\nd", "a\nB\nc")).toBe("a\r\nB\r\nc")
  })

  it("preserves separators in unchanged runs between insertions", () => {
    expect(restoreLineEndings("a\r\nb\r\nc\r\nd\r\ne", "a\nX\nb\nc\nd\nY\ne"))
      .toBe("a\r\nX\nb\r\nc\r\nd\r\nY\ne")
  })

  it("preserves separators when an edit and an insertion are far apart", () => {
    expect(restoreLineEndings("a\r\nb\r\nc\r\nd\r\ne", "a\nB\nc\nd\nX\ne"))
      .toBe("a\r\nB\r\nc\r\nd\r\nX\ne")
  })

  it("preserves unchanged separators in a large value", () => {
    const original = Array.from({ length: 5000 }, (_, i) => `line ${i}`).join("\r\n")
    const edited = original.replace(/\r\n/g, "\n").replace("line 10\n", "").replace("line 4000", "LINE 4000")
    expect(restoreLineEndings(original, edited))
      .toBe(original.replace("line 10\r\n", "").replace("line 4000", "LINE 4000"))
  })

  it("preserves middle separators when changes at both ends exceed the raised diff limit", () => {
    // 1100-line value; first 251 and last 251 lines replaced.
    // Edit distance = 1004, below the raised 2000 limit, so the diff runs and the
    // unchanged middle (lines 251-848) keeps its CRLF endings.
    const original = Array.from({ length: 1100 }, (_, i) => `line${i}`).join("\r\n")
    const edited = original.replace(/\r\n/g, "\n").split("\n")
      .map((l, i) => i < 251 || i >= 849 ? `new${i}` : l)
      .join("\n")
    const result = restoreLineEndings(original, edited)
    expect(result).toContain("line251\r\nline252")
    expect(result).toContain("line847\r\nline848")
  })

  it("uses LF between changed lines when a full rewrite exceeds the diff limit", () => {
    const original = Array.from({ length: 2000 }, (_, i) => `old ${i}`).join("\r\n")
    const edited = Array.from({ length: 2000 }, (_, i) => `new ${i}`).join("\n")
    expect(restoreLineEndings(original, edited)).toBe(edited)
  })

  it("preserves separators around a large paste using the bisection fallback", () => {
    // 2600-line value; first 600 and last 600 lines replaced. Edit distance = 2400,
    // above the diff limit, so bisection preserves the unchanged middle (600-1999).
    const lines = Array.from({ length: 2600 }, (_, i) => `line${i}`)
    const original = lines.join("\r\n")
    const edited = lines.map((l, i) => i < 600 || i >= 2000 ? `new${i}` : l).join("\n")
    const result = restoreLineEndings(original, edited)
    expect(result).toContain("line600\r\nline601")
    expect(result).toContain("line1998\r\nline1999")
  })

  it("preserves separators around a paste that exceeds the diff limit", () => {
    const pasted = Array.from({ length: 1500 }, (_, i) => `p ${i}`).join("\n")
    expect(restoreLineEndings("a\r\nb\nc\r\nd", `a\nb\n${pasted}\nc\nd`))
      .toBe(`a\r\nb\n${pasted}\nc\r\nd`)
  })

  it("preserves separators around edits far apart that exceed the diff limit", () => {
    const middle = Array.from({ length: 1200 }, (_, i) => `m ${i}`)
    const original = ["top", ...middle, "bottom", "end"].join("\r\n")
    const edited = ["TOP", ...middle.map((line) => line.toUpperCase()), "bottom", "end"].join("\n")
    const lines = edited.split("\n")
    expect(restoreLineEndings(original, edited))
      .toBe(lines.slice(0, -2).join("\n") + "\nbottom\r\nend")
  })
})
