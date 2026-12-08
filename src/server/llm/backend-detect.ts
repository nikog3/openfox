import { stripVersionPrefix } from './url-utils.js'

/**
 * Runtime detection of a Strata server behind an "unknown" backend.
 *
 * Strata answers GET /health with {"service": "strata"} and requires no
 * auth, so a single bounded probe identifies it. A definitive result (an
 * HTTP response arrived) is cached per server root for the process
 * lifetime; a transient failure (connection error, timeout) is NOT cached
 * permanently — it is retried after a cooldown, so a server still starting
 * up does not disable detection until restart. Concurrent probes for the
 * same root share one in-flight request — the detection runs on every LLM
 * call's prefill-progress setup and must never re-probe or stall the call.
 */

const HEALTH_TIMEOUT_MS = 2000
/** A transiently failed probe is retried at most once per this window. */
const TRANSIENT_RETRY_MS = 30_000

const detectionCache = new Map<string, Promise<boolean>>()
/** Server roots whose last probe failed transiently, with the failure time. */
const transientFailureAt = new Map<string, number>()

function serverKey(serverBaseUrl: string): string {
  return stripVersionPrefix(serverBaseUrl).replace(/\/+$/, '')
}

/** Whether the server at serverBaseUrl is a Strata engine (GET /health probe). */
export function detectStrataServer(serverBaseUrl: string, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  const key = serverKey(serverBaseUrl)
  const cached = detectionCache.get(key)
  if (cached) return cached
  const failedAt = transientFailureAt.get(key)
  if (failedAt !== undefined && Date.now() - failedAt < TRANSIENT_RETRY_MS) return Promise.resolve(false)
  transientFailureAt.delete(key)
  const probe = (async (): Promise<boolean> => {
    try {
      const res = await fetchImpl(`${key}/health`, {
        signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
      })
      if (!res.ok) return false
      const data = (await res.json()) as { service?: unknown } | null
      return data?.service === 'strata'
    } catch {
      // Transient failure: drop the cached promise and record the cooldown
      // so the next call re-probes instead of inheriting a wrong negative.
      detectionCache.delete(key)
      transientFailureAt.set(key, Date.now())
      return false
    }
  })()
  detectionCache.set(key, probe)
  return probe
}

/** Drop all cached detection results (tests). */
export function clearStrataDetectionCache(): void {
  detectionCache.clear()
  transientFailureAt.clear()
}
