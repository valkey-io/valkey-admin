import { runCollector } from "./collector-main.js"
import { readCollectorEnv } from "./valkey-client.js"

// The server starts one collector process for each entry of its collector
// file, with VALKEY_ADMIN_COLLECTOR_NAME and the other collector variables.
const start = () => {
  let collector
  try {
    collector = readCollectorEnv(process.env)
  } catch (err) {
    console.error(err.message)
    process.exit(1)
  }
  if (!collector) {
    console.error("VALKEY_ADMIN_COLLECTOR_NAME is not set. The Valkey Admin server starts collectors from its collector file.")
    process.exit(1)
  }
  return runCollector(collector)
}

start().catch((err) => {
  console.error(`The collector could not start: ${err?.message ?? err}`)
  process.exit(1)
})
