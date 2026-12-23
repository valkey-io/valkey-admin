import * as Dialog from "@radix-ui/react-dialog"
import { AlertTriangle, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Typography } from "@/components/ui/typography"

interface DiscardChangesDialogProps {
  keyName: string
  onDiscard: () => void
  onKeepEditing: () => void
}

/** Confirmation modal shown before discarding unsaved key editor changes. */
export function DiscardChangesDialog({ keyName, onDiscard, onKeepEditing }: DiscardChangesDialogProps) {
  return (
    <Dialog.Root onOpenChange={(open) => !open && onKeepEditing()} open>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-30 bg-black/50" />
        <Dialog.Content asChild>
          <div className="fixed inset-0 z-40 flex items-center justify-center">
            <div className="w-full max-w-md bg-white dark:bg-tw-dark-primary dark:border-tw-dark-border
            rounded-lg shadow-lg border p-4 flex flex-col gap-4">
              <div className="flex justify-between items-start">
                <Dialog.Title asChild>
                  <Typography className="flex items-center gap-2" variant="subheading">
                    <AlertTriangle className="text-amber-500" size={18} />
                    Unsaved changes
                  </Typography>
                </Dialog.Title>
                <Dialog.Close asChild>
                  <Button
                    aria-label="Close dialog"
                    className="hover:text-primary h-auto"
                    onClick={onKeepEditing}
                    variant="ghost"
                  >
                    <X size={20} />
                  </Button>
                </Dialog.Close>
              </div>

              <Dialog.Description asChild>
                <Typography variant="bodySm">
                  Discard unsaved changes to <Typography as="span" variant="code">{keyName}</Typography>?
                </Typography>
              </Dialog.Description>

              <div className="flex justify-end gap-2">
                <Button onClick={onKeepEditing} variant="outline">Keep editing</Button>
                <Button onClick={onDiscard} variant="destructive">Discard</Button>
              </div>
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
