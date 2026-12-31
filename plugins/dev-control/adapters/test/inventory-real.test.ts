import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  GIT_EXECUTABLE,
  GIT_STATUS_ARGUMENTS,
  GIT_WORKTREE_LIST_ARGUMENTS,
  bindInventoryItem,
  parseStatus,
  parseWorktreeList,
} from '../src/inventory.js'

const decoder = new TextDecoder('utf-8', { fatal: true })

const runGit = (arguments_: readonly string[], cwd?: string): string =>
  decoder.decode(
    execFileSync(GIT_EXECUTABLE, [...arguments_], {
      ...(cwd === undefined ? {} : { cwd }),
      env: { LANG: 'C.UTF-8' },
      maxBuffer: 1024 * 1024,
      timeout: 10_000,
    })
  )

describe('real Git inventory grammar (2.43 and newer)', () => {
  it('parses normal, dirty, detached, locked, spaced, Unicode, and multiple worktrees', () => {
    // The grammar below was written against Git 2.43. Pinning that exact minor turned a
    // runner toolchain upgrade into a red nightly WITHOUT ever exercising the grammar,
    // because this assertion is the first line of the only test in this file. Accept 2.43
    // and newer so the parser assertions -- not the version string -- decide whether the
    // grammar still holds; a genuine incompatibility now fails on the parse it breaks.
    const version = runGit(['--version']).trim()
    const parsed = /^git version (\d+)\.(\d+)\./u.exec(version)
    expect(parsed, `unrecognised git version string: ${version}`).not.toBeNull()
    const major = Number(parsed?.[1])
    const minor = Number(parsed?.[2])
    expect(
      major > 2 || (major === 2 && minor >= 43),
      `this grammar is verified from Git 2.43 onwards; found ${version}`
    ).toBe(true)
    const fixtureRoot = mkdtempSync(join(tmpdir(), 'sara-dev-control-real-git-'))
    try {
      const main = join(fixtureRoot, 'main')
      const spaced = join(fixtureRoot, 'linked worktree')
      const unicode = join(fixtureRoot, 'überblick')
      runGit(['init', '-b', 'main', main])
      writeFileSync(join(main, 'tracked.txt'), 'reviewed fixture\n')
      runGit(['add', '--', 'tracked.txt'], main)
      runGit(
        [
          '-c',
          'user.name=SARA fixture',
          '-c',
          'user.email=fixture@example.invalid',
          'commit',
          '-m',
          'fixture',
        ],
        main
      )
      runGit(['worktree', 'add', '-b', 'feature/spaces', spaced], main)
      runGit(['worktree', 'add', '--detach', unicode, 'HEAD'], main)
      runGit(['worktree', 'lock', '--reason', 'fixture lock', unicode], main)
      writeFileSync(join(spaced, 'dirty ü.txt'), 'dirty\n')

      const listed = parseWorktreeList(runGit(GIT_WORKTREE_LIST_ARGUMENTS, main))
      expect(listed).toHaveLength(3)
      const records = new Map(listed.map((record) => [record.path, record]))
      expect([...records.keys()].sort()).toEqual([main, spaced, unicode].sort())

      const mainItem = bindInventoryItem(
        records.get(main)!,
        parseStatus(runGit(GIT_STATUS_ARGUMENTS, main)),
        main
      )
      const dirtyItem = bindInventoryItem(
        records.get(spaced)!,
        parseStatus(runGit(GIT_STATUS_ARGUMENTS, spaced)),
        spaced
      )
      const detachedItem = bindInventoryItem(
        records.get(unicode)!,
        parseStatus(runGit(GIT_STATUS_ARGUMENTS, unicode)),
        unicode
      )

      expect(mainItem).toMatchObject({ branch: 'main', dirty: false, lockedReason: null })
      expect(dirtyItem).toMatchObject({ branch: 'feature/spaces', dirty: true })
      expect(detachedItem).toMatchObject({
        branch: null,
        dirty: false,
        lockedReason: 'fixture lock',
      })
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true })
    }
  })
})
