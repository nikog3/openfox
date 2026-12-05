import { getGitBaselineCommit, setGitBaselineCommit } from '../db/sessions.js'
import { gitObjectExists, gitOutput } from './diff.js'

/**
 * Resolve (and lazily capture) the session's git baseline: the HEAD commit at
 * the moment the session first observed its workdir. File diffs and restores
 * target this baseline, and pending-file counts are measured against it.
 *
 * The stored baseline is validated against the repo — a stale baseline (e.g.
 * after a history rewrite, reset, or a fresh clone of the same workdir) is
 * re-captured from HEAD and persisted. Returns undefined when the repo has
 * no HEAD (empty repo) or is not a git repository.
 */
export async function resolveSessionBaseline(workdir: string, sessionId: string): Promise<string | undefined> {
  const existing = getGitBaselineCommit(sessionId)
  if (existing && (await gitObjectExists(workdir, existing))) return existing
  const head = (await gitOutput(workdir, ['rev-parse', 'HEAD'])).trim()
  if (!head) return undefined
  setGitBaselineCommit(sessionId, head)
  return head
}
