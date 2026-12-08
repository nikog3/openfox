import { describe, it, expect, vi, beforeEach } from 'vitest'
import { getPrefillProgressInfo, type LLMClientWithModel } from './client.js'
import { detectStrataServer } from './backend-detect.js'

vi.mock('./backend-detect.js', () => ({
  detectStrataServer: vi.fn(),
  clearStrataDetectionCache: vi.fn(),
}))

const detectMock = vi.mocked(detectStrataServer)

function makeClient(options: { backend?: string; baseUrl?: string; apiKey?: string }): LLMClientWithModel {
  const client: Record<string, unknown> = {}
  if (options.backend !== undefined) client['getBackend'] = () => options.backend
  if (options.baseUrl !== undefined) client['getBaseUrl'] = () => options.baseUrl
  if (options.apiKey !== undefined) client['getApiKey'] = () => options.apiKey
  return client as unknown as LLMClientWithModel
}

describe('getPrefillProgressInfo', () => {
  beforeEach(() => {
    detectMock.mockReset()
  })

  it('returns the slots source for llama.cpp without probing', async () => {
    const info = await getPrefillProgressInfo(makeClient({ backend: 'llamacpp', baseUrl: 'http://llama.test/v1' }))
    expect(info).toEqual({ source: 'slots', baseUrl: 'http://llama.test/v1' })
    expect(detectMock).not.toHaveBeenCalled()
  })

  it('returns the metrics source with the api key for strata', async () => {
    const info = await getPrefillProgressInfo(
      makeClient({ backend: 'strata', baseUrl: 'http://strata.test/v1', apiKey: 'secret' }),
    )
    expect(info).toEqual({ source: 'metrics', baseUrl: 'http://strata.test/v1', apiKey: 'secret' })
    expect(detectMock).not.toHaveBeenCalled()
  })

  it('omits the api key when the client does not expose one', async () => {
    const info = await getPrefillProgressInfo(makeClient({ backend: 'strata', baseUrl: 'http://strata.test/v1' }))
    expect(info).toEqual({ source: 'metrics', baseUrl: 'http://strata.test/v1' })
    expect(info?.apiKey).toBeUndefined()
  })

  it('detects a strata server behind an unknown backend', async () => {
    detectMock.mockResolvedValue(true)
    const info = await getPrefillProgressInfo(
      makeClient({ backend: 'unknown', baseUrl: 'http://strata.test/v1', apiKey: 'secret' }),
    )
    expect(detectMock).toHaveBeenCalledWith('http://strata.test/v1')
    expect(info).toEqual({ source: 'metrics', baseUrl: 'http://strata.test/v1', apiKey: 'secret' })
  })

  it('returns null for an unknown backend that is not strata', async () => {
    detectMock.mockResolvedValue(false)
    const info = await getPrefillProgressInfo(makeClient({ backend: 'unknown', baseUrl: 'http://other.test/v1' }))
    expect(info).toBeNull()
  })

  it('does not probe health for backends without metrics progress', async () => {
    const info = await getPrefillProgressInfo(makeClient({ backend: 'vllm', baseUrl: 'http://vllm.test/v1' }))
    expect(info).toBeNull()
    expect(detectMock).not.toHaveBeenCalled()
  })

  it('returns null for a partial client lacking the accessors', async () => {
    expect(await getPrefillProgressInfo({} as unknown as LLMClientWithModel)).toBeNull()
  })
})
