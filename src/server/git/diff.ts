import { spawn } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { join, extname } from 'node:path'
import type { GitDiffFile, GitStatusSync } from '../../shared/protocol.js'
import type { PluginVcsContext } from '../../plugin/index.js'
import { gitSpawnEnv } from './env.js'
import { parseAheadBehind } from './workspace.js'
import { resolveSafePath } from './safe-path.js'
import { resolveVcsBranch, resolveVcsDiffFiles, resolveVcsModifiedFiles } from '../plugins/vcs-providers.js'

function toVcsContext(cwd: string, context?: { sessionId?: string; projectId?: string }): PluginVcsContext {
  return {
    workdir: cwd,
    ...(context?.sessionId !== undefined ? { sessionId: context.sessionId } : {}),
    ...(context?.projectId !== undefined ? { projectId: context.projectId } : {}),
  }
}

// Untracked files above this size (or with a binary extension) are not line-counted:
// scanning multi-MB binary files byte-by-byte dominates git status cost on fresh repos.
const MAX_COUNT_FILE_BYTES = 1024 * 1024
const COUNT_LINES_CONCURRENCY = 8

const BINARY_EXTENSIONS = new Set([
  '.7z',
  '.a',
  '.aar',
  '.apk',
  '.avi',
  '.bin',
  '.bmp',
  '.bz2',
  '.class',
  '.dmg',
  '.dll',
  '.doc',
  '.docx',
  '.eot',
  '.exe',
  '.flac',
  '.flv',
  '.gif',
  '.gz',
  '.heic',
  '.heif',
  '.ico',
  '.img',
  '.iso',
  '.jar',
  '.jpeg',
  '.jpg',
  '.m4a',
  '.m4v',
  '.mkv',
  '.mov',
  '.mp3',
  '.mp4',
  '.mpg',
  '.mpeg',
  '.obj',
  '.o',
  '.ogg',
  '.otf',
  '.pdf',
  '.png',
  '.ppt',
  '.pptx',
  '.pyc',
  '.rar',
  '.so',
  '.sqlite',
  '.sqlite3',
  '.tar',
  '.tgz',
  '.tif',
  '.tiff',
  '.ttf',
  '.wasm',
  '.wav',
  '.webm',
  '.webp',
  '.woff',
  '.woff2',
  '.wmv',
  '.xls',
  '.xlsx',
  '.xz',
  '.zip',
])

function isCountableFile(absPath: string, size: number): boolean {
  if (size > MAX_COUNT_FILE_BYTES) return false
  return !BINARY_EXTENSIONS.has(extname(absPath).toLowerCase())
}

async function mapWithConcurrency<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items]
  const workers = Array.from({ length: Math.min(limit, queue.length) }, async () => {
    for (;;) {
      const item = queue.shift()
      if (item === undefined) return
      await fn(item)
    }
  })
  await Promise.all(workers)
}

export function gitOutput(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    const proc = spawn('git', args, {
      cwd,
      env: gitSpawnEnv(),
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    })
    let stdout = ''
    proc.stdout.on('data', (data: Buffer) => {
      stdout += data.toString()
    })
    proc.on('close', (code) => {
      resolve(code === 0 ? stdout : '')
    })
    proc.on('error', () => resolve(''))
  })
}

function gitExitCode(cwd: string, args: string[]): Promise<number> {
  return gitRun(cwd, args).then((r) => r.code)
}

/** True when `ref` resolves to an object in the repository. */
export function gitObjectExists(cwd: string, ref: string): Promise<boolean> {
  return gitRun(cwd, ['cat-file', '-e', ref]).then((r) => r.code === 0)
}

function parsePorcelainLine(line: string): { x: string; y: string; path: string } | null {
  if (line.length < 4) return null
  const x = line[0]!
  const y = line[1]!
  let path = line.slice(3)

  if (x === 'R' || x === 'C') {
    const tabIdx = path.indexOf('\t')
    if (tabIdx >= 0) {
      path = path.slice(tabIdx + 1)
    } else {
      const arrow = path.indexOf(' -> ')
      if (arrow >= 0) path = path.slice(arrow + 4)
    }
  }

  if (path.startsWith('"') && path.endsWith('"') && path.length >= 2) {
    try {
      path = JSON.parse(path)
    } catch {
      /* keep raw */
    }
  }

  return { x, y, path }
}

function normalizeNumstatPath(path: string): string {
  const idx = path.indexOf(' => ')
  if (idx >= 0) return path.slice(idx + 4)
  const brace = path.indexOf('{')
  if (brace >= 0) {
    const end = path.indexOf('}', brace)
    if (end > 0) {
      const inner = path.slice(brace + 1, end)
      const innerIdx = inner.indexOf(' => ')
      if (innerIdx >= 0) {
        return inner.slice(innerIdx + 4) + path.slice(end + 1)
      }
    }
  }
  return path
}

function parseNumstat(output: string): Map<string, { additions: number; deletions: number }> {
  const map = new Map<string, { additions: number; deletions: number }>()
  for (const line of output.split('\n')) {
    if (!line.trim()) continue
    const [add, del, ...pathParts] = line.split('\t')
    if (!add || !del) continue
    const path = normalizeNumstatPath(pathParts.join('\t'))
    if (!path) continue
    map.set(path, {
      additions: add === '-' ? 0 : parseInt(add, 10) || 0,
      deletions: del === '-' ? 0 : parseInt(del, 10) || 0,
    })
  }
  return map
}

async function countFileLines(absPath: string): Promise<number> {
  try {
    const st = await stat(absPath)
    if (!isCountableFile(absPath, st.size)) return 0
    let newlines = 0
    let bytes = 0
    let endsWithNewline = false
    await new Promise<void>((resolve, reject) => {
      const stream = createReadStream(absPath, { highWaterMark: 64 * 1024 })
      stream.on('data', (chunk: string | Buffer) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        bytes += buf.length
        for (let i = 0; i < buf.length; i++) {
          if (buf[i] === 0x0a) newlines++
        }
        endsWithNewline = buf[buf.length - 1] === 0x0a
      })
      stream.on('end', () => resolve())
      stream.on('error', (err) => reject(err))
    })
    if (bytes === 0) return 0
    return endsWithNewline ? newlines : newlines + 1
  } catch {
    return 0
  }
}

async function nativeGetGitDiffFiles(cwd: string, baseRef?: string): Promise<GitDiffFile[]> {
  const statusOut = await gitOutput(cwd, ['status', '--porcelain', '-uall', '--ignore-submodules=none'])

  // With a baseline commit, counts are measured against that commit (worktree
  // vs base) so changes stay visible after they are committed.
  let stagedCounts: Map<string, { additions: number; deletions: number }>
  let unstagedCounts: Map<string, { additions: number; deletions: number }>
  let baseCounts: Map<string, { additions: number; deletions: number }> | null = null

  if (baseRef) {
    const baseOut = await gitOutput(cwd, ['diff', '--numstat', baseRef, '--ignore-submodules=none'])
    baseCounts = parseNumstat(baseOut)
    stagedCounts = baseCounts
    unstagedCounts = baseCounts
  } else {
    const [stagedOut, unstagedOut] = await Promise.all([
      gitOutput(cwd, ['diff', '--numstat', '--cached', '--ignore-submodules=none']),
      gitOutput(cwd, ['diff', '--numstat', '--ignore-submodules=none']),
    ])
    stagedCounts = parseNumstat(stagedOut)
    unstagedCounts = parseNumstat(unstagedOut)
  }

  const entries = statusOut
    .split('\n')
    .map(parsePorcelainLine)
    .filter((e): e is { x: string; y: string; path: string } => e !== null && e.path !== '')

  const untrackedLines = new Map<string, number>()
  await mapWithConcurrency(
    entries.filter((e) => e.x === '?' && e.y === '?'),
    COUNT_LINES_CONCURRENCY,
    async (e) => {
      untrackedLines.set(e.path, await countFileLines(join(cwd, e.path)))
    },
  )

  const files: GitDiffFile[] = []

  for (const { x, y, path } of entries) {
    const untracked = x === '?' && y === '?'
    const staged = !untracked && x !== ' '
    const unstaged = !untracked && y !== ' '

    let status: GitDiffFile['status']
    let additions: number
    let deletions = 0

    if (untracked) {
      status = 'added'
      additions = untrackedLines.get(path) ?? 0
    } else {
      status = x === 'A' || y === 'A' ? 'added' : x === 'D' || y === 'D' ? 'deleted' : 'modified'
      if (baseCounts) {
        const b = baseCounts.get(path)
        additions = b?.additions ?? 0
        deletions = b?.deletions ?? 0
      } else {
        const s = stagedCounts.get(path)
        const u = unstagedCounts.get(path)
        additions = (s?.additions ?? 0) + (u?.additions ?? 0)
        deletions = (s?.deletions ?? 0) + (u?.deletions ?? 0)
      }
    }

    files.push({ path, status, staged, unstaged, untracked, additions, deletions })
  }

  // Files changed only by commits made after the baseline (worktree matches
  // HEAD) are not in `git status` — surface them so the session diff survives
  // a commit.
  if (baseCounts) {
    const base = baseRef!
    const seen = new Set(files.map((f) => f.path))
    const committedOnly: string[] = []
    for (const path of baseCounts.keys()) {
      if (!seen.has(path)) committedOnly.push(path)
    }
    await mapWithConcurrency(committedOnly, COUNT_LINES_CONCURRENCY, async (path) => {
      const inBase = await gitExitCode(cwd, ['cat-file', '-e', `${base}:${path}`])
      let onDisk = false
      try {
        await stat(join(cwd, path))
        onDisk = true
      } catch {
        /* not on disk */
      }
      const status: GitDiffFile['status'] = inBase !== 0 ? 'added' : !onDisk ? 'deleted' : 'modified'
      const counts = baseCounts!.get(path)
      files.push({
        path,
        status,
        staged: true,
        unstaged: false,
        untracked: false,
        additions: counts?.additions ?? 0,
        deletions: counts?.deletions ?? 0,
      })
    })
  }

  return files
}

export async function getGitDiffFiles(
  cwd: string,
  context?: { sessionId?: string; projectId?: string; baseRef?: string },
): Promise<GitDiffFile[]> {
  const pluginDiffFiles = await resolveVcsDiffFiles(toVcsContext(cwd, context))

  if (pluginDiffFiles !== null) {
    return pluginDiffFiles.map((file) => ({
      path: file.path,
      status: file.status,
      staged: false,
      unstaged: true,
      untracked: file.status === 'added',
      additions: file.additions ?? 0,
      deletions: file.deletions ?? 0,
    }))
  }

  return nativeGetGitDiffFiles(cwd, context?.baseRef)
}

export async function formatGitDiffFiles(
  cwd: string,
  context?: { sessionId?: string; projectId?: string },
): Promise<string> {
  const pluginFormatted = await resolveVcsModifiedFiles(toVcsContext(cwd, context))

  if (pluginFormatted !== null) {
    return pluginFormatted
  }

  const files = await getGitDiffFiles(cwd, context)
  if (files.length === 0) return '(none)'
  return files.map((f) => `- ${f.path} (${f.status})`).join('\n')
}

export function nativeGetGitBranch(cwd: string): Promise<string | null> {
  return gitOutput(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']).then((out) => {
    const trimmed = out.trim()
    return trimmed ? trimmed : null
  })
}

export async function getGitBranch(
  cwd: string,
  context?: { sessionId?: string; projectId?: string },
): Promise<string | null> {
  const pluginBranch = await resolveVcsBranch(toVcsContext(cwd, context))

  if (pluginBranch !== undefined) {
    return pluginBranch
  }

  return nativeGetGitBranch(cwd)
}

/** Commits ahead of / behind the upstream. Null when the branch has no upstream. */
export async function getGitSyncInfo(cwd: string): Promise<GitStatusSync | null> {
  const stdout = await gitOutput(cwd, ['rev-list', '--left-right', '--count', 'HEAD...@{u}'])
  return parseAheadBehind(stdout)
}

function syntheticAdditionDiff(cwd: string, path: string): Promise<string> {
  return readFile(join(cwd, path), 'utf8')
    .then((content) => {
      const lines = content.replace(/\n$/, '').split('\n')
      const header = `--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lines.length} @@\n`
      return header + lines.map((l) => `+${l}`).join('\n')
    })
    .catch(() => {
      throw new Error(`File not found: ${path}`)
    })
}

/**
 * Unified diff of a single file. `staged` selects the index view
 * (`git diff --cached -- <path>`), otherwise the working-tree view
 * (`git diff -- <path>`). Files not in HEAD (untracked) get a synthesized
 * addition-only diff. Throws for paths that exist neither in HEAD nor on disk.
 *
 * With `baseRef`, the diff is computed against that commit
 * (`git diff <baseRef> -- <path>`), so the file's changes stay visible after
 * they are committed.
 */
export async function getGitFileDiff(cwd: string, path: string, staged = false, baseRef?: string): Promise<string> {
  if (resolveSafePath(cwd, path) === null) {
    throw new Error(`Invalid path: ${path}`)
  }

  if (baseRef) {
    const inBase = await gitExitCode(cwd, ['cat-file', '-e', `${baseRef}:${path}`])
    if (inBase !== 0) {
      return syntheticAdditionDiff(cwd, path)
    }
    return gitOutput(cwd, ['diff', baseRef, '--', path])
  }

  const inHead = await gitExitCode(cwd, ['cat-file', '-e', `HEAD:${path}`])

  if (inHead !== 0) {
    if (staged) {
      const cached = await gitOutput(cwd, ['diff', '--cached', '--', path])
      if (cached.trim()) return cached
    }
    return syntheticAdditionDiff(cwd, path)
  }

  return gitOutput(cwd, staged ? ['diff', '--cached', '--', path] : ['diff', '--', path])
}

function gitRun(cwd: string, args: string[]): Promise<{ code: number; stderr: string }> {
  return new Promise((resolve) => {
    const proc = spawn('git', args, {
      cwd,
      env: gitSpawnEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stderr = ''
    proc.stderr?.on('data', (d: Buffer) => {
      stderr += d.toString()
    })
    proc.on('close', (code) => resolve({ code: code ?? 1, stderr }))
    proc.on('error', (err) => resolve({ code: 1, stderr: err.message }))
  })
}

/**
 * Restores a single file to its state at `baseRef` (defaults to HEAD). Files
 * in the index are reset to the source — reverting changes, or removing the
 * file entirely when it is not in the source; untracked files are deleted.
 * Throws with the git error message on failure.
 */
export async function restoreGitFile(cwd: string, path: string, baseRef?: string): Promise<void> {
  if (resolveSafePath(cwd, path) === null) {
    throw new Error(`Invalid path: ${path}`)
  }
  const source = baseRef ?? 'HEAD'
  const inIndex = await gitExitCode(cwd, ['ls-files', '--error-unmatch', '--', path])
  if (inIndex === 0) {
    const { code, stderr } = await gitRun(cwd, ['restore', `--source=${source}`, '--staged', '--worktree', '--', path])
    if (code !== 0) throw new Error(stderr.trim() || `git restore failed for ${path}`)
  } else {
    const { code, stderr } = await gitRun(cwd, ['clean', '-f', '--', path])
    if (code !== 0) throw new Error(stderr.trim() || `git clean failed for ${path}`)
  }
}

/**
 * Resets the entire working tree to `baseRef` (defaults to HEAD): discards all
 * staged and unstaged changes to tracked files and deletes all files that are
 * not in the source. The HEAD pointer is left untouched. Throws with the git
 * error message on failure.
 */
export async function restoreGitAll(cwd: string, baseRef?: string): Promise<void> {
  const source = baseRef ?? 'HEAD'
  const restore = await gitRun(cwd, ['restore', `--source=${source}`, '--staged', '--worktree', '--', '.'])
  if (restore.code !== 0) throw new Error(restore.stderr.trim() || 'git restore failed')
  const clean = await gitRun(cwd, ['clean', '-fd'])
  if (clean.code !== 0) throw new Error(clean.stderr.trim() || 'git clean failed')
}
