#!/usr/bin/env node
/**
 * Unpacks a signed plugin bundle archive into the content-addressed bundle store that
 * `resolveBundleStoreRoot` (`apps/core/src/plugins/installation/release-lifecycle.ts`) and
 * `createDirectoryBundleReader` (`apps/core/src/plugins/installation/migration-source.ts`) read:
 * an immutable directory tree `<dir>/sha256/<bundleSha256>/`, holding the bundle's files at their
 * bundle-relative paths directly (no extra nesting level — a migration declared at
 * `migrations/0001.sql` in the manifest reads back from `<dir>/sha256/<sha>/migrations/0001.sql`).
 *
 *   node scripts/plugin-platform/store-plugin-bundle.mjs \
 *     --bundle <bundle.tgz> --store-dir <dir> \
 *     (--registration <body.json> | --bundle-sha256 <sha256 hex>)
 *
 * `--registration` is the exact `body.json` that `sign-plugin-version.mjs` writes for
 * `POST /api/admin/plugins/versions`; its `bundleSha256` field (and `bundleRef`, if present) is the
 * expected digest. `--bundle-sha256` gives the digest directly, for callers that already verified
 * or already hold it (e.g. from a prior registration response) without keeping the body file
 * around.
 *
 * What this refuses, and why:
 *
 * - The archive's SHA-256 must equal the expected digest before a single byte is unpacked — this is
 *   the content address the reader trusts, not something the archive gets to assert about itself.
 * - Every tar entry must be a plain file or directory at a safe bundle-relative path
 *   (`isSafeBundleRelativePath`, the same contract `sign-plugin-version.mjs` and the runner's own
 *   `validateArchivePath` enforce): no absolute path, no `..` segment, no empty segment, and the
 *   resolved path must stay inside the release directory. Symbolic links, hard links, character or
 *   block devices, and FIFOs are refused outright — a store that followed a symlink entry could be
 *   made to write anywhere the store-writer's uid can reach.
 * - Entry count and per-file/aggregate byte totals are bounded by the same
 *   `MAX_BUNDLE_CONTENT_TREE_ENTRIES` / `MAX_BUNDLE_CONTENT_BYTES` the bundle-integrity contract
 *   uses, so a hostile archive cannot exhaust disk before its digest mismatch would otherwise be
 *   caught (the digest check runs first regardless).
 *
 * How it lands the release: entries are extracted into a fresh temporary directory beside the store
 * (`<dir>/.bundle-store-stage-<random>`, same filesystem), then the whole tree is published with one
 * `rename()` to `<dir>/sha256/<sha>/` — never written file-by-file into the final path. If the target
 * already exists (a re-run, or a second publisher racing the same content), the staged tree is
 * compared file-for-file against what is already published; identical content is treated as success
 * (idempotent) and the stage is discarded, and a mismatch — which the digest check already makes
 * unreachable for a correct archive — is refused loudly rather than silently overwritten. Directories
 * are published mode 0755 and files mode 0644, world-readable and not world-writable, matching what
 * the reader (running as the same store-owning account) needs and nothing more.
 */
import { createHash } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { require as tsxRequire } from 'tsx/cjs/api'

// The contracts package publishes raw TypeScript with extensionless imports; tsx's CommonJS loader
// resolves those. The path is relative to THIS file, so the tool always uses the contracts of its
// own checkout — never whatever `@sara/plugin-contracts` resolves to from a borrowed node_modules.
const contracts = tsxRequire('../../packages/plugin-contracts/src/index.ts', import.meta.url)
const { MAX_BUNDLE_CONTENT_BYTES, MAX_BUNDLE_CONTENT_TREE_ENTRIES, isSafeBundleRelativePath } =
  contracts

// `tar` is a dependency of apps/plugin-runner, not of the repository root — a root-level import
// only resolves where node_modules happens to be shared, so resolve it from the package that
// actually declares it, exactly like sign-plugin-version.test.mjs does.
const { Parser } = createRequire(
  new URL('../../apps/plugin-runner/package.json', import.meta.url)
)('tar')

const SHA256_HEX = /^[0-9a-f]{64}$/u

export class StoreToolError extends Error {
  constructor(message) {
    super(message)
    this.name = 'StoreToolError'
  }
}

const fail = (message) => {
  throw new StoreToolError(message)
}

const sha256Hex = (bytes) => createHash('sha256').update(bytes).digest('hex')

// ------------------------------------------------------------------------------------------------
// Expected digest
// ------------------------------------------------------------------------------------------------

/** Reads the expected bundle digest from a registration body, as `sign-plugin-version.mjs` wrote it. */
export function expectedDigestFromRegistration(registrationJson) {
  let value
  try {
    value = JSON.parse(registrationJson)
  } catch {
    fail('--registration is not readable JSON.')
  }
  const bundleSha256 = value?.bundleSha256
  if (typeof bundleSha256 !== 'string' || !SHA256_HEX.test(bundleSha256)) {
    fail('--registration has no valid bundleSha256 field.')
  }
  if (
    value.bundleRef !== undefined &&
    value.bundleRef !== `sha256/${bundleSha256}`
  ) {
    fail('--registration bundleRef does not match its bundleSha256.')
  }
  return bundleSha256
}

// ------------------------------------------------------------------------------------------------
// Reading the archive bytes through one non-following descriptor
// ------------------------------------------------------------------------------------------------

function readRegularFileNoFollow(path, maxBytes, notFoundMessage) {
  let fd
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK)
  } catch {
    fail(notFoundMessage)
  }
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile()) fail(`${path} is not a regular file.`)
    if (stat.nlink !== 1) fail(`${path} is hard-linked; refusing to trust its content.`)
    if (stat.size > maxBytes) fail(`${path} is larger than the maximum bundle size.`)
    const buffer = Buffer.alloc(stat.size)
    let length = 0
    while (length < buffer.length) {
      const read = readSync(fd, buffer, length, buffer.length - length, null)
      if (read === 0) break
      length += read
    }
    if (length !== buffer.length) fail(`${path} changed size while it was being read.`)
    return buffer
  } finally {
    closeSync(fd)
  }
}

// ------------------------------------------------------------------------------------------------
// Safe extraction: archive -> validated entries -> a fresh staging directory
// ------------------------------------------------------------------------------------------------

const REJECTED_TAR_TYPES = new Set([
  'SymbolicLink',
  'Link',
  'CharacterDevice',
  'BlockDevice',
  'FIFO',
])

/** One tar entry's bytes, buffered (bundles are already bounded well below available memory). */
async function readEntryBytes(entry) {
  const chunks = []
  let total = 0
  for await (const chunk of entry) {
    total += chunk.length
    if (total > MAX_BUNDLE_CONTENT_BYTES) {
      fail(`Bundle entry ${JSON.stringify(entry.path)} exceeds the maximum bundle file size.`)
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, total)
}

const safeChild = (root, relativePath) => {
  const target = resolve(root, relativePath)
  if (target !== root && !target.startsWith(`${root}${sep}`)) {
    fail(`Archive entry path escapes the store root: ${relativePath}`)
  }
  return target
}

/**
 * Extracts every entry of a validated tar archive into `stageRoot`, which must already exist and be
 * empty. Refuses anything that is not a plain file or directory at a safe bundle-relative path.
 */
export async function extractArchiveToStage(archiveBytes, stageRoot) {
  const parser = new Parser({ strict: true })
  const entries = []
  let parseError = null
  parser.on('error', (error) => {
    parseError = parseError ?? error
  })
  const seenPaths = new Set()
  const pending = []

  /**
   * Every entry's underlying Minipass stream must be drained (read to completion, or explicitly
   * `.resume()`d) or the parser stalls waiting for it and `extractArchiveToStage` never settles —
   * measured while testing a rejected traversal entry. So every rejection path below drains the
   * entry FIRST, then reports the failure; only the happy path for a file drains by reading it.
   */
  async function processEntry(entry) {
    const rejectEntry = (message) => {
      entry.resume()
      fail(message)
    }
    try {
      if (REJECTED_TAR_TYPES.has(entry.type)) {
        rejectEntry(`Bundle contains a ${entry.type} entry, which is never a plugin file: ${entry.path}`)
      }
      if (entry.type !== 'File' && entry.type !== 'OldFile' && entry.type !== 'Directory') {
        rejectEntry(`Bundle contains an unsupported archive entry: ${entry.path} (${entry.type})`)
      }
      // node-tar normalizes leading "./" and trailing "/" for directories; re-validate the exact
      // stored path ourselves rather than trusting that normalization.
      const rawPath = entry.path.replace(/\/+$/u, '')
      if (rawPath.startsWith('/') || rawPath.includes('\\')) {
        rejectEntry(`Archive entry path is not bundle-relative: ${entry.path}`)
      }
      const normalized = rawPath.replace(/^\.\/+/u, '')
      if (!isSafeBundleRelativePath(normalized)) {
        rejectEntry(`Archive entry path is not a safe bundle-relative path: ${entry.path}`)
      }
      if (normalized.split('/').some((segment) => segment.toLowerCase() === 'node_modules')) {
        rejectEntry(`Bundle contains a node_modules path: ${entry.path}`)
      }
      if (entries.length + 1 > MAX_BUNDLE_CONTENT_TREE_ENTRIES) {
        rejectEntry('Bundle has too many entries.')
      }
      if (seenPaths.has(normalized)) rejectEntry(`Bundle contains a duplicate path: ${normalized}`)
      seenPaths.add(normalized)
      const target = safeChild(stageRoot, normalized)
      if (entry.type === 'Directory') {
        mkdirSync(target, { recursive: true, mode: 0o755 })
        entries.push({ path: normalized, type: 'directory' })
        entry.resume()
        return
      }
      mkdirSync(dirname(target), { recursive: true, mode: 0o755 })
      const bytes = await readEntryBytes(entry)
      // O_EXCL: two entries at the same normalized path already refused above, so this is a
      // second line of defense, not the primary check.
      const fd = openSync(
        target,
        fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW,
        0o644
      )
      try {
        let offset = 0
        while (offset < bytes.length) {
          offset += writeSync(fd, bytes, offset, bytes.length - offset)
        }
      } finally {
        closeSync(fd)
      }
      chmodSync(target, 0o644)
      entries.push({ path: normalized, type: 'file', sha256: sha256Hex(bytes), size: bytes.length })
    } catch (error) {
      // Defense in depth: whatever failed above, make sure the entry is drained so the parser can
      // still reach 'end' and this rejection is reported instead of the process hanging.
      try {
        entry.resume()
      } catch {
        /* already drained or destroyed */
      }
      throw error
    }
  }

  parser.on('entry', (entry) => {
    pending.push(
      processEntry(entry).catch((error) => {
        parseError = parseError ?? error
      })
    )
  })
  await new Promise((resolvePromise, rejectPromise) => {
    parser.on('end', resolvePromise)
    parser.on('abort', (error) => rejectPromise(error ?? new Error('Archive parsing aborted.')))
    parser.write(archiveBytes)
    parser.end()
  })
  await Promise.all(pending)
  if (parseError) throw parseError
  return entries.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
}

// ------------------------------------------------------------------------------------------------
// Publishing: stage -> compare-or-adopt -> atomic rename
// ------------------------------------------------------------------------------------------------

function walkDirectory(root) {
  const out = []
  const walk = (relativePath) => {
    const absolute = relativePath === '' ? root : join(root, relativePath)
    for (const name of readdirSync(absolute).sort()) {
      const childRelative = relativePath === '' ? name : `${relativePath}/${name}`
      const childAbsolute = join(absolute, name)
      const stat = lstatSync(childAbsolute)
      if (stat.isSymbolicLink()) fail(`Published bundle store contains a symbolic link: ${childRelative}`)
      if (stat.isDirectory()) {
        out.push({ path: childRelative, type: 'directory' })
        walk(childRelative)
      } else if (stat.isFile()) {
        const bytes = readFileSync(childAbsolute)
        out.push({ path: childRelative, type: 'file', sha256: sha256Hex(bytes), size: bytes.length })
      } else {
        fail(`Published bundle store contains a special file: ${childRelative}`)
      }
    }
  }
  walk('')
  return out.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
}

const sameTree = (left, right) => JSON.stringify(left) === JSON.stringify(right)

/** Mode-hardens a freshly staged tree in place: directories 0755, files 0644. */
function hardenModes(root) {
  chmodSync(root, 0o755)
  for (const name of readdirSync(root)) {
    const path = join(root, name)
    const stat = lstatSync(path)
    if (stat.isSymbolicLink()) fail(`Staged bundle contains a symbolic link: ${name}`)
    if (stat.isDirectory()) hardenModes(path)
    else chmodSync(path, 0o644)
  }
}

/**
 * Verifies the archive against `expectedSha256`, extracts it into a fresh staging directory beside
 * `storeDir`, and publishes it to `<storeDir>/sha256/<expectedSha256>/` with one atomic rename.
 * Returns `{ releaseRoot, status: 'published' | 'already_present' }`.
 */
export async function storeBundle({ archiveBytes, expectedSha256, storeDir }) {
  if (!SHA256_HEX.test(expectedSha256 ?? '')) fail('Expected bundleSha256 must be a SHA-256 hex digest.')
  const actualSha256 = sha256Hex(archiveBytes)
  if (actualSha256 !== expectedSha256) {
    fail(
      `Bundle archive digest ${actualSha256} does not match the expected bundleSha256 ${expectedSha256}.`
    )
  }
  const root = resolve(storeDir)
  mkdirSync(root, { recursive: true, mode: 0o755 })
  const releasesRoot = join(root, 'sha256')
  mkdirSync(releasesRoot, { recursive: true, mode: 0o755 })
  const releaseRoot = join(releasesRoot, expectedSha256)

  const stageRoot = mkdtempSync(join(root, '.bundle-store-stage-'))
  try {
    await extractArchiveToStage(archiveBytes, stageRoot)
    hardenModes(stageRoot)
    try {
      renameSync(stageRoot, releaseRoot)
    } catch (error) {
      if (error?.code !== 'ENOTEMPTY' && error?.code !== 'EEXIST') throw error
      // Already published (a prior run, or a racing publisher for the same content address).
      const staged = walkDirectory(stageRoot)
      const existing = walkDirectory(releaseRoot)
      if (!sameTree(staged, existing)) {
        fail(
          `${releaseRoot} already exists with different content than this archive unpacks to; refusing to overwrite it.`
        )
      }
      rmSync(stageRoot, { recursive: true, force: true })
      return { releaseRoot, status: 'already_present' }
    }
    return { releaseRoot, status: 'published' }
  } catch (error) {
    rmSync(stageRoot, { recursive: true, force: true })
    throw error
  }
}

// ------------------------------------------------------------------------------------------------
// CLI
// ------------------------------------------------------------------------------------------------

const FLAGS = new Set(['--bundle', '--store-dir', '--registration', '--bundle-sha256'])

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
  for (const required of ['--bundle', '--store-dir']) {
    if (!options[required]) fail(`${required} is required.`)
  }
  const fromRegistration = options['--registration'] !== undefined
  const fromDigest = options['--bundle-sha256'] !== undefined
  if (fromRegistration === fromDigest) {
    fail('Give exactly one of --registration <body.json> or --bundle-sha256 <hex digest>.')
  }
  return options
}

export async function run(argv, { stdout = process.stdout } = {}) {
  const options = parseArguments(argv)
  const expectedSha256 = options['--registration']
    ? expectedDigestFromRegistration(
        readRegularFileNoFollow(
          resolve(options['--registration']),
          MAX_BUNDLE_CONTENT_BYTES,
          '--registration cannot be opened (missing, unreadable, or a symbolic link).'
        ).toString('utf8')
      )
    : options['--bundle-sha256']
  if (options['--bundle-sha256'] !== undefined && !SHA256_HEX.test(options['--bundle-sha256'])) {
    fail('--bundle-sha256 must be a lowercase SHA-256 hex digest.')
  }
  const archiveBytes = readRegularFileNoFollow(
    resolve(options['--bundle']),
    MAX_BUNDLE_CONTENT_BYTES,
    '--bundle cannot be opened (missing, unreadable, or a symbolic link).'
  )
  const result = await storeBundle({
    archiveBytes,
    expectedSha256,
    storeDir: options['--store-dir'],
  })
  const summary = {
    release_root: result.releaseRoot,
    bundle_sha256: expectedSha256,
    status: result.status,
  }
  stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
  return summary
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  run(process.argv.slice(2)).catch((error) => {
    const message =
      error instanceof StoreToolError
        ? error.message
        : `unexpected ${error?.name ?? 'error'}${typeof error?.code === 'string' ? ` (${error.code})` : ''}`
    process.stderr.write(`store-plugin-bundle: ${message}\n`)
    process.exitCode = 1
  })
}

export const TOOL_PATH = fileURLToPath(import.meta.url)
