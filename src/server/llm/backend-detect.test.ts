import { describe, it, expect, beforeEach, vi } from 'vitest'
import { detectStrataServer, clearStrataDetectionCache } from './backend-detect.js'

describe('detectStrataServer', () => {
  beforeEach(() => {
    clearStrataDetectionCache()
  })

  it('returns true when /health reports service strata', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ service: 'strata' }))
    await expect(detectStrataServer('http://strata-detect-1.test/v1', fetchImpl)).resolves.toBe(true)
  })

  it('returns false when /health reports another service', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ service: 'llama.cpp' }))
    await expect(detectStrataServer('http://strata-detect-2.test/v1', fetchImpl)).resolves.toBe(false)
  })

  it('returns false on an HTTP error', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response('not found', { status: 404 }))
    await expect(detectStrataServer('http://strata-detect-3.test/v1', fetchImpl)).resolves.toBe(false)
  })

  it('returns false when the probe throws', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      throw new Error('network down')
    })
    await expect(detectStrataServer('http://strata-detect-4.test/v1', fetchImpl)).resolves.toBe(false)
  })

  it('caches the result per server (fetch called once)', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ service: 'strata' }))
    const first = detectStrataServer('http://strata-detect-5.test/v1', fetchImpl)
    const second = detectStrataServer('http://strata-detect-5.test', fetchImpl)
    await expect(first).resolves.toBe(true)
    await expect(second).resolves.toBe(true)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('strips the version prefix and trailing slashes when probing', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ service: 'strata' }))
    await detectStrataServer('http://strata-detect-6.test/v1/', fetchImpl)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(fetchImpl.mock.calls[0]?.[0]).toBe('http://strata-detect-6.test/health')
  })
})
