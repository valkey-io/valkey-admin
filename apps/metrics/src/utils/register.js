import { buildUrl } from "valkey-common"
import { buildPingRequest, buildRegisterRequest } from "./orchestrator-auth.js"

const REGISTER_ATTEMPTS = 30

/**
 * Register with the Valkey Admin server, and then ping it on an interval.
 *
 * Both requests are signed with the orchestrator key, with `subject` as the
 * signed identity. A ping that gets 401 registers again, because the server
 * answers 401 for an unknown collector as well as for a bad credential.
 * After 30 failed register attempts, `onGiveUp` runs.
 *
 * @returns {() => void} stops the ping
 */
export const registerAndPing = async ({
  key, subject, metricsServerUri, serverBase, pingIntervalMs, onGiveUp, log = console,
}) => {
  const registerURI = buildUrl(serverBase, "/orchestrator/register")
  const pingURI = buildUrl(serverBase, "/orchestrator/ping")
  let registerInFlight = null

  const registerWithServer = () => {
    if (registerInFlight) return registerInFlight
    registerInFlight = (async () => {
      try {
        const request = buildRegisterRequest({ key, nodeId: subject, metricsServerUri })
        if (!request) {
          log.error("Could not sign the register request.")
          return false
        }
        log.debug("Sending Register request to ", registerURI)
        const response = await fetch(registerURI, { method: "POST", ...request })
        const text = await response.text()
        if (!response.ok) {
          log.error("Register failed:", response.status, text)
          return false
        }
        log.log("Register success:", text)
        return true
      } catch (err) {
        log.error("Register request failed:", err)
        return false
      } finally {
        registerInFlight = null
      }
    })()
    return registerInFlight
  }

  for (let attempt = 1; attempt <= REGISTER_ATTEMPTS; attempt++) {
    if (await registerWithServer()) break
    if (attempt === REGISTER_ATTEMPTS) {
      log.error(`Failed to register with server after ${REGISTER_ATTEMPTS} attempts. Shutting down.`)
      onGiveUp()
      return () => {}
    }
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }

  // Base interval ±10% jitter
  const interval = setInterval(async () => {
    try {
      const request = buildPingRequest({ key, nodeId: subject })
      if (!request) {
        log.error("Could not sign the ping request.")
        return
      }
      const response = await fetch(pingURI, { method: "POST", ...request })
      if (!response.ok) {
        const text = await response.text()
        log.debug("Ping failed:", response.status, text)
        if (response.status === 401) await registerWithServer()
      } else {
        log.debug(`Ping successful for node: ${subject}`)
      }
    } catch (err) {
      log.debug("Ping request error:", err)
    }
  }, pingIntervalMs * (1 + (Math.random() * 2 - 1) * 0.1))
  return () => clearInterval(interval)
}
