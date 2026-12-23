import { useEffect, useState } from "react"
import { EditActionButtons } from "../../ui/edit-action-buttons"
import { Textarea } from "../../ui/textarea"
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
  onDirtyChange?: (dirty: boolean) => void;
}

export default function KeyDetailsString(
  { selectedKey, selectedKeyInfo, connectionId, readOnly = false, onDirtyChange }: KeyDetailsStringProps,
) {
  const dispatch = useAppDispatch()
  const [isEditable, setIsEditable] = useState(false)
  const [editedValue, setEditedValue] = useState("")
  const isDirty = isEditable && editedValue !== selectedKeyInfo.elements

  useEffect(() => {
    onDirtyChange?.(isDirty)
    return () => onDirtyChange?.(false)
  }, [isDirty, onDirtyChange])

  const handleEdit = () => {
    if (isEditable) {
      // Cancel edit
      setIsEditable(false)
      setEditedValue("")
    } else {
      // Start editing
      setEditedValue(selectedKeyInfo.elements)
      setIsEditable(true)
    }
  }

  const handleSave = () => {
    dispatch(updateKeyRequested({
      connectionId: connectionId,
      key: selectedKey,
      keyType: "string",
      value: editedValue,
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
                <Textarea
                  aria-label="Edit string value"
                  autoFocus
                  className="min-h-[100px]"
                  onChange={(e) => setEditedValue(e.target.value)}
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

