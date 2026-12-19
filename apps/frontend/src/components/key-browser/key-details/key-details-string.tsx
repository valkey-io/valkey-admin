import { TriangleAlert } from "lucide-react"
import { useState } from "react"
import { EditActionButtons } from "../../ui/edit-action-buttons"
import { Textarea } from "../../ui/textarea"
import { Typography } from "../../ui/typography"
import { BinaryNotice } from "./binary-value"
import { restoreLineEndings } from "./line-endings"
import { Alert, AlertDescription } from "@/components/ui/alert"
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
    elements?: string;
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
  const [originalValue, setOriginalValue] = useState<string | null>(null)
  const isValueUnavailable = typeof selectedKeyInfo.elements !== "string"
  const isEditDisabled = Boolean(selectedKeyInfo.isBinary) || isValueUnavailable
  const disabledTooltip = selectedKeyInfo.isBinary
    ? "Binary values can't be edited as text"
    : isValueUnavailable
      ? "Value could not be loaded"
      : undefined

  const handleEdit = () => {
    if (isEditable) {
      // Cancel edit
      setIsEditable(false)
      setEditedValue("")
      setOriginalValue(null)
    } else {
      if (typeof selectedKeyInfo.elements !== "string") return
      // Start editing
      setOriginalValue(selectedKeyInfo.elements)
      setEditedValue(selectedKeyInfo.elements)
      setIsEditable(true)
    }
  }

  const handleSave = () => {
    if (originalValue === null) return
    dispatch(updateKeyRequested({
      connectionId: connectionId,
      key: selectedKey,
      keyType: "string",
      value: restoreLineEndings(originalValue, editedValue),
    }))
    setIsEditable(false)
    setEditedValue("")
    setOriginalValue(null)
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
                disabled={isEditDisabled}
                disabledTooltip={disabledTooltip}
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
              ) : isValueUnavailable ? (
                <Alert variant="warning">
                  <TriangleAlert className="w-4 h-4" />
                  <AlertDescription>Value could not be loaded.</AlertDescription>
                </Alert>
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

