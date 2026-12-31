import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { canonicalizeBundleContentTreeV1, sha256BundleContentTreeV1 } from '@sara/plugin-contracts'

import { FileContentTreeStore, UnconfiguredContentTreeStore } from '../content-tree-store'

const tree = {
  content_tree_version: 1,
  hash_algorithm: 'sha256',
  entries: [
    {
      path: 'server/index.js',
      type: 'file',
      byte_length: 10,
      sha256: 'd'.repeat(64),
      executable: false,
    },
    { path: 'ui/app.js', type: 'file', byte_length: 20, sha256: 'e'.repeat(64), executable: false },
    {
      path: 'ui/index.html',
      type: 'file',
      byte_length: 30,
      sha256: 'f'.repeat(64),
      executable: false,
    },
  ],
}

describe('FileContentTreeStore', () => {
  let root: string
  let treeHash: string

  const place = async (hash: string, bytes: string) => {
    await mkdir(join(root, hash.slice(0, 2)), { recursive: true })
    await writeFile(join(root, hash.slice(0, 2), hash), bytes)
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'plugin-content-tree-'))
    treeHash = sha256BundleContentTreeV1(tree)
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('returns the descriptor of a file in a self-verifying tree', async () => {
    await place(treeHash, canonicalizeBundleContentTreeV1(tree))
    const store = new FileContentTreeStore(root)
    expect(await store.lookup({ treeSha256: treeHash, path: 'ui/index.html' })).toEqual({
      kind: 'found',
      entry: tree.entries[2],
    })
    expect(await store.lookup({ treeSha256: treeHash, path: 'ui/missing.js' })).toEqual({
      kind: 'no_such_path',
    })
  })

  it('is unavailable when the tree is missing, when it does not hash to its name, or is invalid', async () => {
    const store = new FileContentTreeStore(root)
    expect((await store.lookup({ treeSha256: treeHash, path: 'ui/index.html' })).kind).toBe(
      'unavailable'
    )

    const other = { ...tree, entries: tree.entries.slice(1) }
    await place(treeHash, canonicalizeBundleContentTreeV1(other))
    expect(
      await new FileContentTreeStore(root).lookup({ treeSha256: treeHash, path: 'ui/app.js' })
    ).toEqual({
      kind: 'unavailable',
      code: 'PLUGIN_CONTENT_TREE_HASH_MISMATCH',
    })

    await place(treeHash, '{"content_tree_version":1}')
    expect(
      (await new FileContentTreeStore(root).lookup({ treeSha256: treeHash, path: 'ui/app.js' }))
        .kind
    ).toBe('unavailable')
  })

  it('does not follow a symlink in place of the tree document', async () => {
    const elsewhere = join(root, 'elsewhere.json')
    await writeFile(elsewhere, canonicalizeBundleContentTreeV1(tree))
    await mkdir(join(root, treeHash.slice(0, 2)), { recursive: true })
    await symlink(elsewhere, join(root, treeHash.slice(0, 2), treeHash))
    expect(
      (await new FileContentTreeStore(root).lookup({ treeSha256: treeHash, path: 'ui/app.js' }))
        .kind
    ).toBe('unavailable')
  })

  it('refuses a relative root and answers unavailable when unconfigured', async () => {
    expect(() => new FileContentTreeStore('relative/root')).toThrow()
    expect((await new UnconfiguredContentTreeStore().lookup()).kind).toBe('unavailable')
  })
})
