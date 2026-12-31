import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { FileAssetSource } from '../src/assets'
import { ENTRY_BYTES, ENTRY_SHA, OTHER_SHA } from './helpers'

let root = ''
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'plugin-gateway-assets-'))
  await mkdir(join(root, ENTRY_SHA.slice(0, 2)))
  await writeFile(join(root, ENTRY_SHA.slice(0, 2), ENTRY_SHA), ENTRY_BYTES)
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('FileAssetSource', () => {
  it('reads a blob by its content hash', async () => {
    const source = new FileAssetSource(root)
    expect(Buffer.from((await source.read(ENTRY_SHA, 1024))!).equals(ENTRY_BYTES)).toBe(true)
    expect(await source.ready()).toBe(true)
  })

  it('returns null for absent, oversize, non-hex, or symlinked blobs', async () => {
    const source = new FileAssetSource(root)
    expect(await source.read(OTHER_SHA, 1024)).toBeNull()
    expect(await source.read(ENTRY_SHA, 3)).toBeNull()
    expect(await source.read('../../etc/passwd', 1024)).toBeNull()
    await mkdir(join(root, OTHER_SHA.slice(0, 2)), { recursive: true })
    await symlink(
      join(root, ENTRY_SHA.slice(0, 2), ENTRY_SHA),
      join(root, OTHER_SHA.slice(0, 2), OTHER_SHA)
    )
    expect(await source.read(OTHER_SHA, 1024)).toBeNull()
  })

  it('refuses a FIFO in the store without blocking in open()', async () => {
    await mkdir(join(root, OTHER_SHA.slice(0, 2)), { recursive: true })
    execFileSync('mkfifo', [join(root, OTHER_SHA.slice(0, 2), OTHER_SHA)])
    const source = new FileAssetSource(root)
    const result = await Promise.race([
      source.read(OTHER_SHA, 1024),
      new Promise<string>((resolve) => setTimeout(() => resolve('blocked'), 1_000)),
    ])
    expect(result).toBeNull()
  })

  it('is not ready when the root is missing', async () => {
    expect(await new FileAssetSource(join(root, 'missing')).ready()).toBe(false)
  })
})
