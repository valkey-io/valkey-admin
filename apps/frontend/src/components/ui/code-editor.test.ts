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

// Simulates the full round-trip: normalize input to LF (as CodeEditor does),
// apply an edit, then re-apply the original separator at save time (as key-details-string does).
describe("line separator round-trip", () => {
  function roundtrip(original: string, edit: (lfDoc: string) => string): string {
    const sep = detectSeparator(original)
    const lf = original.replace(/\r\n|\r/g, "\n")
    const state = EditorState.create({ doc: lf })
    const edited = edit(state.doc.toString())
    return sep ? edited.replace(/\n/g, sep) : edited
  }

  it("preserves CRLF endings after an edit", () => {
    expect(roundtrip("a\r\nb\r\nc", (d) => d.replace("a\n", "A\n"))).toBe("A\r\nb\r\nc")
  })

  it("preserves LF endings after an edit", () => {
    expect(roundtrip("a\nb\nc", (d) => d.replace("a\n", "A\n"))).toBe("A\nb\nc")
  })

  it("preserves lone CR endings after an edit", () => {
    expect(roundtrip("a\rb\rc", (d) => d.replace("a\n", "A\n"))).toBe("A\rb\rc")
  })

  it("normalizes mixed endings to CRLF (dominant style)", () => {
    expect(roundtrip("a\r\nb\rc", (d) => d.replace("a\n", "A\n"))).toBe("A\r\nb\r\nc")
  })

  it("doc.toString() matches the LF-normalized value passed in (no UIW mismatch)", () => {
    const original = "a\r\nb\r\nc"
    const lf = original.replace(/\r\n|\r/g, "\n")
    const state = EditorState.create({ doc: lf })
    expect(state.doc.toString()).toBe(lf)
  })
})
