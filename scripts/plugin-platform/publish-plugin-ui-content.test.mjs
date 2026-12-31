import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'

import { require as tsxRequire } from 'tsx/cjs/api'

import {
  PublishUiContentError,
  contentTreeDocument,
  parseArguments,
  publishPluginUiContent,
  readStoredBundle,
  run,
} from './publish-plugin-ui-content.mjs'

// The two readers of the store, exactly as they run in production.
const { FileContentTreeStore } = tsxRequire(
  '../../apps/core/src/plugins/gateway/content-tree-store.ts',
  import.meta.url
)
const { FileAssetSource } = tsxRequire('../../apps/plugin-gateway/src/assets.ts', import.meta.url)
const { sha256BundleContentTreeV1 } = tsxRequire(
  '../../packages/plugin-contracts/src/index.ts',
  import.meta.url
)

const scratch = mkdtempSync(join(tmpdir(), 'publish-plugin-ui-content-test-'))
after(() => rmSync(scratch, { recursive: true, force: true }))
let sequence = 0
const fresh = (name) => join(scratch, `${++sequence}-${name}`)
const sha256 = (value) => createHash('sha256').update(value).digest('hex')
const BUNDLE = 'a'.repeat(64)

const MANIFEST = {
  schema_version: '1',
  plugin: { slug: 'ui-probe', name: 'UI Probe', version: '0.1.0', api_version: '1', publisher: 'x', description: 'x' },
  backend: { entrypoint: 'backend/index.mjs', node_range: '>=22 <23' },
  ui: {
    surfaces: [{ key: 'main', kind: 'page', route: '/ui-probe', entrypoint: 'ui/index.mjs' }],
    translations: { en: 'i18n/en.json' },
  },
  storage: { migrations: [{ path: 'sql/0001.sql' }] },
}

const FILES = {
  'manifest.json': JSON.stringify(MANIFEST),
  'backend/index.mjs': 'export const secret = 1\n',
  'sql/0001.sql': 'select 1;\n',
  'ui/index.mjs': 'export default () => "hello"\n',
  'ui/assets/logo.svg': '<svg/>\n',
  'i18n/en.json': '{"hello":"Hello"}\n',
}

/** Lays out `<store>/sha256/<BUNDLE>/` like store-plugin-bundle.mjs does. */
function makeStore(files = FILES) {
  const store = fresh('store')
  const release = join(store, 'sha256', BUNDLE)
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(release, path, '..'), { recursive: true })
    writeFileSync(join(release, path), text, { mode: 0o644 })
  }
  return { store, release }
}

const publish = (store, contentRoot, extra = {}) =>
  publishPluginUiContent({ storeDir: store, bundleSha256: BUNDLE, contentRoot, ...extra })

const expectedTree = (files = FILES) =>
  sha256BundleContentTreeV1(
    contentTreeDocument(
      Object.entries(files)
        .map(([path, text]) => ({ path, bytes: Buffer.from(text), sha256: sha256(text) }))
        .sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)))
    )
  )

describe('publish-plugin-ui-content', () => {
  it('round-trips through Core FileContentTreeStore and the gateway FileAssetSource', async () => {
    const { store } = makeStore()
    const root = fresh('content')
    const result = publish(store, root, { expectedContentTreeSha256: expectedTree() })
    assert.equal(result.content_tree_sha256, expectedTree())
    assert.deepEqual(
      result.ui_files.map((file) => file.path),
      ['i18n/en.json', 'ui/assets/logo.svg', 'ui/index.mjs']
    )

    const trees = new FileContentTreeStore(root)
    const assets = new FileAssetSource(root)
    assert.equal(await assets.ready(), true)
    for (const path of ['ui/index.mjs', 'ui/assets/logo.svg', 'i18n/en.json']) {
      const lookup = await trees.lookup({ treeSha256: result.content_tree_sha256, path })
      assert.equal(lookup.kind, 'found', path)
      assert.equal(lookup.entry.sha256, sha256(FILES[path]))
      const bytes = await assets.read(lookup.entry.sha256, 1024 * 1024)
      assert.equal(Buffer.from(bytes).toString('utf8'), FILES[path])
    }
    // The tree describes the whole bundle (its hash must equal the signed one), but backend code,
    // migrations and the manifest never land in the gateway's store.
    for (const path of ['backend/index.mjs', 'sql/0001.sql', 'manifest.json']) {
      const lookup = await trees.lookup({ treeSha256: result.content_tree_sha256, path })
      assert.equal(lookup.kind, 'found')
      assert.equal(await assets.read(lookup.entry.sha256, 1024 * 1024), null, path)
    }
  })

  it('is idempotent and leaves no staging files behind', () => {
    const { store } = makeStore()
    const root = fresh('content')
    const first = publish(store, root)
    assert.equal(first.blobs_written, 3)
    assert.equal(first.tree_status, 'written')
    const second = publish(store, root)
    assert.equal(second.blobs_written, 0)
    assert.equal(second.blobs_present, 3)
    assert.equal(second.tree_status, 'present')
    assert.equal(second.content_tree_sha256, first.content_tree_sha256)
    assert.deepEqual(
      readdirSync(root).filter((name) => name.startsWith('.')),
      []
    )
  })

  it('refuses a stored bundle whose content tree does not match the expected digest, writing nothing', () => {
    const { store } = makeStore({ ...FILES, 'ui/index.mjs': 'tampered\n' })
    const root = fresh('content')
    assert.throws(
      () => publish(store, root, { expectedContentTreeSha256: expectedTree() }),
      (error) => error instanceof PublishUiContentError && /does not match the expected/u.test(error.message)
    )
    assert.deepEqual(readdirSync(root), [])
  })

  it('refuses to overwrite an existing blob whose bytes do not match its address', () => {
    const { store } = makeStore()
    const root = fresh('content')
    const digest = sha256(FILES['ui/index.mjs'])
    mkdirSync(join(root, digest.slice(0, 2)), { recursive: true })
    writeFileSync(join(root, digest.slice(0, 2), digest), 'substituted\n')
    assert.throws(() => publish(store, root), /does not match its content address/u)
  })

  it('refuses traversal in the bundle digest and relative content roots', () => {
    const { store } = makeStore()
    assert.throws(
      () => publishPluginUiContent({ storeDir: store, bundleSha256: '../../etc', contentRoot: fresh('c') }),
      /must be a lowercase SHA-256/u
    )
    assert.throws(() => publish(store, 'relative/root'), /absolute path/u)
  })

  it('refuses symbolic links in the stored bundle and in the content root', () => {
    const { store, release } = makeStore()
    symlinkSync('/etc/passwd', join(release, 'ui', 'leak.txt'))
    assert.throws(() => publish(store, fresh('content')), /symbolic link: ui\/leak\.txt/u)

    const clean = makeStore()
    const root = fresh('content')
    const outside = fresh('outside')
    mkdirSync(root)
    mkdirSync(outside)
    const digest = sha256(FILES['i18n/en.json'])
    symlinkSync(outside, join(root, digest.slice(0, 2)))
    assert.throws(() => publish(clean.store, root), /not a real directory/u)
    assert.deepEqual(readdirSync(outside), [])

    const linkedRoot = fresh('linked-root')
    symlinkSync(outside, linkedRoot)
    assert.throws(() => publish(clean.store, linkedRoot), /real directory/u)
  })

  it('refuses a hard-linked file in the stored bundle', () => {
    const { release } = makeStore()
    linkSync(join(release, 'ui', 'index.mjs'), join(release, '..', 'outside-link'))
    assert.throws(() => readStoredBundle(release), /hard-linked/u)
  })

  it('parses the CLI and prints the tree digest', () => {
    const { store } = makeStore()
    assert.throws(() => parseArguments(['--store-dir', store]), /--bundle-sha256 is required/u)
    assert.throws(() => parseArguments(['--nope', 'x']), /Unknown argument/u)
    let out = ''
    const result = run(
      ['--store-dir', store, '--bundle-sha256', BUNDLE, '--content-root', fresh('content')],
      { stdout: { write: (text) => (out += text) } }
    )
    assert.equal(JSON.parse(out).content_tree_sha256, result.content_tree_sha256)
  })
})
