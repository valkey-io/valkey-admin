/**
 * A node where an epic cannot collect, because of the node's settings or
 * mode, such as slot stats that are off. It is not a failure: the collector
 * records the node as unavailable, with the reason, and reads skip it.
 */
export class FeatureUnavailable extends Error {}
