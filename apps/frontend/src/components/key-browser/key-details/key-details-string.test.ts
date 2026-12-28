import { describe, expect, it } from "vitest"
import { restoreLineEndings } from "./line-endings"

describe("restoreLineEndings", () => {
  it("returns editedNormalized unchanged when original has no CR", () => {
    expect(restoreLineEndings("a\nb\nc", "a\nb\nc!")).toBe("a\nb\nc!")
  })

  it("preserves CRLF and lone CR when editing at the end", () => {
    expect(restoreLineEndings("a\r\nb\rc", "a\nb\nc!")).toBe("a\r\nb\rc!")
  })

  it("preserves CRLF and lone CR when editing a line in the middle", () => {
    expect(restoreLineEndings("a\r\nb\rc", "a\nB\nc")).toBe("a\r\nB\rc")
  })

  it("preserves surrounding line endings when inserting a line", () => {
    expect(restoreLineEndings("a\r\nb\rc", "a\nb\nX\nc")).toBe("a\r\nb\rX\nc")
  })

  it("preserves remaining line endings when deleting a line", () => {
    expect(restoreLineEndings("a\r\nb\rc", "a\nc")).toBe("a\r\nc")
  })

  it("handles trailing CR/CRLF", () => {
    expect(restoreLineEndings("a\r\n", "a\n!")).toBe("a\r\n!")
  })

  it("preserves line endings when saving without typing (un-normalized draft)", () => {
    expect(restoreLineEndings("a\r\nb\rc", "a\r\nb\rc")).toBe("a\r\nb\rc")
  })

  it("preserves CRLF-only line endings when saving an un-normalized draft", () => {
    expect(restoreLineEndings("a\r\nb", "a\r\nb")).toBe("a\r\nb")
  })

  it("preserves untouched interior line endings across multiple separate edits", () => {
    expect(restoreLineEndings("a\r\nb\rc\r\nd\r\ne", "a\nB\nc\nD1\nD2\ne")).toBe(
      "a\r\nB\rc\r\nD1\nD2\r\ne",
    )
    expect(restoreLineEndings("a\r\nb\rc\r\nd\r\ne", "a\nB\nc\ne")).toBe("a\r\nB\rc\r\ne")
  })

  it("does not misalign separators when line counts match after deletion and append", () => {
    expect(restoreLineEndings("a\r\nb\nc\r\nd", "a\nc\nd\nx")).toBe("a\r\nc\r\nd\nx")
  })

  it("preserves original CRLF when breaking a line without an unchanged neighbor", () => {
    expect(restoreLineEndings("ab\r\nc", "a\nb\nc")).toBe("a\nb\r\nc")
    expect(restoreLineEndings("ab\r\nc", "a\nb\nC")).toBe("a\nb\r\nC")
    expect(restoreLineEndings("c\r\nab", "C\na\nb")).toBe("C\r\na\nb")
  })
})
