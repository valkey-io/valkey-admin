import type { FeatureAccessView } from "./collectorAccessSlice"

const seconds = (ms: number) => `${Math.round(ms / 1000)} s`

/** The text for a state that is not `allowed`, or undefined for `allowed`. */
export const accessMessage = ({ state, user, reason, node, recheckMs }: FeatureAccessView): string | undefined => {
  switch (state) {
    case "allowed":
      return undefined
    case "denied": {
      const who = user ? `Your Valkey user ${user}` : "Your Valkey user"
      const where = node ? ` (node ${node})` : ""
      // The reasons from the collector can end with a period. The sentence adds its own.
      const why = reason ? ` ${reason.replace(/\.$/, "")}${where}.` : where
      return `${who} does not have the privileges for this data.${why}`
    }
    case "not-bound":
      return "This connection is not part of a cluster or node with metrics collection."
    case "not-configured":
      return "Metrics collection is not configured for this cluster or node."
    case "not-collected":
      // The reason names the database. The operator adds it to `settings.databases`.
      return `${reason ?? "The collector does not scan the database of this connection."} `
        + "An operator can add the database to settings.databases in the collector file."
    case "not-ready":
      return "Metrics collection is starting."
    case "check-unavailable":
      return "Valkey Admin cannot check your privileges for this data on this service."
    case "not-verified":
      return `Valkey Admin could not check your privileges${node ? ` on ${node}` : ""}. It tries again in ${seconds(recheckMs)}.`
  }
}

