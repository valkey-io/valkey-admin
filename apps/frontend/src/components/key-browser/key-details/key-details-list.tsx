import { useEffect, useState } from "react"
import { Trash, Plus, X } from "lucide-react"
import { CustomTooltip } from "../../ui/tooltip"
import { Button } from "../../ui/button"
import { Input } from "../../ui/input"
import { EditActionButtons } from "../../ui/edit-action-buttons"
import DeleteModal from "../../ui/delete-modal"
import { Typography } from "../../ui/typography"
import LoadMoreElements from "./load-more-elements"
import { BinaryNotice, BinaryValue } from "./binary-value"
import { useAppDispatch } from "@/hooks/hooks"
import { updateKeyRequested } from "@/state/valkey-features/keys/keyBrowserSlice"
import { cn } from "@/lib/utils"

interface KeyDetailsListProps {
  selectedKey: string;
  selectedKeyInfo: {
    name: string;
    type: "list";
    ttl: number;
    size: number;
    collectionSize?: number;
    elements: string[];
    cursor?: string;
    binaryIndexes?: number[];
  };
  connectionId: string;
  readOnly: boolean;
  onDirtyChange?: (dirty: boolean) => void;
}

interface NewItem {
  tempId: string;
  value: string;
}

/**
 * Shows and edits a list's elements; binary elements are badged and read-only.
 */
export default function KeyDetailsList(
  { selectedKey, selectedKeyInfo, connectionId, readOnly = false, onDirtyChange }: KeyDetailsListProps,
) {
  const dispatch = useAppDispatch()
  const [isEditable, setIsEditable] = useState(false)
  const [editedListValues, setEditedListValues] = useState<string[]>([])
  const [deletedIndices, setDeletedIndices] = useState<Set<number>>(new Set())
  const [pendingDeleteIndex, setPendingDeleteIndex] = useState<number | null>(null)
  const [newItems, setNewItems] = useState<NewItem[]>([])
  const binaryIndexes = new Set(selectedKeyInfo.binaryIndexes)
  const isDirty = isEditable && (
    deletedIndices.size > 0 ||
    newItems.length > 0 ||
    editedListValues.some((val, idx) => val !== selectedKeyInfo.elements[idx])
  )

  useEffect(() => {
    onDirtyChange?.(isDirty)
    return () => onDirtyChange?.(false)
  }, [isDirty, onDirtyChange])

  const handleEdit = () => {
    if (isEditable) {
      // Cancel edit
      setIsEditable(false)
      setEditedListValues([])
      setDeletedIndices(new Set())
      setNewItems([])
    } else {
      // Start editing
      setEditedListValues([...selectedKeyInfo.elements])
      setDeletedIndices(new Set())
      setNewItems([])
      setIsEditable(true)
    }
  }

  const handleSave = () => {
    const listUpdates = editedListValues
      .map((value, index) => ({
        index,
        value,
      }))
      .filter((update, index) =>
        !deletedIndices.has(index) &&
        update.value !== selectedKeyInfo.elements[index],
      )

    const deletedListItems = Array.from(deletedIndices).map((index) => ({
      index,
      value: selectedKeyInfo.elements[index],
    }))

    const newListItems = newItems
      // ensure no empty values are added
      .filter((item) => item.value.trim() !== "")
      .map((item) => item.value)

    dispatch(updateKeyRequested({
      connectionId: connectionId,
      key: selectedKey,
      keyType: "list",
      listUpdates,
      deletedListItems,
      newListItems,
      count: selectedKeyInfo.elements.length + newListItems.length,
    }))
    setIsEditable(false)
    setEditedListValues([])
    setDeletedIndices(new Set())
    setNewItems([])
  }

  const handleListFieldChange = (index: number, newValue: string) => {
    setEditedListValues((prev) => {
      const updatedList = [...prev]
      updatedList[index] = newValue
      return updatedList
    })
  }

  const handleDeleteElement = (index: number) => {
    setPendingDeleteIndex(index)
  }

  const confirmDeleteElement = () => {
    if (pendingDeleteIndex !== null) {
      setDeletedIndices((prev) => new Set(prev).add(pendingDeleteIndex))
      setPendingDeleteIndex(null)
    }
  }

  const cancelDeleteElement = () => {
    setPendingDeleteIndex(null)
  }

  const handleAddNewItem = () => {
    const tempId = `new-${Date.now()}`
    setNewItems((prev) => [...prev, { tempId, value: "" }])
  }

  const handleNewItemChange = (tempId: string, newValue: string) => {
    setNewItems((prev) =>
      prev.map((item) =>
        item.tempId === tempId ? { ...item, value: newValue } : item,
      ),
    )
  }

  const handleRemoveNewItem = (tempId: string) => {
    setNewItems((prev) => prev.filter((item) => item.tempId !== tempId))
  }

  return (
    <div className="flex items-center justify-center w-full p-4">
      <div className="w-full">
        <div className="sticky top-0 z-10 bg-background">
          <div className={cn("grid grid-cols-4 gap-4 items-center py-1 px-4", "bg-muted/60 text-foreground")}>
            <Typography className="text-left" variant="label">Index</Typography>
            <Typography className="col-span-2 text-left" variant="label">Elements</Typography>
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
            <BinaryNotice count={binaryIndexes.size} noun="elements" total={selectedKeyInfo.elements.length} />
          </div>
        )}
        {selectedKeyInfo.elements
          .map((element: string, index: number) => ({ element, index }))
          .filter(({ index }) => !deletedIndices.has(index))
          .map(({ element, index }) => (
            <div className={cn("grid grid-cols-4 gap-4 py-3 px-4 border-b border-border text-foreground")} key={index}>
              <Typography variant="bodySm">{index}</Typography>
              <div className="col-span-3">
                {isEditable && !binaryIndexes.has(index) ? (
                  <div className="flex gap-2 relative">
                    <Input
                      aria-label="Edit value"
                      onChange={(e) => handleListFieldChange(index, e.target.value)}
                      type="text"
                      value={editedListValues[index] || ""}
                    />
                    <CustomTooltip content="Delete element">
                      <Button
                        aria-label="Delete element"
                        onClick={() => handleDeleteElement(index)}
                        variant={"destructiveGhost"}
                      >
                        <Trash/>
                      </Button>
                    </CustomTooltip>
                    {pendingDeleteIndex === index && (
                      <DeleteModal
                        itemName={`Index ${index}`}
                        message="You are deleting element:"
                        onCancel={cancelDeleteElement}
                        onConfirm={confirmDeleteElement}
                      />
                    )}
                  </div>
                ) : (
                  <BinaryValue isBinary={binaryIndexes.has(index)} value={element} />
                )}
              </div>
            </div>
          ))}
        {isEditable && newItems.map((newItem) => (
          <div className={cn("grid grid-cols-4 gap-4 py-3 px-4 border-b border-border text-foreground")} key={newItem.tempId}>
            <Typography variant="bodySm">New</Typography>
            <div className="col-span-3">
              <div className="flex gap-2">
                <Input
                  aria-label="New list item value"
                  onChange={(e) => handleNewItemChange(newItem.tempId, e.target.value)}
                  placeholder="Enter value"
                  type="text"
                  value={newItem.value}
                />
                <CustomTooltip content="Remove item">
                  <Button
                    aria-label="Remove item"
                    onClick={() => handleRemoveNewItem(newItem.tempId)}
                    variant={"destructiveGhost"}
                  >
                    <X/>
                  </Button>
                </CustomTooltip>
              </div>
            </div>
          </div>
        ))}
        {isEditable && (
          <div className="py-3 px-4">
            <Button
              className="w-full"
              onClick={handleAddNewItem}
              variant={"secondary"}
            >
              <Plus className="mr-2" /> Add
            </Button>
          </div>
        )}
        {!isEditable && <LoadMoreElements connectionId={connectionId} keyInfo={selectedKeyInfo} />}
      </div>
    </div>
  )
}
