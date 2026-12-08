import { stripVersionPrefix } from './url-utils.js'

/**
 * Live prefill progress from a llama.cpp server's GET /slots endpoint.
 *
 * The only field the engine reports reliably while a request is being
 * prefilled is n_prompt_tokens_processed (advancing, but only for the tokens
 * NOT served from the KV cache — n_prompt_tokens_cache). Progress is
 * measured over the uncached remainder of the prompt total, which is the
 * larger of the caller-known size (a stale lower bound on warm calls — it
 * tracks the previous call's context) and the engine's n_prompt_tokens
 * (rolling in some builds, authoritative for the current request).
 *
 * Slot identity: with multiple parallel slots (llama.cpp --parallel >= 2),
 * matching by prompt size alone is ambiguous (two busy slots of similar size,
 * or a stale estimate pointing at the wrong slot). llama.cpp reports a
 * unique, monotonically-increasing id_task per request in /slots, so the
 * caller snapshots the known task ids BEFORE sending the request and the
 * poller tracks the slot whose id_task is new. Two concurrent sessions on
 * the same server would each see the other's fresh task, so a fresh task is
 * only adopted when its prompt size is plausible (within ADOPTION_TOLERANCE
 * of the expected size) and task ids adopted by other pollers of the same
 * server are excluded via a per-server claim registry. The size heuristic
 * remains the fallback for builds that do not report id_task.
 *
 * The poller runs for the duration of ONE LLM call and degrades silently
 * (no emission) when it cannot reliably identify the request's slot.
 */

export interface PrefillProgressSnapshot {
  /** Total prompt tokens for the in-flight request (known total, engine fallback). */
  promptTokens: number
  /** Prompt tokens processed so far (the uncached work done). */
  processedTokens: number
  /** Prefill completion, 0-100. */
  percent: number
  /** Remaining time in seconds (from the live prefill speed), when measurable. */
  etaSeconds?: number
  /** Live prefill speed in tokens/sec, when measurable. */
  speedTps?: number
  /** Cumulative average prefill speed in tokens/sec over the work done since the first observation, when measurable. */
  avgTps?: number
  /** The engine slot handling the request (llama.cpp slot id / Strata slot index). Absent in solo mode. */
  slotId?: number
  /** The engine task id of the request (llama.cpp id_task), when reported. */
  taskId?: number
  /** Prompt tokens served from the KV cache, when reported by the engine. */
  cachedTokens?: number
}

/**
 * A single observation of the slot's processed tokens. The poller keeps a
 * sliding window of these to derive a stable live speed.
 */
export interface PrefillProgressSample {
  processedTokens: number
  at: number
}

/**
 * Engine-measured prefill result for one LLM call, reported when the poller
 * observes the slot finish. Authoritative input for session metrics
 * (replaces the context-diff heuristic).
 */
export interface PrefillProgressFinal {
  processedTokens: number
  prefillTimeMs: number
  /** The engine slot that handled the request (llama.cpp slot id / Strata slot index). Absent in solo mode. */
  slotId?: number
  /** The engine task id of the request (llama.cpp id_task), when reported. */
  taskId?: number
}

export interface SlotInfo {
  id: number
  is_processing: boolean
  n_prompt_tokens: number
  n_prompt_tokens_processed: number
  /** Prompt tokens served from the KV cache (done without compute). */
  n_prompt_tokens_cache?: number
  /** Unique, monotonically-increasing task id assigned by llama.cpp when a request lands. */
  id_task?: number
}

export interface PrefillProgressOptions {
  /** LLM server base URL (version prefix stripped internally), e.g. http://host:8080/v1. */
  serverBaseUrl: string
  /** Expected prompt size in tokens — the progress denominator (and size-heuristic tiebreaker). */
  expectedPromptTokens: number
  onProgress: (snapshot: PrefillProgressSnapshot) => void
  signal?: AbortSignal
  /** Poll interval in ms (default 350). */
  intervalMs?: number
  /** Stop after this many consecutive poll failures (default 4). */
  maxConsecutiveFailures?: number
  /** Fetch implementation override (tests). */
  fetchImpl?: typeof fetch
  /**
   * Task ids the engine already knew about before the request was sent.
   * The slot whose id_task is NOT in this set is the one handling our
   * request — identity tracking that replaces the size heuristic.
   */
  knownTaskIds?: Set<number>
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
/** Sliding window for the live speed: samples older than this are ignored. */
const SPEED_WINDOW_MS = 1000
/** The pre-request /slots snapshot is an optimization, never a blocker for the LLM call. */
const KNOWN_TASKS_TIMEOUT_MS = 2000
/** ~4 chars per token — same heuristic as the tool-definition budget (chat/token-budget.ts). */
const CHARS_PER_TOKEN = 4

/** Message shape sufficient to estimate a prompt size (LLMMessage and ContextMessage both match). */
export interface EstimatableMessage {
  role: string
  content: string
  thinkingContent?: string
  toolCalls?: Array<{ id: string; name: string; arguments: unknown }>
}

/**
 * Rough token estimate of an outgoing prompt (system prompt + messages).
 * Used as the progress denominator when the session's tracked context size
 * is unavailable — the first call of a session (context state is 0 until a
 * response completes and reports real usage) or right after a server
 * restart. An estimate keeps the bar meaningful instead of falling back to
 * the engine's rolling n_prompt_tokens.
 */
export function estimatePromptTokens(messages: ReadonlyArray<EstimatableMessage>, systemPrompt?: string): number {
  let chars = systemPrompt?.length ?? 0
  for (const message of messages) {
    chars += message.content.length
    if (message.thinkingContent) chars += message.thinkingContent.length
    for (const call of message.toolCalls ?? []) {
      chars += call.name.length + JSON.stringify(call.arguments).length
    }
  }
  return Math.ceil(chars / CHARS_PER_TOKEN)
}
/**
 * Two busy slots are considered ambiguous when the runner-up's distance from
 * the expected prompt size is within this fraction of the expected size of
 * the best slot's distance — in that case we cannot tell which slot is ours.
 */
const MATCH_TOLERANCE = 0.15
/**
 * A fresh task is adopted as the request's own only when its prompt size is
 * within this fraction of the expected size — the pre-request snapshot and
 * the request landing are not atomic, so a lone fresh task may belong to a
 * concurrent request of another session.
 */
const ADOPTION_TOLERANCE = 0.5

/**
 * Task ids already adopted by other pollers of the same server (module-level
 * registry, keyed by version-stripped server root). A claim is released when
 * its poller stops; stale claims are harmless because id_task is monotonic
 * and finished tasks are no longer reported as busy.
 */
const claimedTaskIdsByServer = new Map<string, Set<number>>()

function claimedTaskIdsFor(serverBaseUrl: string): Set<number> {
  const key = stripVersionPrefix(serverBaseUrl).replace(/\/+$/, '')
  let claims = claimedTaskIdsByServer.get(key)
  if (!claims) {
    claims = new Set()
    claimedTaskIdsByServer.set(key, claims)
  }
  return claims
}

/**
 * Prompt tokens served from the KV cache (done without compute).
 */
function slotCached(slot: SlotInfo): number {
  return slot.n_prompt_tokens_cache ?? 0
}

/**
 * The prompt total: the larger of the caller-known size and the engine's
 * n_prompt_tokens. The caller-known size is a stale lower bound on warm
 * calls (it tracks the PREVIOUS call's context), so it must never shrink the
 * denominator below what the engine reports for the current request — a
 * warm KV-cache call would otherwise collapse to ~0 work and sit at 100%.
 */
function slotTotal(slot: SlotInfo, expectedPromptTokens: number): number {
  return Math.max(expectedPromptTokens, slot.n_prompt_tokens)
}

/**
 * The real work of the request: prompt tokens NOT served from the KV cache.
 * llama.cpp does not count cache hits in n_prompt_tokens_processed, so
 * progress must be measured over this remainder — a warm prefill would
 * otherwise sit at 0% (or jump to 100%) for its whole duration.
 */
function slotWork(slot: SlotInfo, expectedPromptTokens: number): number {
  return Math.max(0, slotTotal(slot, expectedPromptTokens) - slotCached(slot))
}

/**
 * Work done so far, capped at the real work (the engine can report a few
 * processed tokens beyond the uncached remainder).
 */
function slotDone(slot: SlotInfo, expectedPromptTokens: number): number {
  return Math.min(slot.n_prompt_tokens_processed, slotWork(slot, expectedPromptTokens))
}

/**
 * A fresh task is a plausible candidate for the request's own slot when its
 * prompt size is within ADOPTION_TOLERANCE of the expected size — a lone
 * fresh task whose size is far off is most likely a concurrent request from
 * another session, not ours.
 */
function slotIsPlausible(slot: SlotInfo, expectedPromptTokens: number): boolean {
  if (expectedPromptTokens <= 0) return true
  return Math.abs(slot.n_prompt_tokens - expectedPromptTokens) <= expectedPromptTokens * ADOPTION_TOLERANCE
}

/**
 * Snapshot the task ids the engine already knows about (one GET /slots).
 * Used to identify the new request's slot: the slot whose id_task is absent
 * from this set is ours. Returns null when the endpoint is unreachable, the
 * fetch is aborted or times out, the payload is not an array, or the build
 * does not report id_task — the caller then falls back to the prompt-size
 * heuristic. The fetch is bounded (KNOWN_TASKS_TIMEOUT_MS) so a wedged engine
 * degrades to the heuristic instead of stalling the LLM call.
 */
export async function fetchKnownTaskIds(
  serverBaseUrl: string,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<Set<number> | null> {
  try {
    const url = `${stripVersionPrefix(serverBaseUrl).replace(/\/+$/, '')}/slots`
    const res = await fetchImpl(url, {
      signal: AbortSignal.any([AbortSignal.timeout(KNOWN_TASKS_TIMEOUT_MS), ...(signal ? [signal] : [])]),
    })
    if (!res.ok) return null
    const data = (await res.json()) as SlotInfo[]
    if (!Array.isArray(data)) return null
    const ids = data.map((s) => s.id_task).filter((id): id is number => typeof id === 'number')
    return ids.length > 0 ? new Set(ids) : null
  } catch {
    return null
  }
}

/**
 * Pick the request's slot by identity (fresh id_task) when known task ids are
 * available and the build reports them; otherwise by prompt-size proximity.
 * A fresh task is only adopted when its prompt size is plausible for the
 * expected prompt (a lone fresh task of a very different size is most likely
 * a concurrent request of another session). claimedTaskIds are task ids
 * already adopted by other pollers of the same server and are excluded from
 * the fresh set. Returns null when no slot is busy, when no fresh task has
 * landed yet, or when the size heuristic cannot disambiguate (fail-safe: the
 * caller emits nothing rather than a confidently-wrong number).
 */
export function selectPrefillSlot(
  slots: SlotInfo[],
  expectedPromptTokens: number,
  knownTaskIds?: Set<number>,
  claimedTaskIds?: Set<number>,
): SlotInfo | null {
  const busy = slots.filter(
    (s) =>
      s.is_processing && s.n_prompt_tokens > 0 && slotDone(s, expectedPromptTokens) < slotWork(s, expectedPromptTokens),
  )
  if (busy.length === 0) return null
  if (knownTaskIds && busy.some((s) => s.id_task !== undefined)) {
    const fresh = busy.filter(
      (s) => s.id_task !== undefined && !knownTaskIds.has(s.id_task) && !claimedTaskIds?.has(s.id_task),
    )
    if (fresh.length === 1) {
      const slot = fresh[0] ?? null
      return slot && slotIsPlausible(slot, expectedPromptTokens) ? slot : null
    }
    if (fresh.length > 1) {
      // Several fresh tasks (concurrent external requests) — disambiguate
      // among the fresh candidates only, with the size heuristic.
      const slot = selectByPromptSize(fresh, expectedPromptTokens)
      return slot && slotIsPlausible(slot, expectedPromptTokens) ? slot : null
    }
    // Every busy slot carries a pre-existing task: our request has not
    // landed yet (or prefill already finished between polls).
    return null
  }
  return selectByPromptSize(busy, expectedPromptTokens)
}

/**
 * Pick the candidate closest to the expected prompt size — the shared
 * disambiguation core used by both the llama.cpp (/slots) and Strata
 * (/metrics) slot pickers. Returns null when two candidates are both close
 * enough to the expected size to be indistinguishable.
 */
export function selectClosestByPromptSize<T>(
  candidates: readonly T[],
  promptTokensOf: (candidate: T) => number,
  expectedPromptTokens: number,
): T | null {
  const scored = candidates
    .map((candidate) => ({ candidate, distance: Math.abs(promptTokensOf(candidate) - expectedPromptTokens) }))
    .sort((a, b) => a.distance - b.distance)
  const best = scored[0]
  const runnerUp = scored[1]
  if (!best) return null
  if (runnerUp && Math.abs(runnerUp.distance - best.distance) <= expectedPromptTokens * MATCH_TOLERANCE) {
    return null
  }
  return best.candidate
}

function selectByPromptSize(candidates: SlotInfo[], expectedPromptTokens: number): SlotInfo | null {
  if (candidates.length === 1) return candidates[0] ?? null
  return selectClosestByPromptSize(candidates, (slot) => slot.n_prompt_tokens, expectedPromptTokens)
}

/**
 * Compute a progress snapshot from raw token counts — the shared core used by
 * both the llama.cpp (/slots) and Strata (/metrics) pollers. The percentage
 * covers the work (the uncached remainder of the prompt total), so warm
 * prefills advance 0→100 over the real work and the engine's rolling prompt
 * total never inflates the number. The live speed (and thus the ETA) is
 * derived from a sliding window of samples — the oldest sample within
 * SPEED_WINDOW_MS is the baseline — so a single stalled poll cannot spike the
 * number, and the first snapshot of a call carries no speed/ETA. avgTps is
 * the cumulative average over the work done since the first observation
 * (not the call start), so a warm prefill's instantly-done KV-cached head
 * does not inflate it.
 */
export function computeSnapshotFromCounts(
  promptTokens: number,
  workTokens: number,
  doneTokens: number,
  samples: readonly PrefillProgressSample[],
  now: number,
  firstSample?: PrefillProgressSample,
  slotId?: number,
  extra?: { taskId?: number; cachedTokens?: number },
): PrefillProgressSnapshot {
  const percent = workTokens > 0 ? Math.min(100, Math.round((doneTokens / workTokens) * 100)) : 100
  let speedTps: number | undefined
  let etaSeconds: number | undefined
  const baseline = samples.find((s) => s.at >= now - SPEED_WINDOW_MS)
  if (baseline && doneTokens > baseline.processedTokens && now > baseline.at) {
    speedTps = (doneTokens - baseline.processedTokens) / ((now - baseline.at) / 1000)
    const remaining = workTokens - doneTokens
    if (speedTps > 0 && remaining > 0) {
      etaSeconds = remaining / speedTps
    }
  }
  let avgTps: number | undefined
  if (firstSample && doneTokens > firstSample.processedTokens && now > firstSample.at) {
    avgTps = Math.round((doneTokens - firstSample.processedTokens) / ((now - firstSample.at) / 1000))
  }
  return {
    promptTokens,
    processedTokens: doneTokens,
    percent,
    ...(speedTps !== undefined ? { speedTps: Math.round(speedTps) } : {}),
    ...(etaSeconds !== undefined ? { etaSeconds: Math.ceil(etaSeconds) } : {}),
    ...(avgTps !== undefined ? { avgTps } : {}),
    ...(slotId !== undefined ? { slotId } : {}),
    ...(extra?.taskId !== undefined ? { taskId: extra.taskId } : {}),
    ...(extra?.cachedTokens !== undefined ? { cachedTokens: extra.cachedTokens } : {}),
  }
}

/**
 * Compute a progress snapshot for a busy llama.cpp slot. See
 * computeSnapshotFromCounts for the speed/ETA semantics.
 */
export function computePrefillSnapshot(
  slot: SlotInfo,
  expectedPromptTokens: number,
  samples: readonly PrefillProgressSample[],
  now: number,
  firstSample?: PrefillProgressSample,
): PrefillProgressSnapshot {
  return computeSnapshotFromCounts(
    slotTotal(slot, expectedPromptTokens),
    slotWork(slot, expectedPromptTokens),
    slotDone(slot, expectedPromptTokens),
    samples,
    now,
    firstSample,
    slot.id,
    {
      ...(slot.id_task !== undefined ? { taskId: slot.id_task } : {}),
      ...(slot.n_prompt_tokens_cache !== undefined ? { cachedTokens: slot.n_prompt_tokens_cache } : {}),
    },
  )
}

/**
 * Record one observation in the sliding speed window and return the first
 * sample of the call (set on the first observation) — the shared sample
 * bookkeeping used by both the llama.cpp (/slots) and Strata (/metrics)
 * pollers. Samples older than SPEED_WINDOW_MS are dropped so a single
 * stalled poll cannot spike the live speed.
 */
export function recordProgressSample(
  samples: PrefillProgressSample[],
  firstSample: PrefillProgressSample | undefined,
  processedTokens: number,
  now: number,
): PrefillProgressSample {
  const first = firstSample ?? { processedTokens, at: now }
  samples.push({ processedTokens, at: now })
  while (samples.length > 0 && (samples[0]?.at ?? now) < now - SPEED_WINDOW_MS) {
    samples.shift()
  }
  return first
}

export interface PrefillPollLoopOptions<T> {
  /** Endpoint URL to poll. */
  url: string
  /** Extra request headers (e.g. Bearer auth), when the endpoint requires them. */
  headers?: Record<string, string>
  /** Poll interval in ms. */
  intervalMs: number
  /** Stop after this many consecutive poll failures. */
  maxFailures: number
  /** Abort signal — the loop stops when it fires. */
  signal?: AbortSignal
  /** Fetch implementation override (tests). */
  fetchImpl?: typeof fetch
  /** Called once when the loop stops, to release per-poller resources (slot/task claims). */
  onStop?: () => void
  /** Handle one successfully-parsed payload; may call stop() to end the loop. */
  onPayload: (data: T, stop: () => void) => void
}

/**
 * Shared poll-loop mechanics for the prefill progress pollers: fetch the
 * endpoint on an interval, reset the failure counter on a successful poll,
 * stop on abort or after maxFailures consecutive failures, and reschedule
 * until stopped. The first poll is immediate — a fast (warm) prefill can
 * finish before the first interval tick.
 */
export function startPrefillPollLoop<T>(options: PrefillPollLoopOptions<T>): () => void {
  const fetchImpl = options.fetchImpl ?? fetch
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let failures = 0

  const stop = (): void => {
    if (stopped) return
    stopped = true
    options.onStop?.()
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
  }

  const poll = async (): Promise<void> => {
    if (stopped) return
    try {
      const res = await fetchImpl(options.url, {
        ...(options.headers ? { headers: options.headers } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      })
      if (stopped) return
      if (!res.ok) throw new Error(`poll failed: HTTP ${res.status}`)
      const data = (await res.json()) as T
      failures = 0
      options.onPayload(data, stop)
    } catch {
      if (options.signal?.aborted) {
        stop()
        return
      }
      failures += 1
      if (failures >= options.maxFailures) {
        stop()
        return
      }
    }
    if (!stopped) {
      timer = setTimeout(poll, options.intervalMs)
    }
  }

  void poll()
  options.signal?.addEventListener('abort', stop, { once: true })
  return stop
}

/**
 * Start polling the server's /slots endpoint for the prefill progress of one
 * LLM call. Returns a stop function; polling also stops on its own when the
 * matched slot finishes prefilling, on abort, or after consecutive failures.
 */
export function startPrefillProgressPolling(options: PrefillProgressOptions): () => void {
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS
  const maxFailures = options.maxConsecutiveFailures ?? MAX_CONSECUTIVE_FAILURES
  const fetchImpl = options.fetchImpl ?? fetch
  const url = `${stripVersionPrefix(options.serverBaseUrl).replace(/\/+$/, '')}/slots`
  const startedAt = options.startedAtMs ?? Date.now()
  const samples: PrefillProgressSample[] = []
  let lastSlotId: number | undefined
  let myTaskId: number | undefined
  let firstSample: PrefillProgressSample | undefined
  const claims = claimedTaskIdsFor(options.serverBaseUrl)

  return startPrefillPollLoop<SlotInfo[]>({
    url,
    intervalMs,
    maxFailures,
    ...(options.signal ? { signal: options.signal } : {}),
    fetchImpl,
    onStop: () => {
      if (myTaskId !== undefined) claims.delete(myTaskId)
    },
    onPayload: (data, stop) => {
      const slots = Array.isArray(data) ? data : []
      const knownTaskIds = options.knownTaskIds
      const otherClaims = new Set(claims)
      if (myTaskId !== undefined) otherClaims.delete(myTaskId)
      const slot = selectPrefillSlot(slots, options.expectedPromptTokens, knownTaskIds, otherClaims)
      if (slot) {
        if (slot.id_task !== undefined && myTaskId !== slot.id_task) {
          myTaskId = slot.id_task
          claims.add(slot.id_task)
        }
        lastSlotId = slot.id
        const now = Date.now()
        const done = slotDone(slot, options.expectedPromptTokens)
        firstSample = recordProgressSample(samples, firstSample, done, now)
        options.onProgress(computePrefillSnapshot(slot, options.expectedPromptTokens, samples, now, firstSample))
      } else {
        // A tracked slot that is no longer busy has finished prefilling (the
        // busy filter drops slots whose work is done) — report the measured
        // result. Task-id matching is exact; the slot-id fallback (builds
        // without id_task) is best-effort — a reused slot whose work happens
        // to be done can be misattributed.
        const finished = slots.find(
          (s) =>
            s.n_prompt_tokens > 0 &&
            slotDone(s, options.expectedPromptTokens) >= slotWork(s, options.expectedPromptTokens) &&
            (myTaskId !== undefined ? s.id_task === myTaskId : s.id === lastSlotId),
        )
        if (finished && (myTaskId !== undefined || lastSlotId !== undefined)) {
          const done = slotDone(finished, options.expectedPromptTokens)
          // The slot finished somewhere between the last busy sample and this
          // poll — estimate completion at the midpoint.
          const now = Date.now()
          const completedAt = ((samples[samples.length - 1]?.at ?? startedAt) + now) / 2
          options.onComplete?.({
            processedTokens: done,
            prefillTimeMs: Math.max(0, completedAt - startedAt),
            slotId: finished.id,
            ...(myTaskId !== undefined ? { taskId: myTaskId } : {}),
          })
          stop()
          return
        }
        // A fast (warm) prefill can finish before the slot is ever seen busy:
        // its fresh task is still reported on the finished slot, so adopt it
        // when it is the only fresh, plausible, finished task. Several
        // finished fresh tasks are disambiguated by prompt size (mirroring
        // the busy path) rather than guessed.
        if (myTaskId === undefined && lastSlotId === undefined && knownTaskIds !== undefined) {
          const freshFinished = slots.filter(
            (s) =>
              s.n_prompt_tokens > 0 &&
              s.id_task !== undefined &&
              !knownTaskIds.has(s.id_task) &&
              !otherClaims.has(s.id_task) &&
              slotDone(s, options.expectedPromptTokens) >= slotWork(s, options.expectedPromptTokens) &&
              slotIsPlausible(s, options.expectedPromptTokens),
          )
          const fresh =
            freshFinished.length === 1
              ? (freshFinished[0] ?? null)
              : selectByPromptSize(freshFinished, options.expectedPromptTokens)
          if (fresh && fresh.id_task !== undefined) {
            myTaskId = fresh.id_task
            lastSlotId = fresh.id
            claims.add(fresh.id_task)
            const now = Date.now()
            const completedAt = (startedAt + now) / 2
            options.onComplete?.({
              processedTokens: slotDone(fresh, options.expectedPromptTokens),
              prefillTimeMs: Math.max(0, completedAt - startedAt),
              slotId: fresh.id,
              taskId: fresh.id_task,
            })
            stop()
            return
          }
        }
      }
    },
  })
}
