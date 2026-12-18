import { useEffect, useRef, useState } from "react"
import { AlertCircle, ChevronDown, ChevronUp } from "lucide-react"
import { Alert, AlertDescription } from "../../ui/alert"
import { Typography } from "../../ui/typography"

interface NodeErrorsBannerProps {
  nodeErrors: { nodeId: string; error: string }[]
  label?: string
}

export function NodeErrorsBanner({ nodeErrors, label = "Hot keys" }: NodeErrorsBannerProps) {
  const [expanded, setExpanded] = useState(false)
  const containerRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!expanded) return
    const handleOutsideClick = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setExpanded(false)
      }
    }
    document.addEventListener("mousedown", handleOutsideClick)
    return () => document.removeEventListener("mousedown", handleOutsideClick)
  }, [expanded])

  if (nodeErrors.length === 0) return null

  return (
    <div className="m-3 relative" ref={containerRef}>
      <Alert
        className="cursor-pointer"
        onClick={() => setExpanded((prev) => !prev)}
        variant="warning"
      >
        <AlertDescription className="flex items-center gap-2">
          <AlertCircle className="h-4 w-4" />
          {label} data is partial — {nodeErrors.length} node{nodeErrors.length > 1 ? "s " : " "}
          failed to respond or {nodeErrors.length > 1 ? "are" : "is"} not connected
          {expanded
            ? <ChevronUp className="w-4 h-4 shrink-0 ml-auto" />
            : <ChevronDown className="w-4 h-4 shrink-0 ml-auto" />
          }
        </AlertDescription>
      </Alert>
      {expanded && (
        <ul className="absolute z-50 left-0 right-0 mt-0.5 p-3 max-h-40 overflow-y-auto space-y-0.5
           rounded-md border bg-accent shadow-sm">
          {nodeErrors.map(({ nodeId, error }) => (
            <li key={nodeId}>
              <Typography variant="bodySm">
                <span className="font-mono">{nodeId}</span>: {error}
              </Typography>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

interface MonitorNotRunningBannerProps {
  error?: string | null
}

export function MonitorNotRunningBanner({ error }: MonitorNotRunningBannerProps) {
  return (
    <div className="m-3 p-3 bg-red-50 dark:bg-red-900/20 rounded-md border
      border-red-200 dark:border-red-700 flex items-center gap-2">
      <AlertCircle className="w-4 h-4 text-red-500 shrink-0" />
      {error ? (
        <Typography variant="bodySm">Monitor failed: {error}</Typography>
      ) : (
        <Typography variant="bodySm">
          Monitor is not running. Showing last known data.
        </Typography>
      )}
    </div>
  )
}

/** MONITOR hot keys of a database that the collector does not scan: no size and no TTL. */
export function SizeUnavailableBanner({ reason }: { reason: string }) {
  return (
    <div className="m-3">
      <Alert variant="warning">
        <AlertDescription className="flex items-center gap-2">
          <AlertCircle className="h-4 w-4 shrink-0" />
          {reason} The size and the TTL of the keys are not shown. An operator can add the database to settings.databases in the
          collector file.
        </AlertDescription>
      </Alert>
    </div>
  )
}
