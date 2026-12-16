import { describe, expect, it } from "vitest"
import { EditorState } from "@codemirror/state"
import { detectSeparator } from "./code-editor-utils"

describe("detectSeparator", () => {
  it("returns undefined for LF-only values", () => {
    expect(detectSeparator("a\nb\nc")).toBeUndefined()
  })

  it("returns undefined for plain values with no line endings", () => {
    expect(detectSeparator("hello")).toBeUndefined()
  })

  it("returns undefined for empty string", () => {
    expect(detectSeparator("")).toBeUndefined()
  })

  it("returns CRLF for pure CRLF values", () => {
    expect(detectSeparator("a\r\nb\r\nc")).toBe("\r\n")
  })

  it("returns CRLF for values with any CRLF", () => {
    expect(detectSeparator("HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\r\nHello")).toBe("\r\n")
  })

  it("returns CR for lone CR values", () => {
    expect(detectSeparator("a\rb\rc")).toBe("\r")
  })

  it("returns CRLF over lone CR when both present", () => {
    expect(detectSeparator("a\r\nb\rc")).toBe("\r\n")
  })
})

describe("line separator round-trip", () => {
  function roundtrip(original: string): string {
    const sep = detectSeparator(original)
    const state = EditorState.create({
      doc: original,
      extensions: sep ? [EditorState.lineSeparator.of(sep)] : [],
    })
    return state.doc.sliceString(0, state.doc.length, state.lineBreak)
  }

  it("preserves CRLF endings unchanged", () => {
    expect(roundtrip("a\r\nb\r\nc")).toBe("a\r\nb\r\nc")
  })

  it("preserves LF endings unchanged", () => {
    expect(roundtrip("a\nb\nc")).toBe("a\nb\nc")
  })

  it("preserves lone CR endings unchanged", () => {
    expect(roundtrip("a\rb\rc")).toBe("a\rb\rc")
  })

  it("normalizes mixed CRLF and lone CR to CRLF", () => {
    // mixed is unusual; CRLF wins and lone CR is treated as content
    expect(roundtrip("a\r\nb\rc")).toBe("a\r\nb\rc")
  })

  it("preserves CRLF when lines are edited (simulated by doc replacement)", () => {
    const sep = detectSeparator("a\r\nb\r\nc")!
    const state = EditorState.create({
      doc: "a\r\nb\r\nc",
      extensions: [EditorState.lineSeparator.of(sep)],
    })
    const edited = state.update({ changes: { from: 0, to: 1, insert: "A" } }).state
    expect(edited.doc.sliceString(0, edited.doc.length, edited.lineBreak)).toBe("A\r\nb\r\nc")
  })
})
