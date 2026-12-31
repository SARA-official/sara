import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'

import { sha256BundleContentTreeV1, type BundleContentTreeEntryV1 } from '@sara/plugin-contracts'

/**
 * Per-file descriptors of a published UI content tree, read from the content-addressed store.
 *
 * The publication pointer holds only the tree hash (`ui_content_sha256`, which the release
 * attestation requires to equal the bundle's `content_tree_sha256`). The tree document itself — the
 * sorted `{path, sha256, byte_length}` list — is stored by the publisher in the same
 * content-addressed store as every file, under its own hash: `<root>/<hh>/<tree sha256>`. That makes
 * the blob self-verifying: it is accepted only when its canonical content-tree digest equals the
 * hash it was looked up by, so the store is not trusted for anything (PLG-002, ADR-016).
 *
 * Opened with `O_NOFOLLOW`, size-bounded before it is read, and cached by hash (the content is
 * immutable by construction, so a cached tree can never be stale).
 */
export const MAX_CONTENT_TREE_DOCUMENT_BYTES = 16 * 1024 * 1024
const MAX_CACHED_TREES = 64

export type ContentTreeLookup =
  | { readonly kind: 'found'; readonly entry: BundleContentTreeEntryV1 }
  | { readonly kind: 'no_such_path' }
  | { readonly kind: 'unavailable'; readonly code: string }

export interface ContentTreePort {
  lookup(input: { readonly treeSha256: string; readonly path: string }): Promise<ContentTreeLookup>
}

type LoadedTree =
  | { readonly kind: 'tree'; readonly entries: ReadonlyMap<string, BundleContentTreeEntryV1> }
  | { readonly kind: 'unavailable'; readonly code: string }

export class FileContentTreeStore implements ContentTreePort {
  readonly #root: string
  readonly #cache = new Map<string, ReadonlyMap<string, BundleContentTreeEntryV1>>()

  constructor(root: string) {
    if (!isAbsolute(root) || root.includes('\0')) {
      throw new Error('The UI content root must be an absolute path.')
    }
    this.#root = root
  }

  async lookup(input: {
    readonly treeSha256: string
    readonly path: string
  }): Promise<ContentTreeLookup> {
    const tree = await this.#load(input.treeSha256)
    if (tree.kind === 'unavailable') return tree
    const entry = tree.entries.get(input.path)
    return entry === undefined || entry.type !== 'file'
      ? { kind: 'no_such_path' }
      : { kind: 'found', entry }
  }

  async #load(treeSha256: string): Promise<LoadedTree> {
    if (!/^[a-f0-9]{64}$/u.test(treeSha256)) {
      return { kind: 'unavailable', code: 'PLUGIN_CONTENT_TREE_HASH_INVALID' }
    }
    const cached = this.#cache.get(treeSha256)
    if (cached !== undefined) {
      this.#cache.delete(treeSha256)
      this.#cache.set(treeSha256, cached)
      return { kind: 'tree', entries: cached }
    }

    let bytes: Buffer
    try {
      const handle = await open(
        join(this.#root, treeSha256.slice(0, 2), treeSha256),
        constants.O_RDONLY | constants.O_NOFOLLOW
      )
      try {
        const info = await handle.stat()
        if (!info.isFile() || info.size > MAX_CONTENT_TREE_DOCUMENT_BYTES) {
          return { kind: 'unavailable', code: 'PLUGIN_CONTENT_TREE_UNREADABLE' }
        }
        bytes = await handle.readFile()
      } finally {
        await handle.close()
      }
    } catch {
      return { kind: 'unavailable', code: 'PLUGIN_CONTENT_TREE_UNREADABLE' }
    }
    if (bytes.length > MAX_CONTENT_TREE_DOCUMENT_BYTES) {
      return { kind: 'unavailable', code: 'PLUGIN_CONTENT_TREE_UNREADABLE' }
    }

    let entries: Map<string, BundleContentTreeEntryV1>
    try {
      const document = JSON.parse(bytes.toString('utf8')) as unknown
      // Validates the strict schema and computes the canonical digest in one step; throws on any
      // shape violation.
      if (sha256BundleContentTreeV1(document) !== treeSha256) {
        return { kind: 'unavailable', code: 'PLUGIN_CONTENT_TREE_HASH_MISMATCH' }
      }
      const tree = document as { entries: readonly BundleContentTreeEntryV1[] }
      entries = new Map(tree.entries.map((entry) => [entry.path, entry]))
    } catch {
      return { kind: 'unavailable', code: 'PLUGIN_CONTENT_TREE_INVALID' }
    }

    this.#cache.set(treeSha256, entries)
    while (this.#cache.size > MAX_CACHED_TREES) {
      const oldest = this.#cache.keys().next().value
      if (oldest === undefined) break
      this.#cache.delete(oldest)
    }
    return { kind: 'tree', entries }
  }
}

/** Used when no content root is configured: every lookup is unavailable (fail closed). */
export class UnconfiguredContentTreeStore implements ContentTreePort {
  async lookup(): Promise<ContentTreeLookup> {
    return { kind: 'unavailable', code: 'PLUGIN_CONTENT_ROOT_UNCONFIGURED' }
  }
}
