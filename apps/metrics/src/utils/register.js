import { buildUrl } from "valkey-common"
import { buildRegisterRequest } from "./orchestrator-auth.js"

const REGISTER_ATTEMPTS = 30

/**
 * Register with the Valkey Admin server once.
 *
 * The request is signed with the orchestrator key, with `subject` as the
 * signed identity. After 30 failed attempts, 1 s apart, `onGiveUp` runs. The
 * collector sends nothing to the server after the register: the server reads
 * `GET /topology` on its own interval, and each reply proves that the
 * collector is alive.
 */
export const register = async ({
  key, subject, metricsServerUri, serverBase, onGiveUp, log = console,
}) => {
  const registerURI = buildUrl(serverBase, "/orchestrator/register")

  const registerWithServer = async () => {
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
    }
  }

  for (let attempt = 1; attempt <= REGISTER_ATTEMPTS; attempt++) {
    if (await registerWithServer()) return
    if (attempt === REGISTER_ATTEMPTS) {
      log.error(`Failed to register with server after ${REGISTER_ATTEMPTS} attempts. Shutting down.`)
      onGiveUp()
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
}
