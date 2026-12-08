import { stripVersionPrefix } from './url-utils.js'
import {
  computeSnapshotFromCounts,
  recordProgressSample,
  selectClosestByPromptSize,
  startPrefillPollLoop,
  type PrefillProgressFinal,
  type PrefillProgressSample,
  type PrefillProgressSnapshot,
} from './prefill-progress.js'

/**
 * Live prefill progress from a Strata server's GET /metrics endpoint.
 *
 * Strata reports a `live` block with per-slot state ("idle" | "reading" |
 * "decoding") and, while a slot reads its prompt, `prompt_read` advancing
 * against `prompt_tokens`. `prompt_read` only counts tokens read from
 * storage — the cached head of the prompt is reported separately as the
 * live block's `reused` count, so progress is `prompt_read + reused` (a
 * session prompt is almost fully reused, and prompt_read alone would sit
 * near zero for the whole prefill). Unlike llama.cpp's /slots, Strata does
 * not expose a request id, so slot identity relies on the same fail-safe
 * stack as the size heuristic in prefill-progress.ts, hardened for
 * concurrent sessions:
 *
 * - the caller snapshots what is already reading BEFORE sending the request
 *   (busy slots in batch mode, the live block's prompt_total in solo mode —
 *   they belong to someone else),
 * - a per-server claim registry keeps two pollers of the same process from
 *   adopting the same slot,
 * - a lone candidate is only adopted when its prompt size is plausible
 *   (within ADOPTION_TOLERANCE of the expected size),
 * - several candidates are disambiguated by prompt size, and ambiguous
 *   sizes emit nothing rather than a confidently-wrong number,
 * - once tracked, the slot's prompt_tokens must not change (the slot was
 *   reused for another request) — tracking is then abandoned silently.
 *
 * Solo mode (batch=0) has no slots array: the top-level live
 * prompt_read/prompt_total drive the progress while state is "reading".
 * The pre-request snapshot also captures that block's prompt_total when it
 * was already reading — such a block belongs to another in-flight request
 * and is not adopted while it is still the live reading block; once the
 * state leaves "reading", a new block may be adopted. An implausible
 * reading never stops the poller (it keeps polling until a plausible one
 * appears or the call aborts), and once a block is adopted its prompt_total
 * must not change — a change means the block was reused and tracking is
 * abandoned silently.
 *
 * GET /metrics requires Bearer auth; a missing/invalid key degrades to
 * silence (the poller stops after maxConsecutiveFailures, emitting nothing).
 */

export interface StrataSlotView {
  slot: number
  state: string
  held_tokens?: number
  prompt_tokens?: number
  prompt_read?: number
  generated?: number
  elapsed_s?: number
  tok_s?: number
}

export interface StrataLiveMetrics {
  state?: string
  prompt_tokens?: number
  prompt_read?: number
  prompt_total?: number
  prefill_tok_s_mean?: number
  reused?: number
  elapsed_s?: number
  parallel?: number
  slots?: StrataSlotView[]
}

export interface StrataMetricsResponse {
  live?: StrataLiveMetrics
}

export interface StrataPrefillProgressOptions {
  /** LLM server base URL (version prefix stripped internally), e.g. http://host:8080/v1. */
  serverBaseUrl: string
  /** Expected prompt size in tokens — the progress denominator (and size-heuristic tiebreaker). */
  expectedPromptTokens: number
  onProgress: (snapshot: PrefillProgressSnapshot) => void
  /** Bearer token for GET /metrics (Strata requires auth on /metrics). */
  apiKey?: string
  signal?: AbortSignal
  /** Poll interval in ms (default 350). */
  intervalMs?: number
  /** Stop after this many consecutive poll failures (default 4) — e.g. a 401. */
  maxConsecutiveFailures?: number
  /** Fetch implementation override (tests). */
  fetchImpl?: typeof fetch
  /**
   * Slot indices already reading before the request was sent (one GET
   * /metrics snapshot). They belong to other in-flight requests and are
   * excluded from adoption.
   */
  knownBusySlots?: Set<number>
  /**
   * prompt_total of the top-level live block when it was already reading
   * before the request was sent (solo mode). That block belongs to another
   * in-flight request and is not adopted until the live state leaves
   * "reading" (a gap), after which a new block may be adopted.
   */
  knownSoloBusyTotal?: number
  /** Timestamp (ms) the LLM call started — reference for the final duration (default: now). */
  startedAtMs?: number
  /**
   * Called with the engine-measured result when the poller observes the
   * tracked slot finish prefilling. Fired only on observed completion,
   * never on the other stop paths.
   */
  onComplete?: (final: PrefillProgressFinal) => void
}

const DEFAULT_INTERVAL_MS = 350
const MAX_CONSECUTIVE_FAILURES = 4
/** The pre-request /metrics snapshot is an optimization, never a blocker for the LLM call. */
const BUSY_SLOTS_TIMEOUT_MS = 2000
/**
 * A lone reading slot is adopted as the request's own only when its prompt
 * size is within this fraction of the expected size — the pre-request
 * snapshot and the request landing are not atomic, so a lone reader may
 * belong to a concurrent request of another session.
 */
const ADOPTION_TOLERANCE = 0.5

/**
 * Slot indices already adopted by other pollers of the same server
 * (module-level registry, keyed by version-stripped server root). A claim is
 * released when its poller stops; a stale claim is harmless because a slot
 * that finished reading is no longer a candidate.
 */
const claimedSlotsByServer = new Map<string, Set<number>>()

function claimedSlotsFor(serverBaseUrl: string): Set<number> {
  const key = stripVersionPrefix(serverBaseUrl).replace(/\/+$/, '')
  let claims = claimedSlotsByServer.get(key)
  if (!claims) {
    claims = new Set()
    claimedSlotsByServer.set(key, claims)
  }
  return claims
}

function metricsUrl(serverBaseUrl: string): string {
  return `${stripVersionPrefix(serverBaseUrl).replace(/\/+$/, '')}/metrics`
}

function authHeaders(apiKey?: string): Record<string, string> | undefined {
  if (!apiKey || apiKey === 'not-needed') return undefined
  return { Authorization: `Bearer ${apiKey}` }
}

/**
 * What was already in flight when the snapshot was taken (one GET /metrics),
 * used to exclude other sessions' requests from adoption:
 * - `busySlots`: slot indices already reading (batch mode),
 * - `soloBusyTotal`: prompt_total of the top-level live block when it was
 *   already reading (solo mode, no slots array).
 */
export interface StrataBusySnapshot {
  busySlots?: Set<number>
  soloBusyTotal?: number
}

/**
 * Snapshot what is already reading (one GET /metrics), in both batch and
 * solo mode. Returns null when the endpoint is unreachable, the fetch is
 * aborted or times out, or the payload has no live block — the caller then
 * polls without the exclusion. The fetch is bounded (BUSY_SLOTS_TIMEOUT_MS)
 * so a wedged server degrades instead of stalling the LLM call.
 */
export async function fetchStrataBusySnapshot(
  serverBaseUrl: string,
  apiKey?: string,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<StrataBusySnapshot | null> {
  try {
    const headers = authHeaders(apiKey)
    const res = await fetchImpl(metricsUrl(serverBaseUrl), {
      ...(headers ? { headers } : {}),
      signal: AbortSignal.any([AbortSignal.timeout(BUSY_SLOTS_TIMEOUT_MS), ...(signal ? [signal] : [])]),
    })
    if (!res.ok) return null
    const data = (await res.json()) as StrataMetricsResponse
    const live = data?.live
    if (!live) return null
    const slots = live.slots
    if (Array.isArray(slots)) {
      return { busySlots: new Set(slots.filter((s) => s.state === 'reading').map((s) => s.slot)) }
    }
    const snapshot: StrataBusySnapshot = {}
    if (live.state === 'reading' && typeof live.prompt_total === 'number' && live.prompt_total > 0) {
      snapshot.soloBusyTotal = live.prompt_total
    }
    return snapshot
  } catch {
    return null
  }
}

/**
 * Pick the request's slot among the candidates. A lone reading slot is only
 * adopted when its prompt size is plausible for the expected prompt; several
 * candidates are disambiguated by prompt-size proximity and rejected when the
 * two closest are indistinguishable. knownBusySlots (reading before the
 * request was sent) and claimedSlots (adopted by other pollers) are excluded.
 * Returns null when nothing can be adopted — the caller emits nothing rather
 * than a confidently-wrong number.
 */
export function selectStrataSlot(
  slots: readonly StrataSlotView[],
  expectedPromptTokens: number,
  knownBusySlots?: Set<number>,
  claimedSlots?: Set<number>,
): StrataSlotView | null {
  const candidates = slots.filter(
    (s) =>
      s.state === 'reading' &&
      typeof s.prompt_tokens === 'number' &&
      s.prompt_tokens > 0 &&
      !knownBusySlots?.has(s.slot) &&
      !claimedSlots?.has(s.slot),
  )
  if (candidates.length === 0) return null
  if (candidates.length === 1) {
    const slot = candidates[0] ?? null
    return slot && strataSlotIsPlausible(slot, expectedPromptTokens) ? slot : null
  }
  const best = selectClosestByPromptSize(candidates, (slot) => slot.prompt_tokens ?? 0, expectedPromptTokens)
  return best !== null && strataSlotIsPlausible(best, expectedPromptTokens) ? best : null
}

function strataSlotIsPlausible(slot: StrataSlotView, expectedPromptTokens: number): boolean {
  if (expectedPromptTokens <= 0) return true
  return Math.abs((slot.prompt_tokens ?? 0) - expectedPromptTokens) <= expectedPromptTokens * ADOPTION_TOLERANCE
}

/**
 * Prompt tokens the live block serves from the cache (live.reused). Strata's
 * slot prompt_read only counts tokens read from storage, so on a cache hit
 * (the common case — a session prompt is almost fully reused) it stays near
 * zero while the prefill is nearly done; the cached head must be added to
 * the progress. The live block belongs to the tracked slot only while it is
 * reading that slot's prompt size — otherwise the reused count belongs to a
 * concurrent request and must not leak into this progress.
 */
function liveReusedForSlot(live: StrataLiveMetrics, slotPromptTokens: number): number {
  if (live.state !== 'reading') return 0
  if (live.prompt_tokens !== slotPromptTokens) return 0
  return typeof live.reused === 'number' && live.reused > 0 ? live.reused : 0
}

interface TrackedSlot {
  index: number
  promptTokens: number
}

/**
 * Start polling the server's /metrics endpoint for the prefill progress of
 * one LLM call. Returns a stop function; polling also stops on its own when
 * the tracked slot finishes prefilling (onComplete), when tracking is
 * abandoned (slot reused or vanished), on abort, or after consecutive
 * failures.
 */
export function startStrataPrefillProgressPolling(options: StrataPrefillProgressOptions): () => void {
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS
  const maxFailures = options.maxConsecutiveFailures ?? MAX_CONSECUTIVE_FAILURES
  const fetchImpl = options.fetchImpl ?? fetch
  const url = metricsUrl(options.serverBaseUrl)
  const headers = authHeaders(options.apiKey)
  const startedAt = options.startedAtMs ?? Date.now()
  const samples: PrefillProgressSample[] = []
  let firstSample: PrefillProgressSample | undefined
  let tracked: TrackedSlot | undefined
  let soloSeen = false
  let soloTotal = 0
  let soloBusyCleared = options.knownSoloBusyTotal === undefined
  const claims = claimedSlotsFor(options.serverBaseUrl)

  const emit = (total: number, done: number, slotId?: number): void => {
    const now = Date.now()
    firstSample = recordProgressSample(samples, firstSample, done, now)
    options.onProgress(computeSnapshotFromCounts(total, total, done, samples, now, firstSample, slotId))
  }

  const complete = (processedTokens: number, stop: () => void, slotId?: number): void => {
    const now = Date.now()
    // The slot finished somewhere between the last busy sample and this
    // poll — estimate completion at the midpoint.
    const completedAt = ((samples[samples.length - 1]?.at ?? startedAt) + now) / 2
    options.onComplete?.({
      processedTokens,
      prefillTimeMs: Math.max(0, completedAt - startedAt),
      ...(slotId !== undefined ? { slotId } : {}),
    })
    stop()
  }

  const pollBatch = (live: StrataLiveMetrics, slots: StrataSlotView[], stop: () => void): void => {
    if (tracked) {
      const slot = slots.find((s) => s.slot === tracked?.index)
      if (!slot) {
        // The tracked slot vanished from the payload — tracking cannot
        // continue, but completion was not observed either.
        stop()
        return
      }
      const promptTokens = tracked?.promptTokens ?? 0
      if (typeof slot.prompt_tokens === 'number' && slot.prompt_tokens !== promptTokens) {
        // The slot was reused for a different request — abandon silently.
        stop()
        return
      }
      const total = Math.max(options.expectedPromptTokens, slot.prompt_tokens ?? promptTokens)
      const done = Math.min((slot.prompt_read ?? 0) + liveReusedForSlot(live, promptTokens), total)
      if (slot.state === 'reading') {
        emit(total, done, slot.slot)
        return
      }
      complete(slot.prompt_tokens ?? promptTokens, stop, slot.slot)
      return
    }
    const otherClaims = new Set(claims)
    const selected = selectStrataSlot(slots, options.expectedPromptTokens, options.knownBusySlots, otherClaims)
    if (!selected) return
    tracked = { index: selected.slot, promptTokens: selected.prompt_tokens ?? 0 }
    claims.add(tracked.index)
    const total = Math.max(options.expectedPromptTokens, tracked.promptTokens)
    const done = Math.min((selected.prompt_read ?? 0) + liveReusedForSlot(live, selected.prompt_tokens ?? 0), total)
    emit(total, done, tracked.index)
  }

  const pollSolo = (live: StrataLiveMetrics, stop: () => void): void => {
    const promptRead = typeof live.prompt_read === 'number' ? live.prompt_read : undefined
    const promptTotal = typeof live.prompt_total === 'number' ? live.prompt_total : undefined
    // The live block is the tracked request's own — its cached head counts
    // toward the progress (prompt_read only covers tokens read from storage).
    const soloReused = typeof live.reused === 'number' && live.reused > 0 ? live.reused : 0
    if (live.state === 'reading' && promptRead !== undefined && promptTotal !== undefined && promptTotal > 0) {
      if (soloSeen) {
        if (promptTotal !== soloTotal) {
          // The block was reused for another request — abandon silently.
          stop()
          return
        }
        const total = Math.max(options.expectedPromptTokens, promptTotal)
        emit(total, Math.min(promptRead + soloReused, total))
        return
      }
      if (!soloBusyCleared && promptTotal === options.knownSoloBusyTotal) {
        // The live block is the one already reading before the request was
        // sent — it belongs to another in-flight request. Keep polling until
        // the state leaves "reading".
        return
      }
      if (!strataTotalsArePlausible(promptTotal, options.expectedPromptTokens)) {
        // Another request's block — skip this sample; an implausible reading
        // never stops the poller.
        return
      }
      soloSeen = true
      soloTotal = promptTotal
      const total = Math.max(options.expectedPromptTokens, promptTotal)
      emit(total, Math.min(promptRead + soloReused, total))
      return
    }
    // The state left "reading": the pre-request block is gone, a new one may
    // be adopted.
    soloBusyCleared = true
    if (soloSeen) {
      complete(soloTotal, stop)
    }
  }

  return startPrefillPollLoop<StrataMetricsResponse>({
    url,
    ...(headers ? { headers } : {}),
    intervalMs,
    maxFailures,
    ...(options.signal ? { signal: options.signal } : {}),
    fetchImpl,
    onStop: () => {
      if (tracked) claims.delete(tracked.index)
    },
    onPayload: (data, stop) => {
      const live = data?.live
      if (!live) return
      const slots = live.slots
      if (Array.isArray(slots)) {
        pollBatch(live, slots, stop)
      } else {
        pollSolo(live, stop)
      }
    },
  })
}

function strataTotalsArePlausible(promptTotal: number, expectedPromptTokens: number): boolean {
  if (expectedPromptTokens <= 0) return true
  return Math.abs(promptTotal - expectedPromptTokens) <= expectedPromptTokens * ADOPTION_TOLERANCE
}
