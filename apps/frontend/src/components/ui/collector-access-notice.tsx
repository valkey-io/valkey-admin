import { ShieldAlert } from "lucide-react"
import { Alert, AlertDescription } from "./alert"
import type { FeatureAccessView } from "@/state/valkey-features/collectorAccess/collectorAccessSlice"
import { accessMessage } from "@/state/valkey-features/collectorAccess/accessMessage"

/** The reason that a collector feature shows no data. Renders nothing for `allowed`. */
export function CollectorAccessNotice({ access, className }: { access: FeatureAccessView | undefined; className?: string }) {
  const message = access && accessMessage(access)
  if (!message) return null
  const variant = access.state === "denied" ? "destructive" : "warning"
  return (
    <Alert className={className ?? "w-auto"} variant={variant}>
      <ShieldAlert className="h-4 w-4" />
      <AlertDescription>{message}</AlertDescription>
    </Alert>
  )
}
