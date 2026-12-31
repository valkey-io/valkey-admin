import { useEffect, useState } from "react"
import { ChartModal } from "../../ui/chart-modal"
import { Button } from "../../ui/button"
import { NumberInput } from "../../ui/number-input"
import { Typography } from "../../ui/typography"
import { TooltipIcon } from "../../ui/tooltip-icon"

interface HotSlotsParamsModalProps {
  open: boolean
  onClose: () => void
  topN: number
  /** The hot keys that the collector stores for each node. Unknown before the first reply. */
  maxTopN?: number
  onApply: (params: { topN: number }) => void
}

export function HotSlotsParamsModal({ open, onClose, topN, maxTopN, onApply }: HotSlotsParamsModalProps) {
  const [draftTopN, setDraftTopN] = useState(topN)

  useEffect(() => {
    setDraftTopN(topN)
  }, [topN, open])

  const handleApply = () => {
    onApply({ topN: maxTopN === undefined ? draftTopN : Math.min(draftTopN, maxTopN) })
    onClose()
  }

  return (
    <ChartModal
      onClose={onClose}
      open={open}
      subtitle="Adjust how many of the hot keys that the collector stores are shown"
      title="Hot Slots Config"
    >
      <div className="flex flex-col gap-4">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Typography variant="bodySm">Top N</Typography>
            <TooltipIcon
              description={maxTopN === undefined
                ? "Number of hottest keys to show."
                : `Number of hottest keys to show, up to ${maxTopN}: the number that the collector stores for each node.`}
              size={16}
            />
          </div>
          <NumberInput
            aria-label="Top N"
            max={maxTopN}
            min={1}
            onChange={setDraftTopN}
            step={10}
            style={{ width: "120px" }}
            value={draftTopN}
          />
        </div>

        <div className="flex justify-end mt-2 gap-2">
          <Button onClick={onClose} size="sm" type="button" variant="ghost">
            Cancel
          </Button>
          <Button onClick={handleApply} size="sm" type="button" variant="default">
            Apply
          </Button>
        </div>
      </div>
    </ChartModal>
  )
}
