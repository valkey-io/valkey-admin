import { useRef, useState } from "react"
import { insertNewline } from "@codemirror/commands"
import { Prec } from "@codemirror/state"
import { keymap } from "@codemirror/view"
import { CodeEditor } from "../../ui/code-editor"
import { detectSeparator } from "../../ui/code-editor-utils"
import { EditActionButtons } from "../../ui/edit-action-buttons"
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

export default function KeyDetailsString(
  { selectedKey, selectedKeyInfo, connectionId, readOnly = false }: KeyDetailsStringProps,
) {
  const dispatch = useAppDispatch()
  const [isEditable, setIsEditable] = useState(false)
  const [editedValue, setEditedValue] = useState("")
  const originalElements = useRef<string>("")
  const originalSep = useRef<string | undefined>(undefined)
  const isDirty = useRef(false)

  const handleEdit = () => {
    if (isEditable) {
      setIsEditable(false)
      setEditedValue("")
    } else {
      const elements = selectedKeyInfo.elements ?? ""
      originalElements.current = elements
      originalSep.current = detectSeparator(elements)
      isDirty.current = false
      setEditedValue(elements.replace(/\r\n|\r/g, "\n"))
      setIsEditable(true)
    }
  }

  const handleSave = () => {
    const sep = originalSep.current
    dispatch(updateKeyRequested({
      connectionId: connectionId,
      key: selectedKey,
      keyType: "string",
      // If the user typed nothing, dispatch the original bytes unchanged.
      // Otherwise editedValue is LF-only (CodeEditor normalizes internally); re-apply the original separator.
      value: !isDirty.current
        ? originalElements.current
        : (sep ? editedValue.replace(/\n/g, sep) : editedValue),
    }))
    setIsEditable(false)
    setEditedValue("")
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
              <EditActionButtons
                disabled={selectedKeyInfo.isBinary}
                disabledTooltip="Binary values can't be edited as text"
                isEditable={isEditable}
                onEdit={handleEdit}
                onSave={handleSave}
                readOnly={readOnly}
              />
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
                <CodeEditor
                  aria-label="Edit string value"
                  autoFocus
                  basicSetup={{ closeBrackets: false }}
                  extensions={[Prec.high(keymap.of([{ key: "Enter", run: insertNewline }]))]}
                  indentWithTab={false}
                  onChange={(value) => { isDirty.current = true; setEditedValue(value) }}
                  value={editedValue}
                />
              ) : (
                <Typography className={cn("whitespace-pre-wrap", selectedKeyInfo.isBinary ? "break-all" : "break-words")} variant="code">
                  {selectedKeyInfo.elements}
                </Typography>
              )}
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  )
}
