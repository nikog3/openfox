import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('node:child_process', () => ({
  spawn: vi.fn(),
}))

vi.mock('./env.js', () => ({
  gitSpawnEnv: () => ({}),
}))

vi.mock('../db/sessions.js', () => ({
  getGitBaselineCommit: vi.fn(),
  setGitBaselineCommit: vi.fn(),
}))

import { spawn } from 'node:child_process'
import { getGitBaselineCommit, setGitBaselineCommit } from '../db/sessions.js'
import { resolveSessionBaseline } from './baseline.js'

type MockProc = {
  stdout: { on: (event: string, cb: (d: Buffer) => void) => void }
  stderr: { on: (event: string, cb: (d: Buffer) => void) => void }
  on: (event: string, cb: (...args: unknown[]) => void) => void
}

function makeMockProc(stdout: string, exitCode = 0): MockProc {
  return {
    stdout: {
      on: (event, cb) => {
        if (event === 'data') setTimeout(() => cb(Buffer.from(stdout)), 0)
      },
    },
    stderr: {
      on: () => {},
    },
    on: (event, cb) => {
      if (event === 'close') setTimeout(() => cb(exitCode), 0)
    },
  }
}

function mockGitByArgs(handler: (args: string[]) => { stdout?: string; code?: number }): void {
  vi.mocked(spawn).mockImplementation(((_cmd: string, args: string[]) => {
    const r = handler(args)
    return makeMockProc(r.stdout ?? '', r.code ?? 0) as unknown as ReturnType<typeof spawn>
  }) as typeof spawn)
}

beforeEach(() => {
  vi.resetAllMocks()
})

describe('resolveSessionBaseline', () => {
  it('returns the stored baseline when it exists in the repo', async () => {
    vi.mocked(getGitBaselineCommit).mockReturnValue('abc123')
    mockGitByArgs((args) => {
      if (args[0] === 'cat-file') return { code: 0 }
      return {}
    })

    await expect(resolveSessionBaseline('/tmp/project', 'session-1')).resolves.toBe('abc123')
    expect(setGitBaselineCommit).not.toHaveBeenCalled()
  })

  it('re-captures and persists HEAD when the stored baseline is stale', async () => {
    vi.mocked(getGitBaselineCommit).mockReturnValue('stale000')
    mockGitByArgs((args) => {
      if (args[0] === 'cat-file') return { code: 1 }
      if (args[0] === 'rev-parse') return { stdout: 'newhead\n' }
      return {}
    })

    await expect(resolveSessionBaseline('/tmp/project', 'session-1')).resolves.toBe('newhead')
    expect(setGitBaselineCommit).toHaveBeenCalledWith('session-1', 'newhead')
  })

  it('captures and persists HEAD when no baseline is stored', async () => {
    vi.mocked(getGitBaselineCommit).mockReturnValue(null)
    mockGitByArgs((args) => {
      if (args[0] === 'rev-parse') return { stdout: 'newhead\n' }
      return {}
    })

    await expect(resolveSessionBaseline('/tmp/project', 'session-1')).resolves.toBe('newhead')
    expect(setGitBaselineCommit).toHaveBeenCalledWith('session-1', 'newhead')
  })

  it('returns undefined when the repo has no HEAD', async () => {
    vi.mocked(getGitBaselineCommit).mockReturnValue(null)
    mockGitByArgs((args) => {
      if (args[0] === 'rev-parse') return { code: 1 }
      return {}
    })

    await expect(resolveSessionBaseline('/tmp/project', 'session-1')).resolves.toBeUndefined()
    expect(setGitBaselineCommit).not.toHaveBeenCalled()
  })
})
