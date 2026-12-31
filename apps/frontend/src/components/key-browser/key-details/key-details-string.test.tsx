import { describe, it, expect, vi, beforeEach } from "vitest"
import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import KeyDetailsString from "./key-details-string"

const dispatch = vi.fn()
vi.mock("@/hooks/hooks", () => ({ useAppDispatch: () => dispatch }))

const renderString = (elements: string, extra: { isBinary?: boolean } = {}) =>
  render(
    <KeyDetailsString
      connectionId="conn"
      readOnly={false}
      selectedKey="k"
      selectedKeyInfo={{ name: "k", type: "string", ttl: -1, size: elements.length, elements, ...extra }}
    />,
  )

const savedValue = () => dispatch.mock.calls.at(-1)![0].payload.value

beforeEach(() => dispatch.mockClear())

describe("KeyDetailsString", () => {
  it("keeps CRLF line breaks when editing in normal mode", async () => {
    const user = userEvent.setup()
    renderString("a\r\nb\r\nc")
    expect(screen.getByText("Line breaks: CRLF")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Edit" }))
    await user.type(screen.getByRole("textbox", { name: "Edit string value" }), "!")
    await user.click(screen.getByRole("button", { name: "Save changes" }))
    expect(savedValue()).toBe("a\r\nb\r\nc!")
  })

  for (const [label, original, edited] of [["a single-line", "abc", "abcd"], ["an LF-only", "a\nb", "a\nbd"]]) {
    it(`saves edits to ${label} value`, async () => {
      const user = userEvent.setup()
      renderString(original)
      await user.click(screen.getByRole("button", { name: "Edit" }))
      await user.type(screen.getByRole("textbox", { name: "Edit string value" }), "d")
      await user.click(screen.getByRole("button", { name: "Save changes" }))
      expect(savedValue()).toBe(edited)
    })
  }

  for (const [label, value] of [["a CRLF", "a\r\nb"], ["a mixed", "a\r\nb\nc"], ["an empty", ""]]) {
    it(`doesn't write ${label} value when nothing was changed`, async () => {
      const user = userEvent.setup()
      renderString(value)
      await user.click(screen.getByRole("button", { name: "Edit" }))
      await user.click(screen.getByRole("button", { name: "Save changes" }))
      expect(dispatch).not.toHaveBeenCalled()
      expect(screen.getByRole("button", { name: "Edit" })).toBeInTheDocument()
    })
  }

  it("opens values with mixed line breaks in raw mode", async () => {
    const user = userEvent.setup()
    renderString("a\r\nb\nc")
    expect(screen.getByText("Line breaks: mixed")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Edit" }))
    expect(screen.getByRole("textbox", { name: "Edit raw string value" })).toHaveValue("a\\r\\nb\\nc")
    expect(screen.getByRole("checkbox", { name: "Raw" })).toBeChecked()
  })

  it("returns to the previous view after editing a mixed value", async () => {
    const user = userEvent.setup()
    renderString("a\r\nb\nc")
    await user.click(screen.getByRole("button", { name: "Edit" }))
    await user.click(screen.getByRole("button", { name: "Cancel editing" }))
    expect(screen.getByRole("checkbox", { name: "Raw" })).not.toBeChecked()

    await user.click(screen.getByRole("checkbox", { name: "Raw" }))
    await user.click(screen.getByRole("button", { name: "Edit" }))
    await user.click(screen.getByRole("button", { name: "Save changes" }))
    expect(screen.getByRole("checkbox", { name: "Raw" })).toBeChecked()
  })

  it("keeps every line break of a mixed value when editing in raw mode", async () => {
    const user = userEvent.setup()
    renderString("a\r\nb\nc")
    await user.click(screen.getByRole("button", { name: "Edit" }))
    await user.type(screen.getByRole("textbox", { name: "Edit raw string value" }), "!")
    await user.click(screen.getByRole("button", { name: "Save changes" }))
    expect(savedValue()).toBe("a\r\nb\nc!")
  })

  it("inserts the value's line break style when Enter is pressed in raw mode", async () => {
    const user = userEvent.setup()
    renderString("a\r\nb")
    await user.click(screen.getByRole("checkbox", { name: "Raw" }))
    await user.click(screen.getByRole("button", { name: "Edit" }))
    const textbox = screen.getByRole("textbox", { name: "Edit raw string value" })
    await user.type(textbox, "{End}{Enter}c")
    expect(textbox).toHaveValue("a\\r\\nb\\r\\nc")
    await user.click(screen.getByRole("button", { name: "Save changes" }))
    expect(savedValue()).toBe("a\r\nb\r\nc")
  })

  it("keeps pasted line breaks as pasted in raw mode", async () => {
    const user = userEvent.setup()
    renderString("a\rb")
    await user.click(screen.getByRole("checkbox", { name: "Raw" }))
    await user.click(screen.getByRole("button", { name: "Edit" }))
    const textbox = screen.getByRole("textbox", { name: "Edit raw string value" })
    await user.click(textbox)
    await user.keyboard("{End}")
    await user.paste("x\r\ny\nz")
    expect(textbox).toHaveValue("a\\rbx\\r\\ny\\nz")
    await user.click(screen.getByRole("button", { name: "Save changes" }))
    expect(savedValue()).toBe("a\rbx\r\ny\nz")
  })

  it("escapes pasted tabs and control characters in raw mode but keeps pasted escapes", async () => {
    const user = userEvent.setup()
    renderString("a")
    await user.click(screen.getByRole("checkbox", { name: "Raw" }))
    await user.click(screen.getByRole("button", { name: "Edit" }))
    const textbox = screen.getByRole("textbox", { name: "Edit raw string value" })
    await user.click(textbox)
    await user.keyboard("{End}")
    await user.paste("\tx\x1by\\nz")
    expect(textbox).toHaveValue("a\\tx\\x1by\\nz")
    await user.click(screen.getByRole("button", { name: "Save changes" }))
    expect(savedValue()).toBe("a\tx\x1by\nz")
  })

  const editRaw = async (elements: string) => {
    const user = userEvent.setup()
    renderString(elements)
    await user.click(screen.getByRole("checkbox", { name: "Raw" }))
    await user.click(screen.getByRole("button", { name: "Edit" }))
    const textbox = screen.getByRole("textbox", { name: "Edit raw string value" }) as HTMLTextAreaElement
    await user.click(textbox)
    return { user, textbox }
  }

  const save = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(screen.getByRole("button", { name: "Save changes" }))
    return savedValue()
  }

  it("makes an unpaired backslash literal when Enter is pressed after it", async () => {
    const { user, textbox } = await editRaw("a\r\nb")
    await user.type(textbox, "{End}\\{Enter}c")
    expect(textbox).toHaveValue("a\\r\\nb\\\\\\r\\nc")
    expect(await save(user)).toBe("a\r\nb\\\r\nc")
  })

  it("keeps the line break when Enter is pressed inside an escape", async () => {
    const { user, textbox } = await editRaw("a\nb")
    textbox.setSelectionRange(2, 2)
    await user.keyboard("{Enter}")
    expect(textbox).toHaveValue("a\\\\\\nnb")
    expect(await save(user)).toBe("a\\\nnb")
  })

  it("keeps pasted line breaks and tabs after a pasted backslash", async () => {
    const { user, textbox } = await editRaw("a")
    await user.keyboard("{End}")
    await user.paste("x\\\ny\\\tz")
    expect(textbox).toHaveValue("ax\\\\\\ny\\\\\\tz")
    expect(await save(user)).toBe("ax\\\ny\\\tz")
  })

  it("keeps a pasted line break after an unpaired backslash", async () => {
    const { user, textbox } = await editRaw("a")
    await user.type(textbox, "{End}\\")
    await user.paste("\nb")
    expect(textbox).toHaveValue("a\\\\\\nb")
    expect(await save(user)).toBe("a\\\nb")
  })

  it("inserts through execCommand when the browser supports it", async () => {
    const execCommand = vi.fn(() => true)
    Object.defineProperty(document, "execCommand", { configurable: true, value: execCommand })
    try {
      const { user, textbox } = await editRaw("a\r\nb")
      await user.keyboard("{End}{Enter}")
      await user.paste("\tc")
      expect(execCommand).toHaveBeenNthCalledWith(1, "insertText", false, "\\r\\n")
      expect(execCommand).toHaveBeenNthCalledWith(2, "insertText", false, "\\tc")
      // The stub doesn't edit the text, so an unchanged value shows the fallback didn't run.
      expect(textbox).toHaveValue("a\\r\\nb")
    } finally {
      delete (document as { execCommand?: unknown }).execCommand
    }
  })

  it("shows the value escaped when Raw is on", async () => {
    const user = userEvent.setup()
    renderString("tab\there\0")
    await user.click(screen.getByRole("checkbox", { name: "Raw" }))
    expect(screen.getByText("tab\\there\\x00")).toBeInTheDocument()
  })

  it("blocks saving an invalid escape", async () => {
    const user = userEvent.setup()
    renderString("plain")
    await user.click(screen.getByRole("checkbox", { name: "Raw" }))
    await user.click(screen.getByRole("button", { name: "Edit" }))
    await user.type(screen.getByRole("textbox", { name: "Edit raw string value" }), "\\q")
    expect(screen.getByRole("alert")).toHaveTextContent("Invalid escape")
    expect(screen.getByRole("button", { name: "Save changes" })).toBeDisabled()
  })

  it("blocks saving bytes that aren't valid UTF-8", async () => {
    const user = userEvent.setup()
    renderString("plain")
    await user.click(screen.getByRole("checkbox", { name: "Raw" }))
    await user.click(screen.getByRole("button", { name: "Edit" }))
    await user.type(screen.getByRole("textbox", { name: "Edit raw string value" }), "\\xff")
    expect(screen.getByRole("alert")).toHaveTextContent("Binary bytes aren't supported yet")
  })

  it("keeps Raw focusable but unchangeable while editing, and explains why", async () => {
    const user = userEvent.setup()
    renderString("a\r\nb\nc")
    await user.click(screen.getByRole("button", { name: "Edit" }))
    const raw = screen.getByRole("checkbox", { name: "Raw" })
    expect(raw).toHaveAttribute("aria-disabled", "true")
    expect(raw).not.toBeDisabled()
    expect(raw).toHaveAccessibleDescription("Raw editing mode required for mixed line breaks.")
    await user.click(raw)
    expect(raw).toBeChecked()
    expect(screen.getByRole("textbox", { name: "Edit raw string value" })).toBeInTheDocument()
  })

  it("announces the line break hint to screen readers", () => {
    renderString("a\r\nb\nc")
    expect(screen.getByText("Line breaks: mixed", { exact: false }))
      .toHaveTextContent("Line breaks: mixed. This value uses more than one line break style. Turn on Raw to see them.")
  })

  it("hides Raw for binary values", () => {
    renderString("\\x80", { isBinary: true })
    expect(screen.queryByRole("checkbox", { name: "Raw" })).not.toBeInTheDocument()
  })

  it("shows Hidden characters indicator and requires Raw mode when editing values with NUL or BOM", async () => {
    const user = userEvent.setup()
    renderString("\uFEFFbefore\x00after")
    expect(screen.getByText("Hidden characters", { exact: false })).toHaveTextContent(
      "Hidden characters. This value contains hidden control or invisible Unicode characters. Turn on Raw to see them.",
    )

    // With Raw already on, the hint must not tell the user to turn it on.
    await user.click(screen.getByRole("checkbox", { name: "Raw" }))
    expect(screen.getByText("Hidden characters", { exact: false })).toHaveTextContent(
      "Hidden characters. This value contains hidden control or invisible Unicode characters, shown as escapes in Raw mode.",
    )

    await user.click(screen.getByRole("checkbox", { name: "Raw" }))
    await user.click(screen.getByRole("button", { name: "Edit" }))
    expect(screen.getByRole("checkbox", { name: "Raw" })).toBeChecked()
    expect(document.body.textContent).not.toContain("Turn on Raw to see them")
    expect(screen.getByRole("textbox", { name: "Edit raw string value" })).toHaveValue("\\u{feff}before\\x00after")
    await user.click(screen.getByRole("button", { name: "Save changes" }))
    expect(dispatch).not.toHaveBeenCalled()
  })
})
