import { chmod, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { LocalScratchSpace } from '../../src/service/local-ports'

// TD-046 S4: scratch shared with a child under its own identity. The ceremony prepares the root as
// runner-owned, child group, mode 2710; anything else fails closed. The group here is the test
// process's own (no user or group is created); the shape checks are what is under test.

const temporary: string[] = []
afterEach(async () => {
  await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

const sharedRoot = async (mode: number): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), 'plugin-runner-shared-scratch-'))
  temporary.push(root)
  await chmod(root, mode)
  return root
}

const ownGid = (): number => process.getegid?.() ?? -1

describe('LocalScratchSpace with child access (TD-046 S4)', () => {
  it('opens each attempt directory to the child group (2770) and reaps as the child first', async () => {
    const root = await sharedRoot(0o2710)
    const reaped: string[] = []
    const scratch = new LocalScratchSpace(root, {
      gid: ownGid(),
      reap: async (directory) => {
        reaped.push(directory)
      },
    })
    const directory = await scratch.allocateEnforced({
      attemptId: 'attempt-1',
      quotaBytes: 1024,
      quotaFiles: 4,
    })
    const info = await stat(directory.path)
    expect(info.mode & 0o7777).toBe(0o2770)
    expect(info.gid).toBe(ownGid())
    await writeFile(join(directory.path, 'left-behind'), 'x')
    await directory.cleanup()
    expect(reaped).toEqual([directory.path])
    await expect(stat(directory.path)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it.each([
    ['a world- or group-writable root', 0o2770],
    ['a root without the setgid bit', 0o0710],
    ['a private 0700 root', 0o0700],
  ])('fails closed on %s', async (_label, mode) => {
    const root = await sharedRoot(mode)
    const scratch = new LocalScratchSpace(root, { gid: ownGid(), reap: async () => undefined })
    await expect(
      scratch.allocateEnforced({ attemptId: 'a', quotaBytes: 1, quotaFiles: 1 })
    ).rejects.toThrow(/mode 2710/u)
  })

  it('fails closed when the root belongs to another group than the child identity', async () => {
    const root = await sharedRoot(0o2710)
    const scratch = new LocalScratchSpace(root, {
      gid: ownGid() + 1,
      reap: async () => undefined,
    })
    await expect(
      scratch.allocateEnforced({ attemptId: 'a', quotaBytes: 1, quotaFiles: 1 })
    ).rejects.toThrow(/group of the child identity/u)
  })
})
