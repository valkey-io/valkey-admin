import { EPIC_FIELD_BOUNDS } from "../../../common/src/constants.js"

/**
 * Whether `value` is a valid `poll_ms`: an integer in the `EPIC_FIELD_BOUNDS`
 * range. The config loader and the OTel export both use it.
 */
export const isValidPollMs = (value) =>
  Number.isInteger(value)
  && value >= EPIC_FIELD_BOUNDS.poll_ms.min
  && value <= EPIC_FIELD_BOUNDS.poll_ms.max
