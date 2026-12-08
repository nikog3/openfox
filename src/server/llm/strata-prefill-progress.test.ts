import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  selectStrataSlot,
  fetchStrataBusySnapshot,
  startStrataPrefillProgressPolling,
  type StrataSlotView,
} from './strata-prefill-progress.js'

function readingSlot(slot: number, promptTokens: number, promptRead: number): StrataSlotView {
  return { slot, state: 'reading', prompt_tokens: promptTokens, prompt_read: promptRead }
}

function decodingSlot(slot: number, promptTokens: number): StrataSlotView {
  return { slot, state: 'decoding', prompt_tokens: promptTokens, generated: 10 }
}

function idleSlot(slot: number): StrataSlotView {
  return { slot, state: 'idle' }
}

function metricsResponse(slots: StrataSlotView[]) {
  return Response.json({ live: { state: 'prefill', slots } })
}

describe('selectStrataSlot', () => {
  it('adopts a single reading slot', () => {
    const slot = selectStrataSlot([readingSlot(0, 20000, 100)], 20000)
    expect(slot?.slot).toBe(0)
  })

  it('rejects a lone slot whose size is implausible', () => {
    const slot = selectStrataSlot([readingSlot(0, 100, 50)], 20000)
    expect(slot).toBeNull()
  })

  it('adopts a lone slot when the expected size is unknown', () => {
    const slot = selectStrataSlot([readingSlot(0, 100, 50)], 0)
    expect(slot?.slot).toBe(0)
  })

  it('picks the slot closest to the expected size', () => {
    const slot = selectStrataSlot([readingSlot(0, 50000, 0), readingSlot(1, 20000, 0)], 20000)
    expect(slot?.slot).toBe(1)
  })

  it('returns null when two slots are size-ambiguous', () => {
    const slot = selectStrataSlot([readingSlot(0, 20000, 0), readingSlot(1, 20100, 0)], 20000)
    expect(slot).toBeNull()
  })

  it('excludes slots already busy before the request', () => {
    const slot = selectStrataSlot([readingSlot(0, 20000, 0)], 20000, new Set([0]))
    expect(slot).toBeNull()
  })

  it('excludes slots claimed by other pollers', () => {
    const slot = selectStrataSlot([readingSlot(0, 20000, 0)], 20000, undefined, new Set([0]))
    expect(slot).toBeNull()
  })

  it('ignores slots without prompt_tokens and non-reading slots', () => {
    const slots: StrataSlotView[] = [{ slot: 0, state: 'reading' }, decodingSlot(1, 20000), idleSlot(2)]
    const slot = selectStrataSlot(slots, 20000)
    expect(slot).toBeNull()
  })
})

describe('fetchStrataBusySnapshot', () => {
  it('returns the indices of reading slots', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      metricsResponse([readingSlot(0, 20000, 100), decodingSlot(1, 30000), idleSlot(2)]),
    )
    const snapshot = await fetchStrataBusySnapshot('http://strata-busy-1.test/v1', undefined, undefined, fetchImpl)
    expect(snapshot?.busySlots).toEqual(new Set([0]))
    expect(snapshot?.soloBusyTotal).toBeUndefined()
  })

  it('returns an empty set when no slot is reading', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => metricsResponse([idleSlot(0), decodingSlot(1, 100)]))
    const snapshot = await fetchStrataBusySnapshot('http://strata-busy-2.test/v1', undefined, undefined, fetchImpl)
    expect(snapshot?.busySlots).toEqual(new Set())
  })

  it('captures the live block total when the solo server is reading', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({ live: { state: 'reading', prompt_read: 1000, prompt_total: 15000 } }),
    )
    const snapshot = await fetchStrataBusySnapshot('http://strata-busy-3.test/v1', undefined, undefined, fetchImpl)
    expect(snapshot?.busySlots).toBeUndefined()
    expect(snapshot?.soloBusyTotal).toBe(15000)
  })

  it('returns an empty snapshot when the solo server is idle', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ live: { state: 'idle' } }))
    const snapshot = await fetchStrataBusySnapshot('http://strata-busy-4.test/v1', undefined, undefined, fetchImpl)
    expect(snapshot).toEqual({})
  })

  it('sends the Authorization header when an api key is set', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => metricsResponse([]))
    await fetchStrataBusySnapshot('http://strata-busy-5.test/v1', 'secret', undefined, fetchImpl)
    const init = fetchImpl.mock.calls[0]?.[1]
    expect((init?.headers as Record<string, string>)?.['Authorization']).toBe('Bearer secret')
  })

  it('sends no Authorization header without an api key', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => metricsResponse([]))
    await fetchStrataBusySnapshot('http://strata-busy-6.test/v1', undefined, undefined, fetchImpl)
    const init = fetchImpl.mock.calls[0]?.[1]
    expect((init?.headers as Record<string, string> | undefined)?.['Authorization']).toBeUndefined()
  })

  it('returns null on an HTTP error', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response('unauthorized', { status: 401 }))
    const snapshot = await fetchStrataBusySnapshot('http://strata-busy-7.test/v1', undefined, undefined, fetchImpl)
    expect(snapshot).toBeNull()
  })

  it('returns null when the payload has no live block', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({}))
    const snapshot = await fetchStrataBusySnapshot('http://strata-busy-8.test/v1', undefined, undefined, fetchImpl)
    expect(snapshot).toBeNull()
  })

  it('probes the version-stripped root /metrics', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => metricsResponse([]))
    await fetchStrataBusySnapshot('http://strata-busy-9.test/v1/', undefined, undefined, fetchImpl)
    expect(fetchImpl.mock.calls[0]?.[0]).toBe('http://strata-busy-9.test/metrics')
  })
})

describe('startStrataPrefillProgressPolling', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('emits progress snapshots while the tracked slot reads', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(metricsResponse([readingSlot(0, 20000, 0)]))
      .mockResolvedValueOnce(metricsResponse([readingSlot(0, 20000, 5000)]))
      .mockResolvedValueOnce(metricsResponse([readingSlot(0, 20000, 15000)]))
    const onProgress = vi.fn()
    const stop = startStrataPrefillProgressPolling({
      serverBaseUrl: 'http://strata-poll-1.test/v1',
      expectedPromptTokens: 20000,
      onProgress,
      intervalMs: 100,
      fetchImpl,
    })
    try {
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(100)
      await vi.advanceTimersByTimeAsync(100)
      expect(onProgress).toHaveBeenCalledTimes(3)
      const first = onProgress.mock.calls[0]?.[0]
      expect(first).toMatchObject({ promptTokens: 20000, processedTokens: 0, percent: 0, slotId: 0 })
      const second = onProgress.mock.calls[1]?.[0]
      expect(second).toMatchObject({ processedTokens: 5000, percent: 25, slotId: 0 })
      expect(second?.speedTps).toBeGreaterThan(0)
      const third = onProgress.mock.calls[2]?.[0]
      expect(third).toMatchObject({ processedTokens: 15000, percent: 75, slotId: 0 })
    } finally {
      stop()
    }
  })

  it('reports completion when the tracked slot leaves reading', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(metricsResponse([readingSlot(0, 20000, 5000)]))
      .mockResolvedValueOnce(metricsResponse([decodingSlot(0, 20000)]))
    const onProgress = vi.fn()
    const onComplete = vi.fn()
    const stop = startStrataPrefillProgressPolling({
      serverBaseUrl: 'http://strata-poll-2.test/v1',
      expectedPromptTokens: 20000,
      onProgress,
      onComplete,
      intervalMs: 100,
      fetchImpl,
    })
    try {
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(100)
      expect(onProgress).toHaveBeenCalledTimes(1)
      expect(onComplete).toHaveBeenCalledTimes(1)
      expect(onComplete.mock.calls[0]?.[0]).toMatchObject({ processedTokens: 20000, slotId: 0 })
      expect(onComplete.mock.calls[0]?.[0]?.prefillTimeMs).toBeGreaterThanOrEqual(0)
      expect(fetchImpl).toHaveBeenCalledTimes(2)
    } finally {
      stop()
    }
  })

  it('sends the Authorization header when an api key is set', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => metricsResponse([idleSlot(0)]))
    const stop = startStrataPrefillProgressPolling({
      serverBaseUrl: 'http://strata-poll-3.test/v1',
      expectedPromptTokens: 100,
      onProgress: vi.fn(),
      apiKey: 'secret',
      intervalMs: 100,
      fetchImpl,
    })
    try {
      await vi.advanceTimersByTimeAsync(0)
      const init = fetchImpl.mock.calls[0]?.[1]
      expect((init?.headers as Record<string, string>)?.['Authorization']).toBe('Bearer secret')
    } finally {
      stop()
    }
  })

  it('stops silently after consecutive failures (401)', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response('unauthorized', { status: 401 }))
    const onProgress = vi.fn()
    const onComplete = vi.fn()
    const stop = startStrataPrefillProgressPolling({
      serverBaseUrl: 'http://strata-poll-4.test/v1',
      expectedPromptTokens: 100,
      onProgress,
      onComplete,
      intervalMs: 100,
      maxConsecutiveFailures: 2,
      fetchImpl,
    })
    try {
      await vi.advanceTimersByTimeAsync(500)
      expect(fetchImpl).toHaveBeenCalledTimes(2)
      expect(onProgress).not.toHaveBeenCalled()
      expect(onComplete).not.toHaveBeenCalled()
    } finally {
      stop()
    }
  })

  it('abandons tracking when the slot identity changes (prompt_tokens)', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(metricsResponse([readingSlot(0, 20000, 0)]))
      .mockResolvedValueOnce(metricsResponse([readingSlot(0, 30000, 0)]))
    const onProgress = vi.fn()
    const onComplete = vi.fn()
    const stop = startStrataPrefillProgressPolling({
      serverBaseUrl: 'http://strata-poll-5.test/v1',
      expectedPromptTokens: 20000,
      onProgress,
      onComplete,
      intervalMs: 100,
      fetchImpl,
    })
    try {
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(100)
      await vi.advanceTimersByTimeAsync(300)
      expect(onProgress).toHaveBeenCalledTimes(1)
      expect(onComplete).not.toHaveBeenCalled()
      expect(fetchImpl).toHaveBeenCalledTimes(2)
    } finally {
      stop()
    }
  })

  it('stops when the tracked slot disappears', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(metricsResponse([readingSlot(0, 20000, 0)]))
      .mockResolvedValueOnce(metricsResponse([]))
    const onProgress = vi.fn()
    const onComplete = vi.fn()
    const stop = startStrataPrefillProgressPolling({
      serverBaseUrl: 'http://strata-poll-6.test/v1',
      expectedPromptTokens: 20000,
      onProgress,
      onComplete,
      intervalMs: 100,
      fetchImpl,
    })
    try {
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(100)
      await vi.advanceTimersByTimeAsync(300)
      expect(onProgress).toHaveBeenCalledTimes(1)
      expect(onComplete).not.toHaveBeenCalled()
      expect(fetchImpl).toHaveBeenCalledTimes(2)
    } finally {
      stop()
    }
  })

  it('falls back to top-level live metrics in solo mode', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ live: { state: 'reading', prompt_read: 0, prompt_total: 15000 } }))
      .mockResolvedValueOnce(Response.json({ live: { state: 'reading', prompt_read: 7500, prompt_total: 15000 } }))
      .mockResolvedValueOnce(Response.json({ live: { state: 'decoding', prompt_read: 15000, prompt_total: 15000 } }))
    const onProgress = vi.fn()
    const onComplete = vi.fn()
    const stop = startStrataPrefillProgressPolling({
      serverBaseUrl: 'http://strata-poll-7.test/v1',
      expectedPromptTokens: 15000,
      onProgress,
      onComplete,
      intervalMs: 100,
      fetchImpl,
    })
    try {
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(100)
      await vi.advanceTimersByTimeAsync(100)
      expect(onProgress).toHaveBeenCalledTimes(2)
      expect(onProgress.mock.calls[0]?.[0]).toMatchObject({ promptTokens: 15000, processedTokens: 0, percent: 0 })
      expect(onProgress.mock.calls[0]?.[0]?.slotId).toBeUndefined()
      expect(onProgress.mock.calls[1]?.[0]).toMatchObject({ processedTokens: 7500, percent: 50 })
      expect(onComplete).toHaveBeenCalledTimes(1)
      expect(onComplete.mock.calls[0]?.[0]).toMatchObject({ processedTokens: 15000 })
      expect(onComplete.mock.calls[0]?.[0]?.slotId).toBeUndefined()
    } finally {
      stop()
    }
  })

  it('keeps polling on an implausible solo prefill', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({ live: { state: 'reading', prompt_read: 0, prompt_total: 100 } }),
    )
    const onProgress = vi.fn()
    const onComplete = vi.fn()
    const stop = startStrataPrefillProgressPolling({
      serverBaseUrl: 'http://strata-poll-8.test/v1',
      expectedPromptTokens: 20000,
      onProgress,
      onComplete,
      intervalMs: 100,
      fetchImpl,
    })
    try {
      await vi.advanceTimersByTimeAsync(300)
      expect(onProgress).not.toHaveBeenCalled()
      expect(onComplete).not.toHaveBeenCalled()
      expect(fetchImpl.mock.calls.length).toBeGreaterThan(1)
    } finally {
      stop()
    }
  })

  it('adopts a solo block once a plausible reading appears', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ live: { state: 'reading', prompt_read: 0, prompt_total: 100 } }))
      .mockResolvedValueOnce(Response.json({ live: { state: 'reading', prompt_read: 5000, prompt_total: 20000 } }))
    const onProgress = vi.fn()
    const stop = startStrataPrefillProgressPolling({
      serverBaseUrl: 'http://strata-poll-11.test/v1',
      expectedPromptTokens: 20000,
      onProgress,
      intervalMs: 100,
      fetchImpl,
    })
    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(onProgress).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(100)
      expect(onProgress).toHaveBeenCalledTimes(1)
      expect(onProgress.mock.calls[0]?.[0]).toMatchObject({ promptTokens: 20000, processedTokens: 5000, percent: 25 })
    } finally {
      stop()
    }
  })

  it('does not adopt the solo live block already reading before the request', async () => {
    const busyBlock = () => Response.json({ live: { state: 'reading', prompt_read: 1000, prompt_total: 15000 } })
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(busyBlock())
      .mockResolvedValueOnce(busyBlock())
      .mockResolvedValueOnce(Response.json({ live: { state: 'idle' } }))
      .mockResolvedValue(Response.json({ live: { state: 'reading', prompt_read: 2000, prompt_total: 20000 } }))
    const onProgress = vi.fn()
    const onComplete = vi.fn()
    const stop = startStrataPrefillProgressPolling({
      serverBaseUrl: 'http://strata-poll-12.test/v1',
      expectedPromptTokens: 20000,
      onProgress,
      onComplete,
      intervalMs: 100,
      knownSoloBusyTotal: 15000,
      fetchImpl,
    })
    try {
      await vi.advanceTimersByTimeAsync(200)
      expect(onProgress).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(100)
      expect(onProgress).toHaveBeenCalledTimes(1)
      expect(onProgress.mock.calls[0]?.[0]).toMatchObject({ promptTokens: 20000, processedTokens: 2000, percent: 10 })
      expect(onComplete).not.toHaveBeenCalled()
      expect(fetchImpl).toHaveBeenCalledTimes(4)
    } finally {
      stop()
    }
  })

  it('abandons a solo block reused for another request (prompt_total change)', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ live: { state: 'reading', prompt_read: 0, prompt_total: 20000 } }))
      .mockResolvedValueOnce(Response.json({ live: { state: 'reading', prompt_read: 0, prompt_total: 30000 } }))
    const onProgress = vi.fn()
    const onComplete = vi.fn()
    const stop = startStrataPrefillProgressPolling({
      serverBaseUrl: 'http://strata-poll-13.test/v1',
      expectedPromptTokens: 20000,
      onProgress,
      onComplete,
      intervalMs: 100,
      fetchImpl,
    })
    try {
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(100)
      await vi.advanceTimersByTimeAsync(300)
      expect(onProgress).toHaveBeenCalledTimes(1)
      expect(onComplete).not.toHaveBeenCalled()
      expect(fetchImpl).toHaveBeenCalledTimes(2)
    } finally {
      stop()
    }
  })

  it('waits for the request to land (first poll idle)', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(metricsResponse([idleSlot(0), idleSlot(1)]))
      .mockResolvedValueOnce(metricsResponse([readingSlot(1, 20000, 2000)]))
    const onProgress = vi.fn()
    const stop = startStrataPrefillProgressPolling({
      serverBaseUrl: 'http://strata-poll-9.test/v1',
      expectedPromptTokens: 20000,
      onProgress,
      intervalMs: 100,
      fetchImpl,
    })
    try {
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(100)
      expect(onProgress).toHaveBeenCalledTimes(1)
      expect(onProgress.mock.calls[0]?.[0]).toMatchObject({ processedTokens: 2000, slotId: 1 })
    } finally {
      stop()
    }
  })

  it('does not adopt a slot claimed by another poller of the same server', async () => {
    const fetchImpl1 = vi.fn<typeof fetch>(async () => metricsResponse([readingSlot(0, 20000, 0)]))
    const fetchImpl2 = vi.fn<typeof fetch>(async () => metricsResponse([readingSlot(0, 20000, 0)]))
    const onProgress2 = vi.fn()
    const stop1 = startStrataPrefillProgressPolling({
      serverBaseUrl: 'http://strata-claim-1.test/v1',
      expectedPromptTokens: 20000,
      onProgress: vi.fn(),
      intervalMs: 100,
      fetchImpl: fetchImpl1,
    })
    const stop2 = startStrataPrefillProgressPolling({
      serverBaseUrl: 'http://strata-claim-1.test/v1',
      expectedPromptTokens: 20000,
      onProgress: onProgress2,
      intervalMs: 100,
      fetchImpl: fetchImpl2,
    })
    try {
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(100)
      expect(onProgress2).not.toHaveBeenCalled()
    } finally {
      stop1()
      stop2()
    }
  })

  it('counts cached tokens toward progress when the live block reuses the prompt prefix', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({
          live: { state: 'reading', prompt_tokens: 20000, reused: 15000, slots: [readingSlot(0, 20000, 0)] },
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          live: { state: 'reading', prompt_tokens: 20000, reused: 15000, slots: [readingSlot(0, 20000, 2500)] },
        }),
      )
    const onProgress = vi.fn()
    const stop = startStrataPrefillProgressPolling({
      serverBaseUrl: 'http://strata-reused-1.test/v1',
      expectedPromptTokens: 20000,
      onProgress,
      intervalMs: 100,
      fetchImpl,
    })
    try {
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(100)
      expect(onProgress).toHaveBeenCalledTimes(2)
      expect(onProgress.mock.calls[0]?.[0]).toMatchObject({
        promptTokens: 20000,
        processedTokens: 15000,
        percent: 75,
        slotId: 0,
      })
      expect(onProgress.mock.calls[1]?.[0]).toMatchObject({ processedTokens: 17500, percent: 88 })
    } finally {
      stop()
    }
  })

  it('ignores live.reused when the live block belongs to another request', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({
          live: { state: 'generating', prompt_tokens: 99000, reused: 90000, slots: [readingSlot(0, 20000, 0)] },
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          live: { state: 'generating', prompt_tokens: 99000, reused: 90000, slots: [readingSlot(0, 20000, 5000)] },
        }),
      )
    const onProgress = vi.fn()
    const stop = startStrataPrefillProgressPolling({
      serverBaseUrl: 'http://strata-reused-2.test/v1',
      expectedPromptTokens: 20000,
      onProgress,
      intervalMs: 100,
      fetchImpl,
    })
    try {
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(100)
      expect(onProgress).toHaveBeenCalledTimes(2)
      expect(onProgress.mock.calls[0]?.[0]).toMatchObject({ processedTokens: 0 })
      expect(onProgress.mock.calls[1]?.[0]).toMatchObject({ processedTokens: 5000 })
    } finally {
      stop()
    }
  })

  it('ignores live.reused when the reading live block is a different slot', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({
          live: {
            state: 'reading',
            prompt_tokens: 30000,
            reused: 25000,
            slots: [readingSlot(0, 20000, 0), readingSlot(1, 30000, 1000)],
          },
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          live: {
            state: 'reading',
            prompt_tokens: 30000,
            reused: 25000,
            slots: [readingSlot(0, 20000, 2500), readingSlot(1, 30000, 1000)],
          },
        }),
      )
    const onProgress = vi.fn()
    const stop = startStrataPrefillProgressPolling({
      serverBaseUrl: 'http://strata-reused-3.test/v1',
      expectedPromptTokens: 20000,
      onProgress,
      intervalMs: 100,
      fetchImpl,
    })
    try {
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(100)
      expect(onProgress).toHaveBeenCalledTimes(2)
      expect(onProgress.mock.calls[0]?.[0]).toMatchObject({ processedTokens: 0, slotId: 0 })
      expect(onProgress.mock.calls[1]?.[0]).toMatchObject({ processedTokens: 2500, slotId: 0 })
    } finally {
      stop()
    }
  })

  it('counts cached tokens toward progress in solo mode', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({ live: { state: 'reading', prompt_read: 0, prompt_total: 20000, reused: 15000 } }),
      )
      .mockResolvedValueOnce(
        Response.json({ live: { state: 'reading', prompt_read: 2500, prompt_total: 20000, reused: 15000 } }),
      )
    const onProgress = vi.fn()
    const stop = startStrataPrefillProgressPolling({
      serverBaseUrl: 'http://strata-reused-4.test/v1',
      expectedPromptTokens: 20000,
      onProgress,
      intervalMs: 100,
      fetchImpl,
    })
    try {
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(100)
      expect(onProgress).toHaveBeenCalledTimes(2)
      expect(onProgress.mock.calls[0]?.[0]).toMatchObject({ promptTokens: 20000, processedTokens: 15000, percent: 75 })
      expect(onProgress.mock.calls[1]?.[0]).toMatchObject({ processedTokens: 17500, percent: 88 })
    } finally {
      stop()
    }
  })

  it('polls the version-stripped root /metrics', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => metricsResponse([idleSlot(0)]))
    const stop = startStrataPrefillProgressPolling({
      serverBaseUrl: 'http://strata-poll-10.test/v1',
      expectedPromptTokens: 100,
      onProgress: vi.fn(),
      intervalMs: 100,
      fetchImpl,
    })
    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(fetchImpl.mock.calls[0]?.[0]).toBe('http://strata-poll-10.test/metrics')
    } finally {
      stop()
    }
  })
})
