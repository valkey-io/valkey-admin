export interface BootDiscoveryRetryOptions {
  maxAttempts?: number
  initialDelayMs?: number
  maxDelayMs?: number
  sleep?: (ms: number) => Promise<void>
  logger?: (message: string, err: unknown) => void
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/**
 * Retries boot-time cluster discovery with exponential backoff so transient
 * Kubernetes DNS or startup delays do not crash-loop the server.
 */
export async function retryBootDiscovery<T>(
  fn: () => Promise<T>,
  options: BootDiscoveryRetryOptions = {},
): Promise<T> {
  const maxAttempts = options.maxAttempts ?? 30
  const initialDelayMs = options.initialDelayMs ?? 1000
  const maxDelayMs = options.maxDelayMs ?? 15000
  const sleep = options.sleep ?? defaultSleep
  const logger = options.logger ?? ((msg, err) => console.warn(msg, err))

  let lastError: unknown
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn()
    } catch (err) {
      lastError = err
      if (attempt === maxAttempts) break
      const delayMs = Math.min(initialDelayMs * 2 ** (attempt - 1), maxDelayMs)
      logger(
        `Boot cluster discovery attempt ${attempt}/${maxAttempts} failed; retrying in ${delayMs}ms:`,
        err,
      )
      await sleep(delayMs)
    }
  }
  throw lastError
}
