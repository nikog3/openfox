/**
 * Unified Agent Execution Loop
 *
 * Extracts the shared execution logic from runPlannerTurn, runBuilderTurn,
 * and executeSubAgent into reusable helpers.
 *
 * - executeToolBatch(): shared tool execution (used by all agent types)
 * - runTopLevelAgentLoop(): replaces duplicated planner/builder turns
 */

import type { InjectedFile, StatsIdentity, ToolCall, ToolMode, ToolResult } from '../../shared/types.js'
import type { ServerMessage } from '../../shared/protocol.js'
import type { LLMClientWithModel } from '../llm/client.js'
import { getPrefillProgressInfo } from '../llm/client.js'
import { estimatePromptTokens, fetchKnownTaskIds, startPrefillProgressPolling } from '../llm/prefill-progress.js'
import type { PrefillProgressFinal, PrefillProgressSnapshot } from '../llm/prefill-progress.js'
import { fetchStrataBusySnapshot, startStrataPrefillProgressPolling } from '../llm/strata-prefill-progress.js'
import { getModelProfile } from '../llm/profiles.js'
import type { LLMToolDefinition } from '../llm/types.js'
import type { ProviderManager } from '../provider-manager.js'
import type { SessionManager } from '../session/index.js'
import type { ToolRegistry } from '../tools/types.js'
import type { RequestContextMessage, MinimalMessage } from './request-context.js'
import type { RetryPatternConfig } from './auto-patterns.js'
import {
  streamLLMPure,
  consumeStreamGenerator,
  TurnMetrics,
  createMessageStartEvent,
  createMessageDoneEvent,
  createChatDoneEvent,
  createToolResultEvent,
  evaluateLLMRetry,
  sleepThroughRetryBackoff,
  recordLLMFailure,
  clearLLMFailure,
} from './stream-pure.js'
import { LiveEditContextTracker } from './edit-file-preview.js'
import { preflightPathTool } from './tool-preflight.js'
import { getCurrentContextWindowId, getCurrentWindowMessageOptions, getEventStore } from '../events/index.js'
import { createEvent } from '../events/types.js'
import { getAllInstructions } from '../context/instructions.js'
import { getEnabledSkillMetadata } from '../skills/registry.js'
import { getRuntimeConfig } from '../runtime-config.js'
import { getGlobalConfigDir } from '../../cli/paths.js'
import { getSetting, SETTINGS_KEYS } from '../db/settings.js'
import {
  createChatMessageUpdatedMessage,
  createChatDoneMessage,
  createChatLLMRetryMessage,
  createChatLLMRetryFailedMessage,
  createChatPrefillProgressMessage,
  createChatStatsMessage,
  createCompactionProgressMessage,
} from '../ws/protocol.js'
import { executeTools, type ToolBatchContext } from './execute-tools.js'
import { isContextLengthError, parseContextLengthError, CHARS_PER_TOKEN } from './token-budget.js'
import { applyMeasuredBackstop, OUTPUT_RESERVE_TOKENS } from './measured-backstop.js'
import { loadAllAgentsDefault, getSubAgents } from '../agents/registry.js'
import { createRetryLimiter, type RetryLimiter } from './retry-limiter.js'
import { drainQueue } from './drain-queue.js'
import { COMPACTION_PROMPT, CONTINUE_PROMPT, CONTINUE_AFTER_STREAM_ERROR_PROMPT } from './prompts.js'
import {
  COMPACTION_HEADROOM_TOKENS,
  MAX_COMPACTION_ATTEMPTS,
  MAX_COMPACTION_TOOLCALL_REJECTIONS,
  MIN_COMPACTION_SUMMARY_LENGTH,
  COMPACTION_PRESERVED_USER_MESSAGES,
  shouldCompact,
  appendCompactionPrompt,
  fitSummaryInput,
  messageWireSize,
  summaryBudgetTokens,
} from '../context/compactor.js'
import { runSequentialFold, type FoldFailureReason, type SequentialFoldResult } from '../context/fold-compactor.js'
import { DENSE_CHARS_PER_TOKEN } from '../tools/output-cap.js'
import { logger } from '../utils/logger.js'
import { emitPluginHook } from '../plugins/hook-emitter.js'
import { applyPluginMessageTransforms } from '../plugins/message-transforms.js'
import type { LLMRetryPolicy } from '../runner/types.js'
import { DEFAULT_LLM_RETRY_POLICY } from '../runner/types.js'
import { serverT } from '../i18n.js'

function emitPartialDoneEvents(
  _sessionId: string,
  assistantMsgId: string,
  statsIdentity: import('../../shared/types.js').StatsIdentity,
  mode: import('../../shared/types.js').ToolMode,
  turnMetrics: TurnMetrics,
  append: (event: import('../events/types.js').TurnEvent) => void,
  agentType?: 'sub-agent',
): void {
  const stats = turnMetrics.buildStats(statsIdentity, mode)
  append(
    createMessageDoneEvent(assistantMsgId, {
      stats,
      partial: true,
    }),
  )
  append(createChatDoneEvent(assistantMsgId, 'stopped', stats, agentType))
}

function emitDoneAndBreak(
  assistantMsgId: string,
  segments: import('../../shared/types.js').MessageSegment[] | undefined,
  statsIdentity: import('../../shared/types.js').StatsIdentity,
  mode: import('../../shared/types.js').ToolMode,
  turnMetrics: TurnMetrics,
  append: (event: import('../events/types.js').TurnEvent) => void,
  onMessage: ((msg: ServerMessage) => void) | undefined,
  reason: 'complete' | 'stopped' | 'error' | 'waiting_for_user' | 'truncated' | 'step_done',
  agentType?: 'sub-agent',
): void {
  const stats = turnMetrics.buildStats(statsIdentity, mode)
  append(
    createMessageDoneEvent(assistantMsgId, {
      ...(segments ? { segments } : {}),
      stats,
    }),
  )
  append(createChatDoneEvent(assistantMsgId, reason, stats, agentType))
  if (onMessage) {
    onMessage(
      createChatMessageUpdatedMessage(assistantMsgId, {
        isStreaming: false,
        stats,
      }),
    )
    onMessage(createChatDoneMessage(assistantMsgId, reason, stats, agentType))
  }
}

/**
 * Broadcast the cumulative turn stats to the client as an LLM call completes,
 * so the sidebar can render live numbers while the turn is still running.
 */
function emitLiveTurnStats(
  turnMetrics: TurnMetrics,
  statsIdentity: import('../../shared/types.js').StatsIdentity,
  mode: import('../../shared/types.js').ToolMode,
  onMessage: ((msg: ServerMessage) => void) | undefined,
): void {
  if (!onMessage) return
  onMessage(createChatStatsMessage(turnMetrics.buildStats(statsIdentity, mode)))
}

// ============================================================================
// Types
// ============================================================================

export interface TopLevelLoopConfig {
  mode: ToolMode
  retryPatterns?: RetryPatternConfig[]
  maxRetriesPerTurn?: number
  /** Resolves retry patterns and the retry cap fresh on every LLM round, so a
   *  mid-turn edit (deleting/toggling a pattern in the UI) takes effect on the
   *  next round. When set, takes precedence over the static `retryPatterns`
   *  and `maxRetriesPerTurn` above. */
  retryPatternsProvider?:
    | (() => Promise<{
        retryPatterns: RetryPatternConfig[]
        maxRetriesPerTurn: number
      }>)
    | undefined
  /** Function to append events (provided by orchestrator) */
  append: (event: import('../events/types.js').TurnEvent) => void
  sessionManager: SessionManager
  sessionId: string
  llmClient: LLMClientWithModel
  /** Re-resolve the LLM client for each attempt so a mid-turn provider switch
   *  (e.g. during retry backoff) takes effect on the next attempt. Falls back
   *  to `llmClient` when absent. */
  getLLMClient?: (() => LLMClientWithModel) | undefined
  statsIdentity: StatsIdentity
  providerManager?: ProviderManager | undefined
  /** Override model settings (e.g. for sub-agents with model override).
   *  When set, these are used instead of sessionManager.getCurrentModelSettings(). */
  modelSettings?: {
    temperature?: number
    topP?: number
    topK?: number
    maxTokens?: number
    supportsVision?: boolean
    chatTemplateKwargs?: Record<string, unknown>
    queryParams?: Record<string, unknown>
    omitParams?: string[]
  }
  signal?: AbortSignal | undefined
  onMessage?: ((msg: ServerMessage) => void) | undefined
  assembleRequest: (input: {
    workdir: string
    messages: RequestContextMessage[]
    injectedFiles: InjectedFile[]
    promptTools: LLMToolDefinition[]
    toolChoice: 'auto' | 'none' | 'required'
    customInstructions?: string
    skills?: import('../skills/types.js').SkillMetadata[]
  }) => Promise<{
    systemPrompt: string
    messages: MinimalMessage[]
    tools: LLMToolDefinition[]
  }>
  getToolRegistry: () => ToolRegistry
  onToolExecuted?: ((toolCall: ToolCall, result: ToolResult) => void) | undefined
  injectKickoff?: (() => void | Promise<void>) | undefined
  /** Called after auto-compaction completes within the loop, before the next iteration.
   *  Reinjects the agent definition reminder into the new context window. */
  injectAgentReminder?: (() => void) | undefined
  /** Called after a compaction mints a fresh context window. Injects the
   *  continuation reminder (not the full onboarding definition) so the agent
   *  resumes from the summary instead of restarting the task. */
  injectContinuationReminder?: (() => void) | undefined
  /** Called after a compaction to re-inject the active workspace reminder,
   *  ensuring the effective workdir survives context compaction. */
  injectWorkspaceReminder?: (() => void) | undefined
  /** Called after a compaction creates a new context window, so the fresh
   *  system prompt + tools become canonical for that window. */
  rebuildCachedContext?: (() => Promise<void> | void) | undefined
  /** When set, assistant messages are tagged with sub-agent metadata for scope isolation. */
  subAgentMetadata?: { subAgentId: string; subAgentType: string; subAgentName?: string }
  /** When set, the turn's assistant message.start carries this metadata
   *  (e.g. { type: 'session-summary' } for workflow summarize steps). */
  assistantMessageMetadata?: { type: string; name: string; color: string }
  /** When set and return_value tool is called, emit done events and break immediately. */
  breakOnReturnValue?: boolean
  /** When set, if the loop would normally break without return_value being called,
   *  inject a nudge and continue. Retries up to maxReturnValueNudges times.
   *  Prevents sub-agents from finishing without passing their result back. */
  requireReturnValue?: boolean
  /** Maximum number of return_value nudges before giving up. Default 10. */
  maxReturnValueNudges?: number
  /** Build conversation messages for the LLM, with image processing applied.
   *  Called each iteration to get fresh context. */
  getConversationMessages: () => Promise<RequestContextMessage[]>
  /** When true, the loop starts in compacting mode (used for manual compaction).
   *  After compaction completes, the loop breaks instead of continuing. */
  initialCompacting?: boolean
  /** When true, only warm up the LLM cache by sending system prompt + tools.
   *  Skips message creation, event emission, tool execution — just prefills the KV cache. */
  warmup?: boolean
  /** Overrides for the LLM-failure retry backoff policy (retried inside streamLLMPure). */
  llmRetryPolicy?: Partial<LLMRetryPolicy>
}

// ============================================================================
// Top-Level Agent Loop (replaces runPlannerTurn / runBuilderTurn)
// ============================================================================

const MAX_TRUNCATION_RETRIES = 3
const MAX_CONTEXT_LENGTH_RETRIES = 3

export interface ContextBreakdown {
  ctxWindow: number
  currentTokens: number
  estimatedResultTokens: number
  reserveTokens: number
  availableTokens: number
  estimatedRequestTokens: number
  actualTokens?: number
  serverLimit?: number
  gapTokens?: number
}

function computeContextBreakdown(
  sessionManager: SessionManager,
  sessionId: string,
  mode: string | undefined,
  result: import('./stream-pure.js').PureStreamResult | undefined,
  pendingToolResultTokens: number,
  error: string | undefined,
): ContextBreakdown {
  const ctxWindow = sessionManager.getCurrentModelContext(sessionId, mode)
  const currentTokens = result ? result.usage.promptTokens + result.usage.completionTokens : 0
  const reserveTokens = OUTPUT_RESERVE_TOKENS
  const availableTokens = ctxWindow - currentTokens - reserveTokens
  const parsed = parseContextLengthError(error)
  const estimatedRequestTokens = currentTokens + pendingToolResultTokens
  return {
    ctxWindow,
    currentTokens,
    estimatedResultTokens: pendingToolResultTokens,
    reserveTokens,
    availableTokens,
    estimatedRequestTokens,
    ...(parsed.actualTokens !== undefined && { actualTokens: parsed.actualTokens }),
    ...(parsed.serverLimit !== undefined && { serverLimit: parsed.serverLimit }),
    ...(parsed.actualTokens !== undefined && {
      gapTokens: parsed.actualTokens - estimatedRequestTokens,
    }),
  }
}

/**
 * Find the assistant message that owns a tool result, by scanning the event
 * store for the latest tool.result with that toolCallId. A re-emitted
 * tool.result must reuse that parent id: the fold only replaces results
 * whose parent message exists in the map.
 */
function findToolResultParentMessageId(sessionId: string, toolCallId: string): string | undefined {
  const events = getEventStore().getEvents(sessionId)
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (event?.type !== 'tool.result') continue
    const data = event.data as { messageId?: string; toolCallId?: string } | undefined
    if (data?.toolCallId === toolCallId) return data.messageId
  }
  return undefined
}

/**
 * Soft-delete (tombstone) all events belonging to the given message ids, so a
 * failed compaction attempt (prompt + partial summary + rejection nudge) does
 * not pollute the context: without this, each failed attempt leaves ~400
 * tokens behind and the next attempt starts fuller than the last.
 *
 * Stream/fetch note: this only soft-deletes in the event store, so folds,
 * snapshots and exports are correct immediately. A live WS client that already
 * rendered the rolled-back prompt/summary sees it until the next reload — there
 * is no "message removed" event. That is an accepted divergence for this rare,
 * bounded path (a failed compaction is capped at MAX_COMPACTION_ATTEMPTS and
 * then blocked for the turn); adding a removal event is not worth the risk to
 * the streaming hot path.
 */
function tombstoneMessageEvents(sessionId: string, messageIds: string[]): void {
  const ids = new Set(messageIds.filter(Boolean))
  if (ids.size === 0) return
  try {
    const store = getEventStore()
    const seqs = store
      .getEvents(sessionId)
      .filter((event) => {
        if (!event.type.startsWith('message.')) return false
        const messageId = (event.data as { messageId?: string } | undefined)?.messageId
        return messageId !== undefined && ids.has(messageId)
      })
      .map((event) => event.seq)
    if (seqs.length > 0) store.tombstoneEvents(sessionId, seqs)
  } catch (error) {
    logger.warn('Failed to roll back a failed compaction attempt', {
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

/**
 * Hard-trim backstop for an over-full context after a compaction failure:
 * tombstone the oldest messages — tool-result blocks first — until the given
 * excess is covered, so the next prompt is guaranteed to fit the window and
 * the backend never truncates blindly. A tool result is only dropped
 * together with the assistant message that called it (a dangling tool call
 * or tool result would 400). `subAgentId` scopes the trim to one context.
 * Returns the estimated number of freed tokens.
 */
function hardTrimOverfullContext(sessionId: string, excessChars: number, subAgentId?: string): number {
  if (excessChars <= 0) return 0
  const store = getEventStore()
  const events = store.getEvents(sessionId)

  interface Unit {
    seqs: number[]
    chars: number
    hasToolResult: boolean
    scopedOut: boolean
    role: string | undefined
  }

  const units: Unit[] = []
  const byMessageId = new Map<string, Unit>()
  for (const event of events) {
    const data = event.data as
      | {
          messageId?: string
          role?: string
          content?: string
          thinkingContent?: string
          subAgentId?: string
          result?: { output?: string; error?: string }
        }
      | undefined
    const messageId = data?.messageId
    if (!messageId) continue
    if (event.type === 'message.start') {
      const unit: Unit = {
        seqs: [event.seq],
        chars: (data.content?.length ?? 0) + (data.thinkingContent?.length ?? 0),
        hasToolResult: false,
        scopedOut: subAgentId ? data.subAgentId !== subAgentId : Boolean(data.subAgentId),
        role: data.role,
      }
      byMessageId.set(messageId, unit)
      units.push(unit)
    } else {
      const unit = byMessageId.get(messageId)
      if (!unit) continue
      unit.seqs.push(event.seq)
      if (event.type === 'message.delta' || event.type === 'message.thinking') {
        unit.chars += data.content?.length ?? 0
      }
      if (event.type === 'tool.call') unit.hasToolResult = true
      if (event.type === 'tool.result') {
        unit.hasToolResult = true
        unit.chars += (data.result?.output?.length ?? 0) + (data.result?.error?.length ?? 0)
      }
    }
  }

  let freedChars = 0
  const drop = (unit: Unit) => {
    freedChars += unit.chars
    try {
      store.tombstoneEvents(sessionId, unit.seqs)
    } catch (error) {
      logger.warn('Hard-trim backstop failed to tombstone a message block', {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  // Pass 1: tool-result blocks (oldest first) — the biggest, least essential
  // chunks. Pass 2: plain messages (oldest first), but the most recent real
  // user messages are protected: they are re-injected verbatim after
  // compaction, so trimming them would only re-add them on the next one.
  const recentUserUnits = units
    .filter((unit) => !unit.scopedOut && unit.role === 'user')
    .slice(-COMPACTION_PRESERVED_USER_MESSAGES)
  const protectedStartSeqs = new Set(recentUserUnits.map((unit) => unit.seqs[0]))
  for (const unit of units) {
    if (freedChars >= excessChars) break
    if (unit.scopedOut || !unit.hasToolResult) continue
    drop(unit)
  }
  for (const unit of units) {
    if (freedChars >= excessChars) break
    if (unit.scopedOut || unit.hasToolResult) continue
    if (protectedStartSeqs.has(unit.seqs[0])) continue
    drop(unit)
  }
  return freedChars / DENSE_CHARS_PER_TOKEN
}

/**
 * Find the most recent real user messages (not system-generated, no message
 * kind), newest first, so a compaction can re-inject them verbatim into the
 * fresh window — the summary alone used to truncate the user's current
 * question, file paths and other recent details mid-sentence, leaving the
 * agent asking the user to repeat requests it had already received.
 */
function findLastUserMessages(sessionId: string, count: number): string[] {
  const events = getEventStore().getEvents(sessionId)
  const contents: string[] = []
  for (let i = events.length - 1; i >= 0 && contents.length < count; i--) {
    const event = events[i]
    if (event?.type !== 'message.start') continue
    const data = event.data as
      | {
          role?: string
          content?: string
          isSystemGenerated?: boolean
          messageKind?: string
        }
      | undefined
    if (data?.role !== 'user' || data.isSystemGenerated || data.messageKind || !data.content) continue
    contents.push(data.content)
  }
  return contents.reverse()
}

const FOLD_FAILURE_REASON_TEXT: Record<FoldFailureReason, { en: string; fr: string }> = {
  truncated: { en: 'summary truncated', fr: 'résumé tronqué' },
  'too-short': { en: 'summary too short', fr: 'résumé trop court' },
  'llm-error': { en: 'LLM error', fr: 'erreur LLM' },
}

export async function runTopLevelAgentLoop(
  config: TopLevelLoopConfig,
  turnMetrics: TurnMetrics,
): Promise<{ returnValueContent?: string; returnValueResult?: string; failed?: { error: string } }> {
  const { mode, sessionManager, sessionId, llmClient, signal, onMessage, statsIdentity } = config
  const append = config.append
  const agentType = config.subAgentMetadata ? ('sub-agent' as const) : undefined
  // Sub-agent identity tags spread into scoped events (assistant messages,
  // compaction prompt/summary, rejection, nudges) so they stay in the
  // sub-agent's context and chatfeed window. Empty for top-level runs.
  const subAgentTags = (): { subAgentId?: string; subAgentType?: string } =>
    config.subAgentMetadata
      ? { subAgentId: config.subAgentMetadata.subAgentId, subAgentType: config.subAgentMetadata.subAgentType }
      : {}
  // Fresh per attempt when a resolver is provided (provider switch mid-turn).
  const resolveClient = () => config.getLLMClient?.() ?? llmClient

  const retryLimiter: RetryLimiter = createRetryLimiter(config.maxRetriesPerTurn ?? 10)
  let truncationRetryCount = 0
  let contextRetryCount = 0
  let pendingToolResultTokens = 0
  let returnValueContent: string | undefined
  let returnValueResult: string | undefined
  let currentMaxTokensOverride: number | undefined
  let lastPatternMatch: { pattern: string; field: string; matchedContent: string } | undefined
  let compacting = config.initialCompacting ?? false
  let returnValueNudgeCount = 0
  // Compaction attempt accounting: a trigger may spend at most
  // MAX_COMPACTION_ATTEMPTS summary calls; after that, compaction is blocked
  // for the rest of this turn so a failing summary cannot loop (each failure
  // used to re-fire on the next iteration and grow the context).
  let compactionAttempts = 0
  let compactionBlocked = false
  let compactionPromptMsgId: string | undefined
  let compactionFoldSteps: number | undefined
  // Tool-call rejections within the current compaction attempt. Bounded by
  // MAX_COMPACTION_TOOLCALL_REJECTIONS so a model that keeps calling tools
  // during compaction cannot loop the summary call forever.
  let compactionToolCallRejections = 0

  // Tracked context tokens and window for this run (sub-agent scoped).
  // Sub-agents run in a fresh scoped context: their usage is never the
  // parent session's.
  const contextTokensAndWindow = (): { tokens: number; window: number } => {
    const contextState = sessionManager.getContextState(sessionId)
    const tokens = config.subAgentMetadata
      ? (sessionManager.getSubAgentContextTokens?.(config.subAgentMetadata.subAgentId) ?? 0)
      : contextState.currentTokens
    return { tokens, window: sessionManager.getCurrentModelContext(sessionId, config.mode) }
  }

  // Backstop: after a compaction failure, if the tracked context still
  // exceeds the window, hard-trim the oldest messages (tool results first)
  // so the next prompt fits — the backend must never truncate blindly.
  const backstopTrimIfOverfull = () => {
    const { tokens, window } = contextTokensAndWindow()
    if (window <= 0 || tokens <= window) return
    const freedTokens = hardTrimOverfullContext(
      sessionId,
      (tokens - (window - COMPACTION_HEADROOM_TOKENS)) * DENSE_CHARS_PER_TOKEN,
      config.subAgentMetadata?.subAgentId,
    )
    if (freedTokens > 0) {
      sessionManager.setCurrentContextSize(
        sessionId,
        Math.max(0, Math.round(tokens - freedTokens)),
        0,
        config.subAgentMetadata?.subAgentId,
      )
      // Announce the trim: tombstoned messages disappear from the user's
      // view, so the loss must be visible, not silent.
      append({
        type: 'chat.error',
        data: {
          error: serverT({
            en: `Context still overfull after the failed compaction: removed ~${Math.round(freedTokens)}k tokens of the oldest messages (tool results first) so the next prompt fits the window`,
            fr: `Contexte toujours trop plein après l’échec de la compaction : ~${Math.round(freedTokens)}k tokens des messages les plus anciens (résultats d’outils en premier) ont été retirés pour que la prochaine requête tienne dans la fenêtre`,
          }),
          recoverable: true,
        },
      })
    }
  }

  for (;;) {
    if (signal?.aborted) throw new Error('Aborted')

    // Warmup mode: just assemble the request to populate the cache, then fire a
    // minimal LLM call to prefill the KV cache. No events, no messages, no tools.
    if (config.warmup) {
      const session = sessionManager.requireSession(sessionId)
      const runtimeConfig = getRuntimeConfig()
      const configDir = getGlobalConfigDir(runtimeConfig.mode ?? 'production')
      const skills = await getEnabledSkillMetadata(configDir, sessionManager.getProjectWorkdir(sessionId))
      const { content: instructionContent } = await getAllInstructions(session.workdir, session.projectId)
      const toolRegistry = config.getToolRegistry()

      const assembledRequest = await config.assembleRequest({
        workdir: session.workdir,
        messages: [],
        injectedFiles: [],
        promptTools: toolRegistry.definitions,
        toolChoice: 'none',
        ...(instructionContent ? { customInstructions: instructionContent } : {}),
        ...(skills.length > 0 ? { skills } : {}),
      })

      const modelSettings = sessionManager.getCurrentModelSettings(sessionId, config.mode)

      await resolveClient().complete({
        sessionId,
        messages: [{ role: 'system', content: assembledRequest.systemPrompt }],
        tools: assembledRequest.tools,
        maxTokens: 1,
        temperature: 0,
        ...(modelSettings ? { modelSettings } : {}),
      })

      return {}
    }

    // Pause gate: block before the next LLM request if the user requested a
    // pause. The current (in-flight) request is never aborted — the pause only
    // takes effect here, at the request boundary.
    const pauseOutcome = await sessionManager.enterPauseGate(sessionId, signal)
    if (pauseOutcome === 'aborted') {
      throw new Error('Aborted')
    }

    const session = sessionManager.requireSession(sessionId)

    // Inject kickoff prompt (e.g., builder kickoff) on first iteration
    if (retryLimiter.count() === 0) {
      await config.injectKickoff?.()
    }

    const { content: instructionContent, files } = await getAllInstructions(session.workdir, session.projectId)
    if (signal?.aborted) throw new Error('Aborted')

    const injectedFiles: InjectedFile[] = files.map((f) => ({
      path: f.path,
      content: f.content ?? '',
      source: f.source,
    }))

    const toolRegistry = config.getToolRegistry()
    const currentWindowMessageOptions = getCurrentWindowMessageOptions(sessionId)

    // ---- LLM round with automatic failure retry ----
    // Case 1: a request fails before any content → retry the same request with
    // exponential backoff; nothing is written (message.start deferred).
    // Case 2: the stream fails mid-flight → keep the partial content, finalize
    // its bubble, append ONE visible continuation prompt, then retry against
    // the enriched context. History only ever grows — no tombstones.
    const retryPolicy: LLMRetryPolicy = { ...DEFAULT_LLM_RETRY_POLICY, ...config.llmRetryPolicy }
    const runtimeConfig = getRuntimeConfig()
    let requestFailures = 0
    let requestFirstFailureAt = 0
    let continuationAppended = false
    let previousContextTokens: number
    let result!: import('./stream-pure.js').PureStreamResult
    let assistantMsgId: string
    let assistantMessageStarted = false
    let prefillMeasurement: PrefillProgressFinal | undefined
    let lastPrefillSnapshot: PrefillProgressSnapshot | undefined
    // Identity captured when the poller observes the slot finish (covers fast
    // warm prefills that complete before any live snapshot is taken).
    let prefillIdentity: PrefillProgressFinal | undefined

    for (;;) {
      // Resolve fresh per attempt: resolveClient() supports provider switches
      // mid-turn (retries/truncation use a re-resolved client). The same client
      // backs the profile default (used by the maxTokens fallback sites below)
      // and the actual LLM call.
      const attemptClient = resolveClient()
      const profileDefaultMaxTokens = getModelProfile(attemptClient.getModel()).defaultMaxTokens

      const requestMessages = await config.getConversationMessages()

      // The format-retry continuation is appended once per round (not on
      // LLM-error retries) — its persisted copy feeds later context rebuilds.
      if (requestFailures === 0 && retryLimiter.count() > 0) {
        const continueMsgId = crypto.randomUUID()
        const continueContent = lastPatternMatch
          ? `Your previous response was interrupted because it matched pattern "${lastPatternMatch.pattern}" in ${lastPatternMatch.field}.\nMatched content:\n${lastPatternMatch.matchedContent}\n\n${CONTINUE_PROMPT}`
          : CONTINUE_PROMPT
        append(
          createMessageStartEvent(continueMsgId, 'user', continueContent, {
            ...(currentWindowMessageOptions ?? {}),
            isSystemGenerated: true,
            messageKind: 'correction',
          }),
        )
        append({ type: 'message.done', data: { messageId: continueMsgId } })
        requestMessages.push({ role: 'user', content: continueContent, source: 'history' })
      }

      const configDir = getGlobalConfigDir(runtimeConfig.mode ?? 'production')
      const skills = await getEnabledSkillMetadata(configDir, sessionManager.getProjectWorkdir(sessionId))
      if (signal?.aborted) throw new Error('Aborted')

      const assembledRequest = await config.assembleRequest({
        workdir: session.workdir,
        messages: requestMessages,
        injectedFiles,
        promptTools: toolRegistry.definitions,
        toolChoice: 'auto',
        ...(instructionContent ? { customInstructions: instructionContent } : {}),
        ...(skills.length > 0 ? { skills } : {}),
      })

      assistantMsgId = crypto.randomUUID()
      // The assistant message.start is DEFERRED until the first streamed event:
      // a request that fails before any content (case 1) leaves nothing behind.
      assistantMessageStarted = false
      const ensureAssistantMessage = () => {
        if (assistantMessageStarted) return
        assistantMessageStarted = true
        append(
          createMessageStartEvent(assistantMsgId, 'assistant', undefined, {
            ...(currentWindowMessageOptions ?? {}),
            ...subAgentTags(),
            ...(config.assistantMessageMetadata ? { metadata: config.assistantMessageMetadata } : {}),
          }),
        )
      }

      // Sub-agents run in a fresh scoped context: their output budget must be
      // clamped against their own context usage, never the parent session's
      // (a big parent session would otherwise leave the sub-agent only the
      // 256-token safety floor — the root cause of truncated sub-agent plans).
      const { tokens: trackedTokens, window: contextWindow } = contextTokensAndWindow()
      previousContextTokens = trackedTokens
      const availableForOutput = Math.max(
        256,
        contextWindow - previousContextTokens - pendingToolResultTokens - OUTPUT_RESERVE_TOKENS,
      )

      // Pre-call compaction: the fixed-headroom safety trigger, checked BEFORE
      // the LLM request. If the tracked context is within COMPACTION_HEADROOM_TOKENS
      // of the window, an over-full prompt must never be sent — compact first.
      // Only the tracked context is considered (not pendingToolResultTokens):
      // new tool results are already truncated by Layer 2's measured backstop to
      // fit the window, so they must not re-trigger compaction here. The
      // percentage quality threshold is deliberately NOT applied here (it stays
      // in the post-turn check) so a near-full-but-safe prompt is not
      // re-triggered on every iteration.
      // Re-arm: compactionBlocked is no longer permanent. Once the tracked
      // context has dropped back under the safety line (hard-trim, a
      // successful manual compaction, a fresh window), compaction may fire
      // again — with a fresh attempt budget.
      if (
        compactionBlocked &&
        contextWindow > 0 &&
        contextWindow - previousContextTokens >= COMPACTION_HEADROOM_TOKENS
      ) {
        compactionBlocked = false
        compactionAttempts = 0
      }

      if (
        !compacting &&
        !compactionBlocked &&
        contextWindow > 0 &&
        contextWindow - previousContextTokens < COMPACTION_HEADROOM_TOKENS
      ) {
        compactionPromptMsgId = appendCompactionPrompt(sessionId, append, config.subAgentMetadata)
        compacting = true
        compactionAttempts += 1
        compactionToolCallRejections = 0
        compactionFoldSteps = undefined
        continue
      }

      let modelSettings = config.modelSettings ?? sessionManager.getCurrentModelSettings(sessionId, config.mode)
      if (modelSettings && currentMaxTokensOverride !== undefined) {
        modelSettings = { ...modelSettings, maxTokens: currentMaxTokensOverride }
      }

      if (compacting) {
        // The compaction summary always gets its window-relative budget
        // (summaryBudgetTokens). Capping it at availableForOutput collapsed the
        // budget to the 256-token floor when the window was nearly full: the
        // summary hit its output limit, the compaction was abandoned, and the
        // re-trigger looped. The input side is fitted below with
        // fitSummaryInput against the same budget, so input + budget can
        // never overflow the window.
        modelSettings = { ...(modelSettings ?? {}), maxTokens: summaryBudgetTokens(contextWindow) }
      } else if (modelSettings) {
        const requestedMaxTokens = modelSettings.maxTokens ?? profileDefaultMaxTokens
        modelSettings = { ...modelSettings, maxTokens: Math.min(requestedMaxTokens, availableForOutput) }
      }

      // Build set of sub-agent IDs so streamLLMPure can show the correct
      // tool name in preparing events instead of hallucinated aliases.
      const allAgents = await loadAllAgentsDefault(sessionManager.getProjectWorkdir(sessionId))
      const subAgentAliases = new Set(getSubAgents(allAgents).map((a) => a.metadata.id))

      const transformResult = await applyPluginMessageTransforms(assembledRequest.messages, {
        sessionId,
        ...(session.projectId ? { projectId: session.projectId } : {}),
        workdir: sessionManager.getEffectiveWorkdir(sessionId),
        model: attemptClient.getModel(),
        systemPrompt: assembledRequest.systemPrompt,
        ...(config.mode ? { mode: config.mode } : {}),
        ...(signal ? { signal } : {}),
      })

      // While compacting, fit the summary call's input to the window: the
      // one-shot path trims the oldest messages so input + the full summary
      // budget always fits (the summary is meant to replace the trimmed
      // messages). When that trim would drop more than half the conversation,
      // the loss is too large for a single call — fold it instead: recursive
      // half-summarizations whose final summary still carries the dropped
      // content.
      let foldedAttemptResult: import('./stream-pure.js').PureStreamResult | undefined
      if (compacting) {
        const fittedMessages = fitSummaryInput(transformResult.messages, transformResult.systemPrompt, contextWindow)
        const originalWire = transformResult.messages.reduce((sum, message) => sum + messageWireSize(message), 0)
        const fittedWire = fittedMessages.reduce((sum, message) => sum + messageWireSize(message), 0)
        if (originalWire > 0 && (originalWire - fittedWire) * 2 > originalWire) {
          // Each fold step gets its own assistant message: the summary text is
          // streamed into it live (the fold runs many sequential LLM calls, so
          // one message per step is the only shape that never interleaves).
          const foldSummaryMsgIds: string[] = []
          let fold: SequentialFoldResult
          try {
            fold = await runSequentialFold({
              client: attemptClient,
              systemPrompt: transformResult.systemPrompt,
              messages: transformResult.messages,
              contextWindow,
              ...(signal ? { signal } : {}),
              onStep: (step, totalSteps) => {
                onMessage?.(createCompactionProgressMessage({ step, totalSteps }))
                const foldMsgId = crypto.randomUUID()
                foldSummaryMsgIds.push(foldMsgId)
                append(
                  createMessageStartEvent(foldMsgId, 'assistant', '', {
                    ...(currentWindowMessageOptions ?? {}),
                    isSystemGenerated: true,
                    metadata: {
                      type: 'compaction',
                      name: 'Compaction',
                      color: '#64748b',
                      foldStep: { step, totalSteps },
                    },
                    ...subAgentTags(),
                  }),
                )
              },
              onDelta: (delta) => {
                const foldMsgId = foldSummaryMsgIds[foldSummaryMsgIds.length - 1]
                if (foldMsgId) append({ type: 'message.delta', data: { messageId: foldMsgId, content: delta } })
              },
              onStepDone: (step) => {
                const foldMsgId = foldSummaryMsgIds[step - 1]
                if (foldMsgId)
                  append(createMessageDoneEvent(foldMsgId, { stats: turnMetrics.buildStats(statsIdentity, mode) }))
              },
            })
          } catch (error) {
            tombstoneMessageEvents(sessionId, foldSummaryMsgIds)
            throw error
          }
          if (fold.summary !== undefined) {
            compactionFoldSteps = fold.steps
            foldedAttemptResult = {
              content: fold.summary,
              toolCalls: [],
              segments: [],
              usage: {
                promptTokens: fold.promptTokens ?? previousContextTokens,
                completionTokens: fold.completionTokens ?? 0,
                totalTokens: (fold.promptTokens ?? previousContextTokens) + (fold.completionTokens ?? 0),
              },
              timing: { ttft: 0, completionTime: 0, tps: 0, prefillTps: 0 },
              aborted: false,
              finishReason: 'stop',
            }
          } else {
            const reasonText = FOLD_FAILURE_REASON_TEXT[fold.failureReason ?? 'llm-error']
            append({
              type: 'chat.error',
              data: {
                error: serverT({
                  en: `Compaction fold failed at step ${fold.steps} of ${fold.totalSteps} (${reasonText.en}), continuing with full context`,
                  fr: `La compaction en plis a échoué à l'étape ${fold.steps} sur ${fold.totalSteps} (${reasonText.fr}), poursuit avec le contexte complet`,
                }),
                recoverable: true,
              },
            })
            logger.warn('Sequential fold compaction failed, continuing with full context', {
              sessionId,
              reason: fold.failureReason,
              step: fold.steps,
              totalSteps: fold.totalSteps,
            })
            tombstoneMessageEvents(sessionId, [compactionPromptMsgId ?? '', ...foldSummaryMsgIds])
            if (compactionAttempts >= MAX_COMPACTION_ATTEMPTS) compactionBlocked = true
            compacting = false
            backstopTrimIfOverfull()
            if (config.initialCompacting) return {}
            continue
          }
        } else {
          transformResult.messages = fittedMessages
        }
      }

      // Resolve retry patterns fresh each round so a mid-turn edit (deleting
      // or toggling a pattern, changing the cap) takes effect on the next
      // LLM round instead of on the next turn.
      const freshRetry = config.retryPatternsProvider ? await config.retryPatternsProvider() : undefined
      if (freshRetry) {
        retryLimiter.setMaxRetries(freshRetry.maxRetriesPerTurn)
      }
      const roundRetryPatterns = freshRetry ? freshRetry.retryPatterns : config.retryPatterns

      const streamGen = streamLLMPure({
        messageId: assistantMsgId,
        systemPrompt: transformResult.systemPrompt,
        llmClient: attemptClient,
        sessionId,
        messages: transformResult.messages,
        tools: assembledRequest.tools,
        toolChoice: 'auto',
        signal,
        subAgentAliases,
        // The summary call must not burn its output budget on thinking — 'none'
        // is the universal "thinking off" switch (→ enable_thinking:false for Qwen).
        ...(compacting ? { reasoningEffort: 'none' } : {}),
        ...(roundRetryPatterns ? { retryPatterns: roundRetryPatterns } : {}),
        ...(modelSettings && { modelSettings }),
        preflight: (path) =>
          preflightPathTool(path, {
            workdir: sessionManager.getEffectiveWorkdir(sessionId),
            readFiles: sessionManager.getReadFiles(sessionId),
          }),
      })

      // Per-turn cache of file contents read to build live edit context for
      // streaming edit_file preparing events. The tracker dedupes recomputes
      // and WebSocket payloads across the many partial chunks of a call.
      const editFileContentCache = new Map<string, string>()
      const liveEditTracker = new LiveEditContextTracker()

      let attemptResult: import('./stream-pure.js').PureStreamResult | undefined = foldedAttemptResult
      if (attemptResult === undefined) {
        // The tracked context size is the best-known prompt total, but it is 0
        // for the first call of a session (context state is only filled from
        // real usage after a response completes) and after a server restart.
        // Estimate from the outgoing request so prefill progress is meaningful
        // from the very first call.
        const expectedPromptTokens =
          previousContextTokens > 0
            ? previousContextTokens
            : estimatePromptTokens(transformResult.messages, transformResult.systemPrompt)
        // Prefill feedback: announce the LLM call (the assistant message.start is
        // deliberately deferred until the first token, so without this event the
        // client has nothing to render while the prompt is being processed) and,
        // when the engine supports it, poll its live prefill progress
        // (llama.cpp /slots or Strata /metrics).
        append(
          createEvent('llm.call_start', {
            messageId: assistantMsgId,
            contextTokens: expectedPromptTokens,
            ...subAgentTags(),
          }),
        )
        const progressInfo = await getPrefillProgressInfo(attemptClient)
        // Per-round: a measurement captured by a previous round's poller must
        // not leak into this round's stats.
        prefillMeasurement = undefined
        lastPrefillSnapshot = undefined
        prefillIdentity = undefined
        let stopPrefillProgress = () => {}
        let prefillStartedAt: number | undefined
        if (progressInfo) {
          const onPrefillProgress = (snapshot: PrefillProgressSnapshot) => {
            lastPrefillSnapshot = snapshot
            config.onMessage?.(createChatPrefillProgressMessage({ messageId: assistantMsgId, ...snapshot }))
          }
          const onPrefillComplete = (final: PrefillProgressFinal) => {
            prefillMeasurement = final
            prefillIdentity = final
          }
          if (progressInfo.source === 'slots') {
            // Snapshot the engine's known task ids BEFORE the request is sent:
            // the slot that gains a new id_task afterwards is ours. Identity
            // tracking replaces the prompt-size guess, which is ambiguous with
            // multiple parallel slots (llama.cpp --parallel >= 2).
            const knownTaskIds = await fetchKnownTaskIds(progressInfo.baseUrl, signal)
            prefillStartedAt = Date.now()
            stopPrefillProgress = startPrefillProgressPolling({
              serverBaseUrl: progressInfo.baseUrl,
              expectedPromptTokens,
              ...(knownTaskIds ? { knownTaskIds } : {}),
              startedAtMs: prefillStartedAt,
              onProgress: onPrefillProgress,
              onComplete: onPrefillComplete,
              ...(signal ? { signal } : {}),
            })
          } else {
            // Snapshot what is already reading BEFORE the request is sent
            // (busy slots in batch mode, the live block's prompt_total in
            // solo mode): it belongs to other in-flight requests. Strata
            // exposes no request id, so identity rests on this snapshot plus
            // the size heuristic, the claim registry and the prompt_tokens
            // guard.
            const busySnapshot = await fetchStrataBusySnapshot(progressInfo.baseUrl, progressInfo.apiKey, signal)
            prefillStartedAt = Date.now()
            stopPrefillProgress = startStrataPrefillProgressPolling({
              serverBaseUrl: progressInfo.baseUrl,
              expectedPromptTokens,
              ...(progressInfo.apiKey !== undefined ? { apiKey: progressInfo.apiKey } : {}),
              ...(busySnapshot?.busySlots ? { knownBusySlots: busySnapshot.busySlots } : {}),
              ...(busySnapshot?.soloBusyTotal !== undefined ? { knownSoloBusyTotal: busySnapshot.soloBusyTotal } : {}),
              startedAtMs: prefillStartedAt,
              onProgress: onPrefillProgress,
              onComplete: onPrefillComplete,
              ...(signal ? { signal } : {}),
            })
          }
        }

        attemptResult = await consumeStreamGenerator(streamGen, async (event) => {
          // First streamed event: the prefill is over, stop reporting progress.
          // The poller's own completion tick rarely lands in time, so fall back
          // to the last snapshot — the first token arrives right after the
          // prefill ends, so this timestamp is the completion time.
          stopPrefillProgress()
          if (prefillMeasurement === undefined && lastPrefillSnapshot !== undefined && prefillStartedAt !== undefined) {
            prefillMeasurement = {
              processedTokens: lastPrefillSnapshot.processedTokens,
              prefillTimeMs: Math.max(0, Date.now() - prefillStartedAt),
              ...(lastPrefillSnapshot.slotId !== undefined ? { slotId: lastPrefillSnapshot.slotId } : {}),
              ...(lastPrefillSnapshot.taskId !== undefined ? { taskId: lastPrefillSnapshot.taskId } : {}),
            }
            prefillIdentity ??= prefillMeasurement
          }
          ensureAssistantMessage()
          // While the LLM streams an edit_file call, enrich its preparing events
          // with a live edit context (surrounding lines) computed from the file —
          // the same shape the final tool result carries. The file content is
          // read once per path for the whole turn, and the context is recomputed
          // only when the parsed edit spec changes.
          if (event.type === 'tool.preparing' && event.data.name === 'edit_file') {
            const editContext = await liveEditTracker.next(
              event.data.index,
              event.data.arguments,
              session.workdir,
              editFileContentCache,
            )
            append(editContext && editContext.length > 0 ? { ...event, data: { ...event.data, editContext } } : event)
            return
          }
          append(event)
        })
        // Covers the paths where the stream ends without any event (immediate
        // failure/abort) — the consumer-side stop only fires on first event.
        stopPrefillProgress()
      }

      if (!attemptResult.error) {
        // Fold path: the summary is the single message.start, emitted by the
        // context.compacted handler below. Emitting an empty start here would
        // let the client's per-ID dedup drop the summary-bearing one.
        if (!foldedAttemptResult) ensureAssistantMessage()
        result = attemptResult
        const usage = attemptResult.usage
        emitPluginHook('llm.completed', {
          sessionId,
          data: {
            providerId:
              config.providerManager?.getActiveProviderId?.() ?? config.providerManager?.getActiveProvider?.()?.id,
            model: attemptClient.getModel(),
            finishReason: attemptResult.finishReason,
            promptTokens: usage.promptTokens,
            completionTokens: usage.completionTokens,
            totalTokens: usage.totalTokens,
            ...(usage.cachedPromptTokens !== undefined && {
              cachedPromptTokens: usage.cachedPromptTokens,
            }),
            ...(usage.cacheWriteTokens !== undefined && {
              cacheWriteTokens: usage.cacheWriteTokens,
            }),
            ...(usage.cacheSource !== undefined && { cacheSource: usage.cacheSource }),
            toolCalls: attemptResult.toolCalls.length,
          },
        })
        break
      }

      // ---- LLM failure ----
      // Case 2: content was streamed → finalize the partial bubble and append
      // ONE visible continuation prompt; the retry rebuilds context from the
      // store (which already includes the partial + continuation).
      if (assistantMessageStarted && !continuationAppended) {
        append(createMessageDoneEvent(assistantMsgId, { partial: true }))
        onMessage?.(createChatMessageUpdatedMessage(assistantMsgId, { isStreaming: false, partial: true }))
        const continueMsgId = crypto.randomUUID()
        append(
          createMessageStartEvent(continueMsgId, 'user', CONTINUE_AFTER_STREAM_ERROR_PROMPT, {
            ...(currentWindowMessageOptions ?? {}),
            isSystemGenerated: true,
            messageKind: 'correction',
          }),
        )
        append({ type: 'message.done', data: { messageId: continueMsgId } })
        continuationAppended = true
      }

      if (signal?.aborted) throw new Error('Aborted')

      // Context overflow: the prompt (including tool results) plus the requested
      // maxTokens exceeds the model's window. The error is deterministic, so
      // retry immediately with a reduced maxTokens instead of waiting out backoff.
      if (isContextLengthError(attemptResult.error) && contextRetryCount < MAX_CONTEXT_LENGTH_RETRIES) {
        contextRetryCount += 1
        // Safety net: when the server reports a token count far above our
        // estimate, the char-based budget was blind to the real size
        // (markup-heavy output). Halving maxTokens only shrinks the output
        // budget — the oversized prompt is sent again unchanged. Re-truncate
        // the largest tool result proportionally to the reported count and
        // retry, fixing the request itself.
        const parsed = parseContextLengthError(attemptResult.error)
        if (parsed.serverLimit !== undefined) {
          const effectiveWindow = sessionManager.getCurrentModelContext(sessionId, config.mode)
          if (parsed.serverLimit < effectiveWindow) {
            sessionManager.applyDiscoveredContextCap(sessionId, config.mode, parsed.serverLimit)
          }
        }
        const estimatedRequestTokens = previousContextTokens + pendingToolResultTokens
        if (
          parsed.actualTokens !== undefined &&
          estimatedRequestTokens > 0 &&
          parsed.actualTokens > estimatedRequestTokens * 1.2
        ) {
          const conversation = await config.getConversationMessages()
          let largest: RequestContextMessage | undefined
          for (const m of conversation) {
            if (m.role !== 'tool' || !m.toolCallId) continue
            if (!largest || m.content.length > largest.content.length) largest = m
          }
          if (largest?.toolCallId) {
            const len = largest.content.length
            const newLen = Math.max(
              Math.floor(len * 0.1),
              Math.floor((len * estimatedRequestTokens) / parsed.actualTokens),
            )
            const parentMessageId = findToolResultParentMessageId(sessionId, largest.toolCallId)
            if (parentMessageId) {
              const ctxWindow = sessionManager.getCurrentModelContext(sessionId, config.mode)
              append(
                createToolResultEvent(parentMessageId, largest.toolCallId, {
                  success: true,
                  output: largest.content.slice(0, newLen),
                  durationMs: 0,
                  truncated: true,
                  metadata: {
                    truncatedReason: 'context_limit',
                    estimatedTokens: Math.round(len / CHARS_PER_TOKEN),
                    keptTokens: Math.ceil(newLen / CHARS_PER_TOKEN),
                    remainingContextTokens:
                      ctxWindow - previousContextTokens - pendingToolResultTokens - OUTPUT_RESERVE_TOKENS,
                    ctxWindow,
                    currentTokens: previousContextTokens,
                    estimatedResultTokens: pendingToolResultTokens,
                    reserveTokens: OUTPUT_RESERVE_TOKENS,
                  },
                }),
              )
              pendingToolResultTokens = Math.max(
                0,
                pendingToolResultTokens - Math.ceil((len - newLen) / CHARS_PER_TOKEN),
              )
              logger.warn('Context length error: re-truncated largest tool result to reported size', {
                sessionId,
                toolCallId: largest.toolCallId,
                originalChars: len,
                keptChars: newLen,
                reportedTokens: parsed.actualTokens,
                estimatedTokens: estimatedRequestTokens,
                attempt: contextRetryCount,
              })
              continue
            }
          }
        }
        logger.warn('Context length error: retrying with reduced maxTokens', {
          ...computeContextBreakdown(
            sessionManager,
            sessionId,
            config.mode,
            result,
            pendingToolResultTokens,
            attemptResult.error,
          ),
          attempt: contextRetryCount,
        })
        const currentMax = modelSettings?.maxTokens ?? currentMaxTokensOverride ?? profileDefaultMaxTokens
        currentMaxTokensOverride = Math.max(256, Math.floor(currentMax / 2))
        continue
      }

      // Backoff decision — the shared LLMRetryPolicy (same defaults as workflows).
      requestFailures += 1
      if (requestFirstFailureAt === 0) {
        requestFirstFailureAt = Date.now()
      }
      const decision = evaluateLLMRetry(requestFailures, requestFirstFailureAt, Date.now(), retryPolicy)
      if (!decision.retry) {
        if (!config.subAgentMetadata) {
          recordLLMFailure(sessionId)
          config.onMessage?.(createChatLLMRetryFailedMessage(attemptResult.error, requestFailures))
        }
        return { failed: { error: attemptResult.error } }
      }
      if (!config.subAgentMetadata) {
        const context = isContextLengthError(attemptResult.error)
          ? computeContextBreakdown(
              sessionManager,
              sessionId,
              config.mode,
              result,
              pendingToolResultTokens,
              attemptResult.error,
            )
          : undefined
        config.onMessage?.(createChatLLMRetryMessage(decision.attempt, decision.delayMs, attemptResult.error, context))
      }
      const waitResult = await sleepThroughRetryBackoff(decision.delayMs, sessionId, signal)
      if (waitResult === 'aborted') throw new Error('Aborted')
      // Loop: rebuild the request — case 1 uses the same context, case 2 picks
      // up the persisted partial + continuation.
    }

    // Success — clear any recorded failure so a later chat.retry is rejected.
    if (!config.subAgentMetadata) {
      clearLLMFailure(sessionId)
    }

    // Check if a retry pattern matched mid-stream
    if (result.patternMatch) {
      if (!retryLimiter.canRetry()) {
        append({
          type: 'chat.error',
          data: {
            error: serverT(
              {
                en: 'Auto-retry limit exceeded after {{count}} retries',
                fr: 'Limite de relance automatique dépassée après {{count}} tentatives',
              },
              { count: retryLimiter.maxRetries() },
            ),
            recoverable: false,
          },
        })
        append(createChatDoneEvent(assistantMsgId, 'error', undefined, agentType))
        throw new Error('Auto-retry limit exceeded')
      }
      retryLimiter.increment()
      lastPatternMatch = {
        pattern: result.patternMatch.pattern,
        field: result.patternMatch.field,
        matchedContent: result.patternMatch.matchedContent,
      }

      // Emit pattern.retry event
      append({
        type: 'pattern.retry',
        data: {
          messageId: assistantMsgId,
          pattern: result.patternMatch.pattern,
          field: result.patternMatch.field,
          attempt: retryLimiter.count(),
          maxAttempts: retryLimiter.maxRetries(),
          matchedContent: result.patternMatch.matchedContent,
        },
      })

      // Emit system message showing what matched
      const matchMsgId = crypto.randomUUID()
      const matchMessage = `Pattern "${result.patternMatch.pattern}" matched — auto-retry #${retryLimiter.count()}`
      append(
        createMessageStartEvent(matchMsgId, 'user', matchMessage, {
          ...(currentWindowMessageOptions ?? {}),
          isSystemGenerated: true,
          messageKind: 'correction',
        }),
      )
      append({ type: 'message.done', data: { messageId: matchMsgId } })

      continue
    }

    if (result.aborted) {
      // Only finalize if the assistant message was actually started (a turn
      // aborted during the backoff wait never created one).
      if (assistantMessageStarted) {
        emitPartialDoneEvents(sessionId, assistantMsgId, statsIdentity, mode, turnMetrics, append, agentType)
      }
      throw new Error('Aborted')
    }

    // The retry loop above guarantees `result` has no error — record usage and
    // update the context size.
    turnMetrics.addLLMCall(
      result.timing,
      result.usage.promptTokens,
      result.usage.completionTokens,
      previousContextTokens,
      result.modelParams,
      result.usage,
      prefillMeasurement,
      lastPrefillSnapshot?.slotId ?? prefillIdentity?.slotId,
      lastPrefillSnapshot?.taskId ?? prefillIdentity?.taskId,
    )
    // Accumulate wall-clock thinking time across LLM attempts in this turn.
    if (result.thinkingDurationMs !== undefined) {
      turnMetrics.addThinkingTime(result.thinkingDurationMs)
    }
    // Stream the running turn totals to the client so the sidebar can build
    // dynamically as each LLM call completes. Sub-agent turns run inside the
    // parent turn — their stats would clobber the parent's live numbers, so
    // only top-level turns broadcast.
    if (!config.subAgentMetadata) {
      emitLiveTurnStats(turnMetrics, statsIdentity, mode, config.onMessage)
    }
    sessionManager.setCurrentContextSize(
      sessionId,
      result.usage.promptTokens,
      result.usage.completionTokens,
      config.subAgentMetadata?.subAgentId,
    )
    pendingToolResultTokens = 0
    currentMaxTokensOverride = undefined

    // Re-arm (post-turn): same rule as the pre-call check, with the fresh
    // usage just recorded.
    if (compactionBlocked) {
      const { tokens: rearmTokens, window: rearmWindow } = contextTokensAndWindow()
      if (rearmWindow > 0 && rearmWindow - rearmTokens >= COMPACTION_HEADROOM_TOKENS) {
        compactionBlocked = false
        compactionAttempts = 0
      }
    }

    // Check compaction threshold with fresh promptTokens from LLM.
    // When exceeded, append compaction prompt and let the next iteration
    // handle summarization — same agent, same loop, no nested call.
    if (!compacting && !compactionBlocked) {
      const { tokens: compactionTokens, window: compactionWindow } = contextTokensAndWindow()
      if (
        shouldCompact(
          compactionTokens,
          compactionWindow,
          sessionManager.getModelCompactionThreshold(sessionId, config.mode) ??
            runtimeConfig.context.compactionThreshold,
        )
      ) {
        // Finalize the assistant message that just completed so the frontend
        // closes it — compaction takes over the turn and this message must
        // not be left streaming.
        const interimStats = turnMetrics.buildStats(statsIdentity, mode)
        append(
          createMessageDoneEvent(assistantMsgId, {
            segments: result.segments,
            stats: interimStats,
          }),
        )
        onMessage?.(createChatMessageUpdatedMessage(assistantMsgId, { isStreaming: false }))
        compactionPromptMsgId = appendCompactionPrompt(sessionId, append, config.subAgentMetadata)
        compacting = true
        compactionAttempts += 1
        compactionToolCallRejections = 0
        compactionFoldSteps = undefined
        continue
      }
    }

    if (!compacting && result.finishReason === 'length' && result.toolCalls.length === 0) {
      if (truncationRetryCount < MAX_TRUNCATION_RETRIES) {
        truncationRetryCount += 1
        const currentMaxTokens =
          result.modelParams?.maxTokens ?? getModelProfile(resolveClient().getModel()).defaultMaxTokens
        const promptTokens = result.usage.promptTokens
        const contextWindow = sessionManager.getCurrentModelContext(sessionId, config.mode)
        const newMaxTokens = Math.min(
          Math.floor(currentMaxTokens * 1.5),
          Math.max(256, contextWindow - promptTokens - OUTPUT_RESERVE_TOKENS),
        )
        currentMaxTokensOverride = newMaxTokens
        // Finalize the truncated assistant message so the frontend properly closes it
        const interimStats = turnMetrics.buildStats(statsIdentity, mode)
        append(
          createMessageDoneEvent(assistantMsgId, {
            segments: result.segments,
            stats: interimStats,
          }),
        )
        // Tell the frontend to fold the streaming message back into messages
        onMessage?.(createChatMessageUpdatedMessage(assistantMsgId, { isStreaming: false }))
        // Emit continue message to event store so getConversationMessages picks it up next iteration
        // We don't broadcast it via WebSocket, so the frontend won't see it
        const continueMsgId = crypto.randomUUID()
        append(
          createMessageStartEvent(
            continueMsgId,
            'user',
            'Continue your previous response exactly where you left off.',
            {
              ...(currentWindowMessageOptions ?? {}),
              isSystemGenerated: true,
            },
          ),
        )
        append({ type: 'message.done', data: { messageId: continueMsgId } })
        continue
      } else {
        // Exhausted retries, emit truncated
        const stats = turnMetrics.buildStats(statsIdentity, mode)
        append(
          createMessageDoneEvent(assistantMsgId, {
            segments: result.segments,
            stats,
            partial: true,
          }),
        )
        append(createChatDoneEvent(assistantMsgId, 'truncated', stats, agentType))
        break
      }
    }

    // A complete (non-truncated) summary counts even when the model appends
    // tool calls to it — many models end a summary with a habit tool call
    // (e.g. step_done). Accepting it here is what makes compaction terminate:
    // rejecting would discard a valid summary and re-ask forever.
    const compactionSummaryCandidate = compacting ? result.content?.trim() || result.thinkingContent?.trim() || '' : ''
    const acceptCompactionSummary =
      compacting &&
      compactionSummaryCandidate.length >= MIN_COMPACTION_SUMMARY_LENGTH &&
      result.finishReason !== 'length'

    if (result.toolCalls.length > 0 && !acceptCompactionSummary) {
      if (compacting) {
        compactionToolCallRejections += 1
        if (compactionToolCallRejections > MAX_COMPACTION_TOOLCALL_REJECTIONS) {
          // Rejection cap exceeded: abort compaction and continue with the
          // full context, mirroring the empty-summary path.
          append({
            type: 'chat.error',
            data: {
              error: serverT({
                en: 'Compaction failed: the model kept emitting tool calls instead of a summary, continuing with full context',
                fr: "La compaction a échoué : le modèle émet des appels d'outils au lieu d'un résumé, poursuite avec le contexte complet",
              }),
              recoverable: true,
            },
          })
          logger.warn('Compaction aborted after repeated tool calls', {
            sessionId,
            compactionToolCallRejections,
          })
          tombstoneMessageEvents(sessionId, [compactionPromptMsgId ?? '', assistantMsgId])
          compactionBlocked = true
          compacting = false
          backstopTrimIfOverfull()
          if (config.initialCompacting) {
            append(createChatDoneEvent(assistantMsgId, 'complete', undefined, agentType))
            break
          }
          continue
        }
        // Tombstone the rejected tool-call-only message so it cannot pollute
        // the next LLM request's context as an empty assistant turn (mirrors
        // the empty-summary path). Live clients keep showing it until reload
        // — there is no "message removed" event, same accepted divergence.
        tombstoneMessageEvents(sessionId, [assistantMsgId])
        const rejectionMsgId = crypto.randomUUID()
        append(
          createMessageStartEvent(
            rejectionMsgId,
            'user',
            `Tool calls are not possible at this stage. STOP and produce a summary for compaction purposes NOW:

${COMPACTION_PROMPT}`,
            {
              ...(currentWindowMessageOptions ?? {}),
              isSystemGenerated: true,
              messageKind: 'correction',
              ...subAgentTags(),
            },
          ),
        )
        append({ type: 'message.done', data: { messageId: rejectionMsgId } })
        // The nudge is a one-shot signal: tombstone it so repeated tool calls
        // during compaction cannot pile up context (the compaction prompt
        // already in context is what drives the summary).
        tombstoneMessageEvents(sessionId, [rejectionMsgId])
        retryLimiter.reset()
        continue
      }

      append(
        createMessageDoneEvent(assistantMsgId, {
          segments: result.segments,
        }),
      )

      try {
        const batchContext: ToolBatchContext = {
          toolRegistry,
          sessionManager,
          sessionId,
          workdir: sessionManager.getEffectiveWorkdir(sessionId),
          turnMetrics,
          signal,
          onMessage,
          llmClient: resolveClient(),
          statsIdentity,
          onToolExecuted: config.onToolExecuted,
        }
        if (session.dangerLevel) {
          batchContext.dangerLevel = session.dangerLevel
        }
        // Fresh per iteration: `session` was re-required from the DB above, so a
        // mid-turn toggle of night mode takes effect on this very batch.
        if (session.nightMode) {
          batchContext.nightMode = true
        }
        if (config.subAgentMetadata) {
          batchContext.isSubAgent = true
        }
        if (config.providerManager) {
          batchContext.providerManager = config.providerManager
        }
        batchContext.agentTimeout = getRuntimeConfig().agent.toolTimeout
        batchContext.allowParallelSubAgents = getSetting(SETTINGS_KEYS.AGENT_ALLOW_PARALLEL_SUB_AGENTS) === 'true'
        const batchResult = await executeTools(assistantMsgId, result.toolCalls, batchContext, append)

        // Measured backstop: measure the real prompt size (backend tokenizer
        // when available, dense 2.4 ratio otherwise) and, if the tool results
        // would overflow the window, iteratively truncate them (re-measuring
        // after each pass) until prompt + reserve fits. Enforces the hard
        // invariant max_tokens = window − measured_prompt − 2048 (floor 256).
        const usedTokens = result.usage.promptTokens + result.usage.completionTokens
        const ctxWindow = sessionManager.getCurrentModelContext(sessionId, config.mode)
        const backstopClient = resolveClient()
        const backstop = await applyMeasuredBackstop({
          toolMessages: batchResult.toolMessages,
          usedTokens,
          contextWindow: ctxWindow,
          ...(backstopClient.tokenize ? { tokenize: backstopClient.tokenize } : {}),
          model: backstopClient.getModel(),
        })
        // Hard invariant for the next LLM call: `availableForOutput` (computed
        // at the top of the next round) folds this measured tool size into
        // max(256, window − measured_prompt − 2048). We deliberately do NOT set
        // currentMaxTokensOverride here — that would pin max_tokens and defeat
        // the per-round clamp against the user's requested maxTokens.
        pendingToolResultTokens = backstop.measuredToolTokens
        if (backstop.truncated) {
          logger.warn('Measured backstop: truncated tool results to fit context window', {
            sessionId,
            ctxWindow,
            currentTokens: usedTokens,
            measuredPromptTokens: backstop.measuredPromptTokens,
            measuredResultTokens: backstop.measuredToolTokens,
            reserveTokens: OUTPUT_RESERVE_TOKENS,
            maxTokens: backstop.maxTokens,
          })
          batchResult.toolMessages.forEach((msg, idx) => {
            const newContent = backstop.contents[idx]
            if (newContent === undefined || newContent === msg.content) return
            msg.content = newContent
            const execResult = batchResult.executedResults.find((e) => e.toolCall.id === msg.toolCallId)
            if (!execResult) return
            // The re-appended tool.result must render the truncated content
            // byte-identically to the message sent to the LLM — the fold
            // replaces the original result with it (last event wins), so the
            // next request carries one truncated message per call, never the
            // full output.
            execResult.toolResult.output = newContent
            delete execResult.toolResult.error
            execResult.toolResult.truncated = true
            execResult.toolResult.metadata = {
              ...execResult.toolResult.metadata,
              truncatedReason: 'context_limit',
              measuredPromptTokens: backstop.measuredPromptTokens,
              measuredResultTokens: backstop.measuredToolTokens,
              maxTokens: backstop.maxTokens,
              remainingContextTokens: backstop.maxTokens,
              ctxWindow,
              currentTokens: usedTokens,
              reserveTokens: OUTPUT_RESERVE_TOKENS,
            }
            append(createToolResultEvent(assistantMsgId, execResult.toolCall.id, execResult.toolResult))
          })
        }

        if (batchResult.stepDoneCalled) {
          emitDoneAndBreak(
            assistantMsgId,
            result.segments,
            statsIdentity,
            mode,
            turnMetrics,
            append,
            onMessage,
            'step_done',
            agentType,
          )
          break
        }
        if (batchResult.returnValueContent) {
          returnValueContent = batchResult.returnValueContent
          returnValueResult = batchResult.returnValueResult
          if (config.breakOnReturnValue) {
            emitDoneAndBreak(
              assistantMsgId,
              result.segments,
              statsIdentity,
              mode,
              turnMetrics,
              append,
              onMessage,
              'complete',
              agentType,
            )
            break
          }
        }
        if (batchResult.returnValueResult) {
          returnValueResult = batchResult.returnValueResult
        }
      } catch (error) {
        if (error instanceof Error && error.message === 'Aborted') {
          emitPartialDoneEvents(sessionId, assistantMsgId, statsIdentity, mode, turnMetrics, append, agentType)
          throw error
        }
        throw error
      }

      if (signal?.aborted) {
        emitPartialDoneEvents(sessionId, assistantMsgId, statsIdentity, mode, turnMetrics, append, agentType)
        throw new Error('Aborted')
      }

      if (!config.subAgentMetadata) {
        void drainQueue(sessionManager, sessionId, append, onMessage)
      }

      retryLimiter.reset()
      continue
    }

    if (compacting) {
      const summary = result.content?.trim() || result.thinkingContent?.trim() || ''
      if (summary.length < MIN_COMPACTION_SUMMARY_LENGTH) {
        append({
          type: 'chat.error',
          data: {
            error: serverT({
              en: 'Compaction produced an empty or too short summary, continuing with full context',
              fr: 'La compaction a produit un résumé vide ou trop court, poursuite avec le contexte complet',
            }),
            recoverable: true,
          },
        })
        logger.warn('Compaction produced an empty or too short summary, continuing', {
          sessionId,
          summaryLength: summary.length,
        })
        tombstoneMessageEvents(sessionId, [compactionPromptMsgId ?? '', assistantMsgId])
        if (compactionAttempts >= MAX_COMPACTION_ATTEMPTS) compactionBlocked = true
        compacting = false
        backstopTrimIfOverfull()
        if (config.initialCompacting) {
          append(createChatDoneEvent(assistantMsgId, 'complete', undefined, agentType))
          break
        }
        continue
      }

      // A truncated summary (the model hit its output limit) would replace the
      // whole context with a fragment — detect it and keep the full context
      // instead. Mirrors the empty-summary path above.
      if (result.finishReason === 'length') {
        append({
          type: 'chat.error',
          data: {
            error: serverT({
              en: 'Compaction summary was truncated, continuing with full context',
              fr: 'Le résumé de compaction a été tronqué, poursuite avec le contexte complet',
            }),
            recoverable: true,
          },
        })
        logger.warn('Compaction summary was truncated, continuing', { sessionId })
        tombstoneMessageEvents(sessionId, [compactionPromptMsgId ?? '', assistantMsgId])
        if (compactionAttempts >= MAX_COMPACTION_ATTEMPTS) compactionBlocked = true
        compacting = false
        backstopTrimIfOverfull()
        if (config.initialCompacting) {
          append(createChatDoneEvent(assistantMsgId, 'complete', undefined, agentType))
          break
        }
        continue
      }

      if (result.toolCalls.length > 0) {
        logger.debug('Compaction summary accepted; dropping accompanying tool calls', {
          sessionId,
          toolCalls: result.toolCalls.map((tc) => ({ id: tc.id, name: tc.name })),
        })
      }

      // The new context window starts fresh — apply the current system prompt
      // + tools so they are canonical and never stale there. Best-effort: a
      // rebuild failure must not break the compaction itself. Top-level only:
      // a sub-agent compaction must never rebuild the parent's cached context
      // or reinject the parent's reminder.
      if (!config.subAgentMetadata) {
        try {
          await config.rebuildCachedContext?.()
        } catch (error) {
          logger.error('Failed to rebuild cached context after compaction', {
            sessionId,
            error: error instanceof Error ? error.message : String(error),
          })
        }
      }

      const closedWindowId = getCurrentContextWindowId(sessionId) ?? ''
      // Sub-agent compaction is scoped: it stays in the current window (the
      // parent's window must not rotate), so no fresh window id is minted.
      const newWindowId = config.subAgentMetadata ? closedWindowId : crypto.randomUUID()
      const tokenCountAtClose = result.usage.promptTokens

      append({
        type: 'context.compacted',
        data: {
          closedWindowId,
          newWindowId,
          beforeTokens: tokenCountAtClose,
          afterTokens: 0,
          summary,
          ...subAgentTags(),
        },
      })

      append({
        type: 'message.start',
        data: {
          messageId: assistantMsgId,
          role: 'assistant',
          content: summary,
          contextWindowId: newWindowId,
          isCompactionSummary: true,
          metadata: {
            type: 'compaction',
            name: 'Compaction',
            color: '#64748b',
            foldSteps: compactionFoldSteps ?? 1,
          },
          ...subAgentTags(),
        },
      })
      append(createMessageDoneEvent(assistantMsgId, { stats: turnMetrics.buildStats(statsIdentity, mode) }))
      append(createChatDoneEvent(assistantMsgId, 'complete', undefined, agentType))

      // Sub-agent compaction: emit a fresh-context marker so the chatfeed
      // shows a new window boundary — mirrors the reinjected agent reminder
      // the top-level agent gets after compaction. Purely visual (excluded
      // from LLM context), scoped to the sub-agent.
      if (config.subAgentMetadata) {
        const freshMsgId = crypto.randomUUID()
        append(
          createMessageStartEvent(
            freshMsgId,
            'user',
            `Fresh Context - ${config.subAgentMetadata.subAgentName ?? config.subAgentMetadata.subAgentType} Sub-Agent`,
            {
              ...(currentWindowMessageOptions ?? {}),
              isSystemGenerated: true,
              messageKind: 'context-reset',
              ...subAgentTags(),
            },
          ),
        )
        append({ type: 'message.done', data: { messageId: freshMsgId } })
      }

      // Reinject the user's most recent questions verbatim into the new
      // window (top-level only). The summary can truncate them mid-sentence
      // (requests, file paths, ...); re-adding them verbatim guarantees the
      // agent keeps the user's actual recent asks.
      if (!config.subAgentMetadata) {
        const questions = findLastUserMessages(sessionId, COMPACTION_PRESERVED_USER_MESSAGES)
        for (const question of questions) {
          const continuationMsgId = crypto.randomUUID()
          append(
            createMessageStartEvent(continuationMsgId, 'user', question, {
              contextWindowId: newWindowId,
              isSystemGenerated: true,
              messageKind: 'context-continuation',
              metadata: { type: 'compaction', name: 'Continuation', color: '#64748b' },
            }),
          )
          append({ type: 'message.done', data: { messageId: continuationMsgId } })
        }
        config.injectContinuationReminder?.()
        config.injectWorkspaceReminder?.()
      }
      compacting = false

      // Manual compaction (initialCompacting) is a one-shot operation — break after done.
      // Auto-compaction continues the loop for subsequent user messages.
      if (config.initialCompacting) break
      continue
    }

    // If sub-agent finished without calling return_value, nudge and retry
    if (config.requireReturnValue && !returnValueContent) {
      const maxNudges = config.maxReturnValueNudges ?? 10
      if (returnValueNudgeCount < maxNudges) {
        returnValueNudgeCount++
        const nudgeMsgId = crypto.randomUUID()
        append(
          createMessageStartEvent(
            nudgeMsgId,
            'user',
            'You must call return_value with a summary of your findings before finishing. Call return_value now.',
            {
              ...(currentWindowMessageOptions ?? {}),
              isSystemGenerated: true,
              messageKind: 'correction',
              ...subAgentTags(),
            },
          ),
        )
        append({ type: 'message.done', data: { messageId: nudgeMsgId } })
        continue
      }
    }

    const stats = turnMetrics.buildStats(statsIdentity, mode)
    // Tracked context size (prompt+completion) right after this turn — carries
    // the same value in the stream (message.done) and the snapshot (fetch) so
    // the frontend can show a per-message context-state chip with parity.
    const contextTokensAfter = config.subAgentMetadata
      ? (sessionManager.getSubAgentContextTokens?.(config.subAgentMetadata.subAgentId) ?? 0)
      : sessionManager.getContextState(sessionId).currentTokens
    append(
      createMessageDoneEvent(assistantMsgId, {
        segments: result.segments,
        stats,
        contextTokensAfter,
      }),
    )
    append(createChatDoneEvent(assistantMsgId, 'complete', stats, agentType))

    break
  }

  return {
    ...(returnValueContent ? { returnValueContent } : {}),
    ...(returnValueResult ? { returnValueResult } : {}),
  }
}

export { CONTINUE_PROMPT, CONTINUE_AFTER_STREAM_ERROR_PROMPT } from './prompts.js'
