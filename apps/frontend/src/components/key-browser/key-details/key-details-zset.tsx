import { useEffect, useState } from "react"
import { Input } from "../../ui/input"
import { EditActionButtons } from "../../ui/edit-action-buttons"
import { Typography } from "../../ui/typography"
import LoadMoreElements from "./load-more-elements"
import { BinaryNotice, BinaryValue } from "./binary-value"
import { useAppDispatch } from "@/hooks/hooks"
import { updateKeyRequested } from "@/state/valkey-features/keys/keyBrowserSlice"
import { cn } from "@/lib/utils"

interface ZSetElement {
  key: string;
  value: number;
}

interface KeyDetailsZSetProps {
  selectedKey: string;
  selectedKeyInfo: {
    name: string;
    type: "zset";
    ttl: number;
    size: number;
    collectionSize?: number;
    elements: ZSetElement[];
    cursor?: string;
    binaryIndexes?: number[];
  };
  connectionId: string;
  readOnly: boolean;
  onDirtyChange?: (dirty: boolean) => void;
}

/**
 * Shows and edits a sorted set's members and scores; binary members are badged and read-only.
 */
export default function KeyDetailsZSet(
  { selectedKey, selectedKeyInfo, connectionId, readOnly = false, onDirtyChange }: KeyDetailsZSetProps,
) {
  const dispatch = useAppDispatch()
  const [isEditable, setIsEditable] = useState(false)
  const [editedValues, setEditedValues] = useState<number[]>([])
  const binaryIndexes = new Set(selectedKeyInfo.binaryIndexes)
  const isDirty = isEditable && editedValues.some(
    (val, idx) => !binaryIndexes.has(idx) && val !== selectedKeyInfo.elements[idx]?.value,
  )

  useEffect(() => {
    onDirtyChange?.(isDirty)
    return () => onDirtyChange?.(false)
  }, [isDirty, onDirtyChange])

  console.debug("selectedKeyInfo:::", selectedKeyInfo)

  const handleEdit = () => {
    if (isEditable) {
      // Cancel edit
      setIsEditable(false)
      setEditedValues([])
    } else {
      // Start editing - initialize with current values
      setEditedValues(selectedKeyInfo.elements.map((el) => el.value))
      setIsEditable(true)
    }
  }

  const handleSave = () => {
    // Create zsetUpdates array with key and value pairs for changed scores
    const zsetUpdates = editedValues
      .map((newScore, index) => ({
        member: selectedKeyInfo.elements[index].key,
        score: newScore,
      }))
      // Binary members can't be addressed by their escaped text, so their scores are never sent
      .filter((update, index) => !binaryIndexes.has(index) && update.score !== selectedKeyInfo.elements[index].value)

    dispatch(updateKeyRequested({
      connectionId: connectionId,
      key: selectedKey,
      keyType: "zset",
      zsetUpdates,
      count: selectedKeyInfo.elements.length,
    }))
    setIsEditable(false)
    setEditedValues([])
  }

  const handleValueChange = (index: number, newValue: string) => {
    setEditedValues((prev) => {
      const updatedValues = [...prev]
      updatedValues[index] = parseFloat(newValue) || 0
      return updatedValues
    })
  }

  return (
    <div className="flex items-center justify-center w-full p-4">
      <div className="w-full">
        <div className="sticky top-0 z-10 bg-background">
          <div className={cn("grid grid-cols-4 gap-4 items-center py-1 px-4", "bg-muted/60 text-foreground")}>
            <Typography className="text-left" variant="label">Key</Typography>
            <Typography className="col-span-2 text-left" variant="label">Value</Typography>
            <div className="flex justify-end gap-1">
              <EditActionButtons
                isEditable={isEditable}
                onEdit={handleEdit}
                onSave={handleSave}
                readOnly={readOnly}
              />
            </div>
          </div>
        </div>
        {binaryIndexes.size > 0 && (
          <div className="px-4 pt-3">
            <BinaryNotice count={binaryIndexes.size} noun="members" total={selectedKeyInfo.elements.length} />
          </div>
        )}
        {selectedKeyInfo.elements.map((element: ZSetElement, index: number) => (
          <div className={cn("grid grid-cols-4 gap-4 py-3 px-4 border-b border-border text-foreground")} key={index}>
            <BinaryValue isBinary={binaryIndexes.has(index)} value={element.key} />
            <div className="col-span-3">
              {isEditable && !binaryIndexes.has(index) ? (
                <Input
                  aria-label="Edit zset value"
                  onChange={(e) => handleValueChange(index, e.target.value)}
                  step="any"
                  type="number"
                  value={editedValues[index] !== undefined ? editedValues[index] : element.value}
                />
              ) : (
                <Typography variant="code">{element.value}</Typography>
              )}
            </div>
          </div>
        ))}
        {!isEditable && <LoadMoreElements connectionId={connectionId} keyInfo={selectedKeyInfo} />}
      </div>
    </div>
  )
}
