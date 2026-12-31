import { lstat, mkdir, mkdtemp, opendir, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'

import type {
  HardQuotaScratchPort,
  ScratchAllocationInput,
  ScratchDirectory,
  ScratchUsage,
} from './runner-ports'
import { announceStandIn } from './stub-announcement'

const isDirectChild = (root: string, candidate: string): boolean => {
  const path = relative(root, candidate)
  return path.length > 0 && !path.startsWith('..') && !isAbsolute(path) && !path.includes('/')
}

/** Walks the allocated tree. This is telemetry only — nothing here stops a write. */
const measureTree = async (root: string): Promise<ScratchUsage> => {
  let bytes = 0
  let files = 0
  const pending = [root]
  while (pending.length > 0) {
    const directory = pending.pop()
    if (directory === undefined) break
    const entries = await opendir(directory)
    for await (const entry of entries) {
      const path = join(directory, entry.name)
      const stat = await lstat(path)
      if (stat.isDirectory()) pending.push(path)
      else if (stat.isFile()) {
        files += 1
        bytes += stat.size
      }
    }
  }
  return { bytes, files }
}

/**
 * A scratch allocator for development that satisfies `HardQuotaScratchPort` structurally and
 * **does not enforce the quota it is handed**.
 *
 * `RunnerSupervisor` refuses to construct without a port exposing `allocateEnforced`
 * (`apps/plugin-runner/src/supervisor.ts:465`). That guard is satisfied here by composing an
 * adapter, never by relaxing it — but the guard's actual promise, hard byte and inode limits
 * established before the directory is handed to a child, is not kept. A plugin that fills this
 * directory fills the host's temporary filesystem. The real adapter needs a filesystem-level
 * mechanism (project quota, loopback image, or a dedicated volume per attempt); nothing in this
 * class approximates one, so it announces itself on every allocation.
 */
export class DevelopmentScratchSpace implements HardQuotaScratchPort {
  private readonly live = new Set<string>()

  constructor(private readonly configuredRoot: string = join(tmpdir(), 'sara-plugin-scratch')) {}

  async allocateEnforced(input: ScratchAllocationInput): Promise<ScratchDirectory> {
    await mkdir(this.configuredRoot, { recursive: true, mode: 0o700 })
    const root = await realpath(this.configuredRoot)
    const safeAttempt = input.attemptId.replace(/[^A-Za-z0-9_-]/gu, '_').slice(0, 80)
    const path = await mkdtemp(join(root, `${safeAttempt}-`))
    if (!isDirectChild(root, path))
      throw new Error('Scratch directory escaped its configured root.')
    this.live.add(path)
    announceStandIn(
      'DevelopmentScratchSpace allocated an unenforced scratch directory',
      'hard-quota scratch (no byte or inode limit is established)',
      {
        attempt_id: input.attemptId,
        requested_quota_bytes: input.quotaBytes,
        requested_quota_files: input.quotaFiles,
        enforced: false,
        path,
      }
    )
    let cleaned = false
    return {
      path,
      measureUsage: () => measureTree(path),
      cleanup: async (): Promise<void> => {
        if (cleaned) return
        if (!this.live.has(path))
          throw new Error('Scratch directory is not owned by this allocator.')
        await rm(path, { recursive: true, force: true })
        this.live.delete(path)
        cleaned = true
      },
    }
  }
}
