import { useEffect, useState } from "react"
import { ChartModal } from "../../ui/chart-modal"
import { Button } from "../../ui/button"
import { NumberInput } from "../../ui/number-input"
import { Typography } from "../../ui/typography"
import { TooltipIcon } from "../../ui/tooltip-icon"

interface BigKeysParamsModalProps {
  open: boolean
  onClose: () => void
  topN: number
  /** The keys that the collector stores for each node. Unknown before the first reply. */
  maxTopN?: number
  /** The `poll_ms` of the big keys scan. */
  intervalMs?: number
  /** The database of the scan. */
  db?: number
  onApply: (params: { topN: number }) => void
}

const minutes = (ms: number | undefined) => (ms === undefined ? "—" : `${(ms / 60_000).toLocaleString()} min`)

/**
 * The big keys settings. The collector scans every key on its own schedule,
 * and the operator sets the schedule in the collector file, so the dialog
 * shows it read only. A user picks how many of the stored keys to show.
 */
export function BigKeysParamsModal({ open, onClose, topN, maxTopN, intervalMs, db, onApply }: BigKeysParamsModalProps) {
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
      subtitle="The collector scans every key on a schedule. The operator sets the schedule in the collector file."
      title="Big Keys Settings"
    >
      <div className="flex flex-col gap-4">
        <dl className="flex flex-col gap-2">
          <div className="flex items-center justify-between">
            <dt><Typography variant="bodySm">Scan interval</Typography></dt>
            <dd><Typography variant="bodySm">{minutes(intervalMs)}</Typography></dd>
          </div>
          <div className="flex items-center justify-between">
            <dt><Typography variant="bodySm">Database</Typography></dt>
            <dd><Typography variant="bodySm">{db ?? "—"}</Typography></dd>
          </div>
        </dl>

        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Typography variant="bodySm">Top N</Typography>
            <TooltipIcon
              description={maxTopN === undefined
                ? "Number of largest keys to show."
                : `Number of largest keys to show, up to ${maxTopN}: the number that the collector stores for each node.`}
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
