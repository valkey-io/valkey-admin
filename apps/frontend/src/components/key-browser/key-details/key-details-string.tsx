import { useId, useRef, useState, type ClipboardEvent, type KeyboardEvent } from "react"
import {
  decodeRawString, detectLineBreakStyle, encodeRawString, escapeRawInsertion, hasHiddenCharacters, type LineBreakStyle
} from "@common/src/raw-string"
import { EditActionButtons } from "../../ui/edit-action-buttons"
import { Textarea } from "../../ui/textarea"
import { CustomTooltip } from "../../ui/tooltip"
import { Typography } from "../../ui/typography"
import { BinaryNotice } from "./binary-value"
import { useAppDispatch } from "@/hooks/hooks"
import { updateKeyRequested } from "@/state/valkey-features/keys/keyBrowserSlice"
import { cn } from "@/lib/utils"

interface KeyDetailsStringProps {
  selectedKey: string;
  selectedKeyInfo: {
    name: string;
    type: "string";
    ttl: number;
    size: number;
    elements: string;
    isBinary?: boolean;
  };
  connectionId: string;
  readOnly: boolean;
}

const LINE_BREAK_NAMES: Record<LineBreakStyle | "mixed", string> = { "\n": "LF", "\r\n": "CRLF", "\r": "CR", mixed: "mixed" }

// execCommand keeps the browser's undo history; it's deprecated but still supported by every major browser.
function insertText(textarea: HTMLTextAreaElement, text: string, fallback: (value: string) => void) {
  if (document.execCommand?.("insertText", false, text)) return
  const { selectionStart, selectionEnd, value } = textarea
  fallback(value.slice(0, selectionStart) + text + value.slice(selectionEnd))
  const caret = selectionStart + text.length
  requestAnimationFrame(() => textarea.setSelectionRange(caret, caret))
}

export default function KeyDetailsString(
  { selectedKey, selectedKeyInfo, connectionId, readOnly = false }: KeyDetailsStringProps,
) {
  const dispatch = useAppDispatch()
  const rawHintId = useId()
  const [isEditable, setIsEditable] = useState(false)
  const [editedValue, setEditedValue] = useState("")
  const [isRawView, setIsRawView] = useState(false)
  const [isRawEdit, setIsRawEdit] = useState(false)
  const originalLineBreak = useRef<LineBreakStyle | "mixed" | undefined>(undefined)
  const isDirty = useRef(false)

  const elements = selectedKeyInfo.elements ?? ""
  const hasHiddenChars = !selectedKeyInfo.isBinary && hasHiddenCharacters(elements)
  const lineBreak = isEditable ? originalLineBreak.current : detectLineBreakStyle(elements)
  const showRaw = isEditable ? isRawEdit : isRawView && !selectedKeyInfo.isBinary
  const rawResult = isEditable && isRawEdit ? decodeRawString(editedValue) : undefined
  const rawError = rawResult && !rawResult.ok ? rawResult.error : undefined
  // New lines in raw mode follow the value's own style; mixed values fall back to LF.
  const newLine = lineBreak === "\r\n" || lineBreak === "\r" ? lineBreak : "\n"
  const lineBreakHint = lineBreak === "mixed"
    ? "This value uses more than one line break style. Turn on Raw to see them."
    : `New lines you add will also use ${LINE_BREAK_NAMES[lineBreak ?? "\n"]}.`
  const hiddenCharsHint = showRaw
    ? "This value contains hidden control or invisible Unicode characters, shown as escapes in Raw mode."
    : "This value contains hidden control or invisible Unicode characters. Turn on Raw to see them."
  const rawHint = !isEditable
    ? "Show escaped line breaks, control characters, and invisible Unicode characters"
    : lineBreak === "mixed"
      ? "Raw editing mode required for mixed line breaks."
      : hasHiddenChars
        ? "Raw editing mode required when a value contains hidden characters."
        : "Raw and normal editing show the text differently. Save or cancel to switch."

  const handleEdit = () => {
    if (isEditable) {
      setIsEditable(false)
      setEditedValue("")
      return
    }
    const style = detectLineBreakStyle(elements)
    // Normal mode can't restore mixed line breaks and would hide invisible chars, so require raw mode.
    const raw = isRawView || style === "mixed" || hasHiddenChars
    originalLineBreak.current = style
    isDirty.current = false
    setIsRawEdit(raw)
    setEditedValue(raw ? encodeRawString(elements) : elements.replace(/\r\n|\r/g, "\n"))
    setIsEditable(true)
  }

  const changeValue = (value: string) => {
    isDirty.current = true
    setEditedValue(value)
  }

  const handleSave = () => {
    if (isDirty.current) {
      let value: string
      if (rawResult) {
        if (!rawResult.ok) return
        value = rawResult.value
      } else {
        const style = originalLineBreak.current
        value = style === "\r\n" || style === "\r" ? editedValue.replace(/\n/g, style) : editedValue
      }
      dispatch(updateKeyRequested({ connectionId, key: selectedKey, keyType: "string", value }))
    }
    setIsEditable(false)
    setEditedValue("")
  }

  const handleRawKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== "Enter" || e.nativeEvent.isComposing) return
    e.preventDefault()
    const textarea = e.currentTarget
    insertText(textarea, escapeRawInsertion(textarea.value.slice(0, textarea.selectionStart), newLine), changeValue)
  }

  const handleRawPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const text = e.clipboardData.getData("text/plain")
    const textarea = e.currentTarget
    const escaped = escapeRawInsertion(textarea.value.slice(0, textarea.selectionStart), text)
    if (escaped === text) return
    e.preventDefault()
    insertText(textarea, escaped, changeValue)
  }

  return (
    <div className="flex items-center justify-center w-full p-4">
      <table className="table-auto w-full overflow-hidden">
        <thead className={cn("bg-muted/60 text-foreground")}>
          <tr>
            <th className="w-full py-3 px-4 text-left">
              <Typography variant="label">Value</Typography>
            </th>
            <th className="">
              <div className="flex items-center justify-end gap-2">
                {hasHiddenChars && (
                  <CustomTooltip content={hiddenCharsHint}>
                    <span className="text-xs text-foreground dark:text-amber-400 whitespace-nowrap font-medium" tabIndex={0}>
                      Hidden characters
                      <span className="sr-only">. {hiddenCharsHint}</span>
                    </span>
                  </CustomTooltip>
                )}
                {lineBreak && lineBreak !== "\n" && (
                  <CustomTooltip content={lineBreakHint}>
                    <span className="text-xs text-muted-foreground whitespace-nowrap" tabIndex={0}>
                      Line breaks: {LINE_BREAK_NAMES[lineBreak]}
                      <span className="sr-only">. {lineBreakHint}</span>
                    </span>
                  </CustomTooltip>
                )}
                {!selectedKeyInfo.isBinary && (
                  <CustomTooltip content={rawHint}>
                    <label
                      className={cn(
                        "inline-flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-sm font-medium select-none",
                        "focus-within:ring-[3px] focus-within:ring-ring/50",
                        showRaw ? "border-primary bg-primary/15 text-primary" : "border-input text-muted-foreground",
                        isEditable ? "cursor-not-allowed opacity-50" : "cursor-pointer hover:bg-accent/50",
                      )}
                    >
                      <input
                        aria-describedby={rawHintId}
                        aria-disabled={isEditable}
                        checked={showRaw}
                        className="size-3.5 accent-primary cursor-[inherit]"
                        onChange={(e) => { if (!isEditable) setIsRawView(e.target.checked) }}
                        type="checkbox"
                      />
                      Raw
                    </label>
                  </CustomTooltip>
                )}
                {!selectedKeyInfo.isBinary && <span className="sr-only" id={rawHintId}>{rawHint}</span>}
                <EditActionButtons
                  disabled={selectedKeyInfo.isBinary}
                  disabledTooltip="Binary values can't be edited as text"
                  isEditable={isEditable}
                  onEdit={handleEdit}
                  onSave={handleSave}
                  readOnly={readOnly}
                  saveDisabled={!!rawError}
                />
              </div>
            </th>
          </tr>
        </thead>
        <tbody>
          {selectedKeyInfo.isBinary && (
            <tr>
              <td className="px-4 pt-3" colSpan={2}>
                <BinaryNotice count={1} />
              </td>
            </tr>
          )}
          <tr>
            <td className={cn("py-3 px-4 text-foreground")} colSpan={2}>
              {isEditable ? (
                <>
                  <Textarea
                    aria-describedby={rawError ? "string-raw-error" : undefined}
                    aria-invalid={!!rawError}
                    aria-label={isRawEdit ? "Edit raw string value" : "Edit string value"}
                    autoFocus
                    className={cn("min-h-[100px]", isRawEdit && "font-mono break-all")}
                    onChange={(e) => changeValue(e.target.value)}
                    onKeyDown={isRawEdit ? handleRawKeyDown : undefined}
                    onPaste={isRawEdit ? handleRawPaste : undefined}
                    spellCheck={!isRawEdit}
                    value={editedValue}
                  />
                  {rawError && (
                    <p className="mt-2 text-xs text-destructive" id="string-raw-error" role="alert">{rawError}</p>
                  )}
                </>
              ) : (
                <Typography
                  className={cn("whitespace-pre-wrap", selectedKeyInfo.isBinary || showRaw ? "break-all" : "break-words")}
                  variant="code"
                >
                  {showRaw ? encodeRawString(elements) : elements}
                </Typography>
              )}
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  )
}
