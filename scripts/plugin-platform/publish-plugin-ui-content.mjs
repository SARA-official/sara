#!/usr/bin/env node
/**
 * Publishes the UI content of a stored, released plugin bundle into the flat content-addressed
 * store that the plugin gateway and Core's gateway resolution read (the "publisher side" the
 * gateway README leaves out of its own slice).
 *
 *   node scripts/plugin-platform/publish-plugin-ui-content.mjs \
 *     --store-dir <bundle store> --bundle-sha256 <archive sha256> --content-root <UI content root> \
 *     [--content-tree-sha256 <expected tree sha256>]
 *
 * Input: `<store-dir>/sha256/<bundle-sha256>/`, the unpacked bundle `store-plugin-bundle.mjs` wrote
 * (`SARA_PLUGIN_BUNDLE_STORE_DIR`). Output, under `--content-root` (`SARA_PLUGIN_UI_CONTENT_ROOT` in
 * Core and `PLUGIN_GATEWAY_ASSET_ROOT` in the gateway — the same directory):
 *
 * - `<root>/<hh>/<file sha256>` for every file the manifest's UI scope admits
 *   (`apps/core/src/plugins/gateway/ui-asset-scope.ts`, the same function Core applies before it
 *   describes an asset) — read by `apps/plugin-gateway/src/assets.ts` `FileAssetSource`. Backend
 *   code, migrations and the manifest are never copied.
 * - `<root>/<hh>/<tree sha256>`: the canonical content-tree document of the WHOLE bundle — read by
 *   `apps/core/src/plugins/gateway/content-tree-store.ts` `FileContentTreeStore`, which accepts it
 *   only when its canonical digest equals the hash it was looked up by. That hash is the
 *   publication pointer's `ui_content_sha256` (= the signed `content_tree_sha256`), which the
 *   activation path already writes to `plugin_publication`; nothing in the database changes here.
 *
 * Safety: the release directory is walked with `lstat` and every file opened `O_NOFOLLOW`; symbolic
 * links, hard links, special files, unsafe or `node_modules` paths and oversize trees are refused.
 * With `--content-tree-sha256`, the recomputed tree must equal it before anything is written. Each
 * blob is staged in the content root, re-hashed, and linked into place with `link()` (never
 * overwriting); an existing blob is accepted only when it is a regular file whose bytes hash to its
 * name, otherwise the run refuses. The tree document is written last, so a tree is never visible
 * before all of its UI blobs are. Re-running with the same bundle is a no-op (idempotent).
 */
import { createHash, randomBytes } from 'node:crypto'
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { require as tsxRequire } from 'tsx/cjs/api'

// Same checkout-relative resolution as store-plugin-bundle.mjs: the tool uses the contracts and the
// UI scope rule of its own tree, never whatever a borrowed node_modules resolves to.
const contracts = tsxRequire('../../packages/plugin-contracts/src/index.ts', import.meta.url)
const {
  MAX_BUNDLE_CONTENT_BYTES,
  MAX_BUNDLE_CONTENT_TREE_ENTRIES,
  canonicalizeBundleContentTreeV1,
  isSafeBundleRelativePath,
  sha256BundleContentTreeV1,
} = contracts
const { deriveUiAssetScope, isUiAssetPath } = tsxRequire(
  '../../apps/core/src/plugins/gateway/ui-asset-scope.ts',
  import.meta.url
)

const SHA256_HEX = /^[0-9a-f]{64}$/u

export class PublishUiContentError extends Error {
  constructor(message) {
    super(message)
    this.name = 'PublishUiContentError'
  }
}

const fail = (message) => {
  throw new PublishUiContentError(message)
}

const sha256Hex = (bytes) => createHash('sha256').update(bytes).digest('hex')
const compareUtf8 = (left, right) => Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'))

/** Reads one regular, single-linked file through a non-following descriptor. */
function readFileNoFollow(path, label, maxBytes) {
  let fd
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK)
  } catch {
    fail(`${label} cannot be opened (missing, unreadable, or a symbolic link).`)
  }
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile()) fail(`${label} is not a regular file.`)
    if (stat.nlink !== 1) fail(`${label} is hard-linked; refusing to trust its content.`)
    if (stat.size > maxBytes) fail(`${label} exceeds the maximum bundle size.`)
    const buffer = Buffer.alloc(stat.size)
    let length = 0
    while (length < buffer.length) {
      const read = readSync(fd, buffer, length, buffer.length - length, null)
      if (read === 0) break
      length += read
    }
    if (length !== buffer.length) fail(`${label} changed size while it was being read.`)
    return buffer
  } finally {
    closeSync(fd)
  }
}

/** Walks a stored release directory into sorted `{ path, bytes, sha256 }` records. */
export function readStoredBundle(releaseRoot) {
  let rootStat
  try {
    rootStat = lstatSync(releaseRoot)
  } catch {
    fail('The stored bundle does not exist in the bundle store.')
  }
  if (!rootStat.isDirectory()) fail('The stored bundle is not a directory (or is a symbolic link).')
  const files = []
  let totalBytes = 0
  const walk = (relative) => {
    const absolute = relative === '' ? releaseRoot : join(releaseRoot, ...relative.split('/'))
    for (const name of readdirSync(absolute)) {
      const child = relative === '' ? name : `${relative}/${name}`
      const stat = lstatSync(join(absolute, name))
      if (stat.isSymbolicLink()) fail(`Stored bundle contains a symbolic link: ${child}`)
      if (stat.isDirectory()) {
        walk(child)
        continue
      }
      if (!stat.isFile()) fail(`Stored bundle contains a special file: ${child}`)
      if (!isSafeBundleRelativePath(child)) fail(`Stored bundle path is not safe: ${child}`)
      if (child.split('/').some((segment) => segment.toLowerCase() === 'node_modules')) {
        fail(`Stored bundle contains a node_modules path: ${child}`)
      }
      totalBytes += stat.size
      if (files.length + 1 > MAX_BUNDLE_CONTENT_TREE_ENTRIES || totalBytes > MAX_BUNDLE_CONTENT_BYTES) {
        fail('Stored bundle exceeds the content tree limits.')
      }
      const bytes = readFileNoFollow(join(absolute, name), child, MAX_BUNDLE_CONTENT_BYTES)
      files.push({ path: child, bytes, sha256: sha256Hex(bytes) })
    }
  }
  walk('')
  return files.sort((left, right) => compareUtf8(left.path, right.path))
}

/** The canonical content-tree document (same shape sign-plugin-version.mjs signs). */
export function contentTreeDocument(files) {
  return {
    content_tree_version: 1,
    hash_algorithm: 'sha256',
    entries: files.map((file) => ({
      path: file.path,
      type: 'file',
      byte_length: file.bytes.byteLength,
      sha256: file.sha256,
      executable: false,
    })),
  }
}

/** Ensures `<root>/<hh>` exists as a real directory (never a symbolic link). */
function fanOutDirectory(root, sha256) {
  const directory = join(root, sha256.slice(0, 2))
  try {
    mkdirSync(directory, { mode: 0o755 })
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error
  }
  const stat = lstatSync(directory)
  if (!stat.isDirectory()) fail(`Content root fan-out ${sha256.slice(0, 2)} is not a real directory.`)
  return directory
}

/**
 * Writes `bytes` to `<root>/<hh>/<sha256>` unless an identical blob is already there. Never
 * overwrites: a present blob whose content does not hash to its name is refused.
 * Returns 'written' or 'present'.
 */
export function writeBlob(root, sha256, bytes) {
  if (!SHA256_HEX.test(sha256) || sha256Hex(bytes) !== sha256) {
    fail(`Blob digest mismatch for ${sha256}; refusing to write it.`)
  }
  const directory = fanOutDirectory(root, sha256)
  const target = join(directory, sha256)
  const verifyExisting = () => {
    const existing = readFileNoFollow(target, `Existing blob ${sha256}`, MAX_BUNDLE_CONTENT_BYTES)
    if (sha256Hex(existing) !== sha256) {
      fail(`Existing blob ${sha256} does not match its content address; refusing to overwrite it.`)
    }
    return 'present'
  }
  try {
    lstatSync(target)
    return verifyExisting()
  } catch (error) {
    if (error instanceof PublishUiContentError) throw error
    if (error?.code !== 'ENOENT') throw error
  }

  const stage = join(root, `.ui-content-stage-${randomBytes(12).toString('hex')}`)
  const fd = openSync(
    stage,
    fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW,
    0o644
  )
  try {
    let offset = 0
    while (offset < bytes.length) offset += writeSync(fd, bytes, offset, bytes.length - offset)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  try {
    if (sha256Hex(readFileNoFollow(stage, 'Staged blob', MAX_BUNDLE_CONTENT_BYTES)) !== sha256) {
      fail(`Staged blob ${sha256} did not read back with its digest.`)
    }
    try {
      linkSync(stage, target)
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      return verifyExisting()
    }
    return 'written'
  } finally {
    unlinkSync(stage)
  }
}

/**
 * Publishes the UI content of `<storeDir>/sha256/<bundleSha256>/` into `contentRoot`.
 * Returns `{ content_tree_sha256, ui_files, blobs_written, blobs_present, tree_status }`.
 */
export function publishPluginUiContent({ storeDir, bundleSha256, contentRoot, expectedContentTreeSha256 }) {
  if (!SHA256_HEX.test(bundleSha256 ?? '')) fail('--bundle-sha256 must be a lowercase SHA-256 hex digest.')
  if (expectedContentTreeSha256 !== undefined && !SHA256_HEX.test(expectedContentTreeSha256)) {
    fail('--content-tree-sha256 must be a lowercase SHA-256 hex digest.')
  }
  if (!isAbsolute(contentRoot ?? '') || contentRoot.includes('\0')) {
    fail('--content-root must be an absolute path.')
  }
  const root = resolve(contentRoot)
  mkdirSync(root, { recursive: true, mode: 0o755 })
  if (!lstatSync(root).isDirectory()) fail('--content-root must be a real directory, not a symbolic link.')

  const files = readStoredBundle(join(resolve(storeDir), 'sha256', bundleSha256))
  const tree = contentTreeDocument(files)
  let treeSha256
  let treeBytes
  try {
    treeSha256 = sha256BundleContentTreeV1(tree)
    treeBytes = Buffer.from(canonicalizeBundleContentTreeV1(tree), 'utf8')
  } catch {
    fail('The stored bundle does not form a valid content tree.')
  }
  if (sha256Hex(treeBytes) !== treeSha256) fail('Canonical tree bytes do not hash to the tree digest.')
  if (expectedContentTreeSha256 !== undefined && treeSha256 !== expectedContentTreeSha256) {
    fail(
      `Stored bundle content tree ${treeSha256} does not match the expected ${expectedContentTreeSha256}; nothing was written.`
    )
  }

  const manifestFile = files.find((file) => file.path === 'manifest.json')
  if (manifestFile === undefined) fail('The stored bundle has no manifest.json.')
  let manifest
  try {
    manifest = JSON.parse(manifestFile.bytes.toString('utf8'))
  } catch {
    fail('The stored manifest.json is not readable JSON.')
  }
  const scope = deriveUiAssetScope(manifest)
  if (scope === null) fail('The stored manifest does not declare a readable UI scope.')

  const uiFiles = files.filter((file) => isUiAssetPath(scope, file.path))
  let written = 0
  let present = 0
  for (const file of uiFiles) {
    if (writeBlob(root, file.sha256, file.bytes) === 'written') written += 1
    else present += 1
  }
  const treeStatus = writeBlob(root, treeSha256, treeBytes)
  return {
    content_tree_sha256: treeSha256,
    ui_files: uiFiles.map((file) => ({ path: file.path, sha256: file.sha256, byte_length: file.bytes.byteLength })),
    blobs_written: written,
    blobs_present: present,
    tree_status: treeStatus,
  }
}

// ------------------------------------------------------------------------------------------------
// CLI
// ------------------------------------------------------------------------------------------------

const FLAGS = new Set(['--store-dir', '--bundle-sha256', '--content-root', '--content-tree-sha256'])

export function parseArguments(argv) {
  const options = {}
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index]
    const value = argv[index + 1]
    if (!FLAGS.has(flag)) fail(`Unknown argument: ${flag}`)
    if (value === undefined || value.startsWith('--')) fail(`${flag} needs a value.`)
    if (Object.hasOwn(options, flag)) fail(`${flag} was given twice.`)
    options[flag] = value
  }
  for (const required of ['--store-dir', '--bundle-sha256', '--content-root']) {
    if (!options[required]) fail(`${required} is required.`)
  }
  return options
}

export function run(argv, { stdout = process.stdout } = {}) {
  const options = parseArguments(argv)
  const result = publishPluginUiContent({
    storeDir: options['--store-dir'],
    bundleSha256: options['--bundle-sha256'],
    contentRoot: options['--content-root'],
    expectedContentTreeSha256: options['--content-tree-sha256'],
  })
  stdout.write(`${JSON.stringify({ bundle_sha256: options['--bundle-sha256'], ...result }, null, 2)}\n`)
  return result
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    run(process.argv.slice(2))
  } catch (error) {
    const message =
      error instanceof PublishUiContentError
        ? error.message
        : `unexpected ${error?.name ?? 'error'}${typeof error?.code === 'string' ? ` (${error.code})` : ''}`
    process.stderr.write(`publish-plugin-ui-content: ${message}\n`)
    process.exitCode = 1
  }
}

export const TOOL_PATH = fileURLToPath(import.meta.url)
