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
})
