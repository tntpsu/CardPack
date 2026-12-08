const DEFAULT_TIMEOUT_MS = 4_000

// The timeout covers the response body as well as the connection and headers.
export function simulatorFetch(origin, path, options = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
  return fetch(new URL(path, origin), { ...options, signal: AbortSignal.timeout(timeoutMs) })
}
