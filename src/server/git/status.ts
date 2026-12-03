import { isGitRepository, getProjectSync } from './workspace.js'
import { getGitDiffFiles } from './diff.js'
import type { ProjectGitStatus } from '../../shared/types.js'

// Short-lived cache so repeated page loads (homepage + header both fetch
// /api/projects) don't re-run the per-repo git status scan.
const GIT_STATUS_TTL_MS = 15_000
const gitStatusCache = new Map<string, { status: ProjectGitStatus | null; at: number }>()

export function clearProjectGitStatusCache(): void {
  gitStatusCache.clear()
}

export function getProjectGitStatus(workdir: string): Promise<ProjectGitStatus | null> {
  const cached = gitStatusCache.get(workdir)
  if (cached && Date.now() - cached.at < GIT_STATUS_TTL_MS) {
    return Promise.resolve(cached.status)
  }
  return computeProjectGitStatus(workdir).then((status) => {
    gitStatusCache.set(workdir, { status, at: Date.now() })
    return status
  })
}

async function computeProjectGitStatus(workdir: string): Promise<ProjectGitStatus | null> {
  try {
    if (!(await isGitRepository(workdir))) return null
    const [sync, diffFiles] = await Promise.all([getProjectSync(workdir), getGitDiffFiles(workdir)])
    return {
      branch: sync.branch,
      ahead: sync.ahead ?? 0,
      behind: sync.behind ?? 0,
      dirtyFiles: diffFiles.length,
    }
  } catch {
    return null
  }
}
