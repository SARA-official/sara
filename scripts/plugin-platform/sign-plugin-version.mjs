#!/usr/bin/env node
/**
 * Signs a plugin version and writes the exact request body for `POST /api/admin/plugins/versions`
 * (PLAT-103, `apps/core/src/plugins/catalog/registration.ts`).
 *
 *   node scripts/plugin-platform/sign-plugin-version.mjs \
 *     --key-file <ed25519-pkcs8.pem> --key-id <trusted key id> \
 *     --bundle-dir <dir> --bundle-out <bundle.tgz> \
 *     --out <body.json> [--trust-level internal|verified]
 *
 * `--print-public-key --key-file <pem>` signs nothing: it prints the key's PUBLIC half and its
 * fingerprint, to check a key file against `trusted-publisher-keys.ts` before any signing.
 *
 * or, for a bundle archive built elsewhere, `--descriptor-input <file.json>` in place of
 * `--bundle-dir/--bundle-out`, with `{ "manifestFile", "bundleSha256", "bundleSizeBytes",
 * "contentTreeSha256" }` (manifestFile relative to the input file).
 *
 * What it computes, and where each definition comes from — nothing is re-derived here:
 *
 * - `manifest_sha256`: SHA-256 of the exact `manifest.json` bytes, which the body carries verbatim
 *   as `manifestJson`. That is the runner's definition (`apps/plugin-runner/src/bundle/validation.ts`
 *   hashes the raw manifest entry) and Core's (`registration.ts` hashes `manifestJson`'s UTF-8).
 * - the content tree: one `{ path, type: 'file', byte_length, sha256, executable }` entry per
 *   regular file, sorted by UTF-8 bytes, hashed by the contract's own `sha256BundleContentTreeV1`
 *   (`packages/plugin-contracts/src/bundle-integrity.ts`). `executable` is always false because the
 *   archive below grants no execute bit, the same as the runner's publish metadata.
 * - `bundle_sha256` / `bundleSizeBytes`: SHA-256 and byte length of the bundle ARCHIVE, because the
 *   runner's content-addressed store requires `bundleSha256 === archiveSha256`. With `--bundle-dir`
 *   the tool packs that archive itself — a deterministic ustar tar (files only, mode 0644, uid/gid
 *   0, mtime 0) gzipped with a zero gzip timestamp — and writes it to `--bundle-out`, so the exact
 *   bytes the signature names exist for the bundle-storage slice (W1-C) to upload.
 * - the signed payload is the contract's `BundleSignaturePayloadV1` with Core's
 *   `PLUGIN_RUNTIME_VERSION_SET_V1`, canonicalized by `getBundleSignatureSigningBytesV1`, signed
 *   Ed25519, then verified once more with `verifyDetachedBundleSignatureV1` before anything is
 *   written.
 *
 * Key handling: the private key is read from `--key-file` at run time through one O_NOFOLLOW file
 * descriptor, refused unless it is a regular file owned by the current uid with mode 0400 or 0600,
 * parsed, and the read buffer is zeroed. No byte of it — nor any error text that could contain one —
 * is printed; the only key-derived value printed is the PUBLIC key's SHA-256 fingerprint, which is
 * what `trusted-publisher-keys.ts` records, so the operator can compare before posting. Key material
 * is never accepted through argv or the environment.
 *
 * Output files are created exclusively (an existing file is refused, never overwritten); the body
 * is written 0600.
 */
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto'
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'

import { require as tsxRequire } from 'tsx/cjs/api'

// The contracts package publishes raw TypeScript with extensionless imports; tsx's CommonJS loader
// resolves those, its ESM `tsImport` does not. The path is relative to THIS file, so the tool always
// uses the contracts of its own checkout — never whatever `@sara/plugin-contracts` resolves to.
const contracts = tsxRequire('../../packages/plugin-contracts/src/index.ts', import.meta.url)
const {
  BundleRelativePathSchema,
  MAX_BUNDLE_CONTENT_BYTES,
  PLUGIN_RUNTIME_VERSION_SET_V1,
  getBundleSignatureSigningBytesV1,
  sha256BundleContentTreeV1,
  sha256BundleSignaturePayloadV1,
  validatePluginManifestForActivation,
  verifyDetachedBundleSignatureV1,
} = contracts

const KEY_FILE_MAX_BYTES = 16 * 1024
const ALLOWED_KEY_FILE_MODES = new Set([0o400, 0o600])
const TRUST_LEVELS = new Set(['internal', 'verified'])
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')

export class SignToolError extends Error {
  constructor(message) {
    super(message)
    this.name = 'SignToolError'
  }
}

const fail = (message) => {
  throw new SignToolError(message)
}

const sha256Hex = (bytes) => createHash('sha256').update(bytes).digest('hex')

// ------------------------------------------------------------------------------------------------
// Private key
// ------------------------------------------------------------------------------------------------

/** The key-file policy as a pure decision, so it is testable without chown. */
export function assertKeyFileStat(stat, currentUid) {
  if (!stat.isFile()) fail('--key-file must be a regular file.')
  if (stat.uid !== currentUid) fail('--key-file must be owned by the current user.')
  const mode = stat.mode & 0o777
  if (!ALLOWED_KEY_FILE_MODES.has(mode)) {
    fail(`--key-file mode must be 0400 or 0600, found 0${mode.toString(8)}.`)
  }
  if (stat.size < 1 || stat.size > KEY_FILE_MAX_BYTES) fail('--key-file has an implausible size.')
}

/** Reads and parses the key through one descriptor; returns KeyObjects, never the file bytes. */
export function loadSigningKey(keyFile, currentUid = process.getuid()) {
  let fd
  try {
    // O_NONBLOCK: a FIFO at the path would otherwise block this open until a writer appears; with it
    // the open returns and fstat below refuses the non-regular file.
    fd = openSync(keyFile, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK)
  } catch {
    fail('--key-file cannot be opened (missing, unreadable, or a symbolic link).')
  }
  const buffer = Buffer.alloc(KEY_FILE_MAX_BYTES)
  try {
    const stat = fstatSync(fd)
    assertKeyFileStat(stat, currentUid)
    let length = 0
    for (;;) {
      const read = readSync(fd, buffer, length, buffer.length - length, null)
      if (read === 0) break
      length += read
      if (length >= buffer.length) fail('--key-file has an implausible size.')
    }
    let privateKey
    try {
      privateKey = createPrivateKey({ key: buffer.subarray(0, length), format: 'pem' })
    } catch {
      // The parser's own message is deliberately dropped: it is not ours to vouch for.
      fail('--key-file is not a PEM private key.')
    }
    if (privateKey.asymmetricKeyType !== 'ed25519') fail('--key-file is not an Ed25519 key.')
    const publicKey = createPublicKey(privateKey)
    return { privateKey, publicKeyBase64: rawPublicKeyBase64(publicKey) }
  } finally {
    buffer.fill(0)
    closeSync(fd)
  }
}

export function rawPublicKeyBase64(publicKey) {
  const spki = publicKey.export({ format: 'der', type: 'spki' })
  if (spki.length !== 44 || !spki.subarray(0, 12).equals(ED25519_SPKI_PREFIX)) {
    fail('Unexpected Ed25519 public key encoding.')
  }
  return Buffer.from(spki.subarray(12)).toString('base64')
}

export const publicKeyFingerprint = (publicKeyBase64) =>
  sha256Hex(Buffer.from(publicKeyBase64, 'base64'))

// ------------------------------------------------------------------------------------------------
// Bundle directory -> content tree + deterministic archive
// ------------------------------------------------------------------------------------------------

const compareUtf8 = (left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right))

/**
 * Reads one bundle file through a single O_NOFOLLOW descriptor and checks THAT descriptor, so a
 * path swapped for a link or a special file after the directory walk's lstat is refused instead of
 * followed. A file with more than one hard link is refused too: its bytes are shared with a path
 * outside the bundle (a hard link to a key file would otherwise be packed and signed as content).
 */
function readBundleFile(absolute, child) {
  let fd
  try {
    fd = openSync(absolute, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK)
  } catch {
    fail(`Bundle file cannot be opened (missing, unreadable, or a symbolic link): ${child}`)
  }
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile()) fail(`Bundle contains a special file: ${child}`)
    if (stat.nlink !== 1) fail(`Bundle contains a hard-linked file: ${child}`)
    if (stat.size > MAX_BUNDLE_CONTENT_BYTES) fail(`Bundle file is too large: ${child}`)
    return readFileSync(fd)
  } finally {
    closeSync(fd)
  }
}

/** Every regular file below `root`, as bundle-relative POSIX paths. Links and specials refuse. */
export function collectBundleFiles(root) {
  const files = []
  const walk = (relative) => {
    const absolute = relative === '' ? root : join(root, relative)
    for (const name of readdirSync(absolute)) {
      const child = relative === '' ? name : `${relative}/${name}`
      const stat = lstatSync(join(root, child))
      if (stat.isSymbolicLink()) fail(`Bundle contains a symbolic link: ${child}`)
      if (stat.isDirectory()) {
        walk(child)
        continue
      }
      if (!stat.isFile()) fail(`Bundle contains a special file: ${child}`)
      if (!BundleRelativePathSchema.safeParse(child).success) {
        fail(`Bundle path is not a safe bundle-relative path: ${child}`)
      }
      // The runner's archive import refuses a node_modules segment (validateArchivePath); refuse it
      // here so a signature never names an archive the runner will reject.
      if (child.split('/').some((segment) => segment.toLowerCase() === 'node_modules')) {
        fail(`Bundle contains a node_modules path: ${child}`)
      }
      if (child.toLowerCase().endsWith('.node')) fail(`Bundle contains a native addon: ${child}`)
      files.push({ path: child, bytes: readBundleFile(join(root, child), child) })
    }
  }
  const rootStat = lstatSync(root)
  if (!rootStat.isDirectory()) fail('--bundle-dir must be a directory (not a symbolic link).')
  walk('')
  return files.sort((left, right) => compareUtf8(left.path, right.path))
}

export function contentTreeOf(files) {
  return {
    content_tree_version: 1,
    hash_algorithm: 'sha256',
    entries: files.map((file) => ({
      path: file.path,
      type: 'file',
      byte_length: file.bytes.byteLength,
      sha256: sha256Hex(file.bytes),
      executable: false,
    })),
  }
}

const octal = (value, width) => value.toString(8).padStart(width - 1, '0') + '\0'

function ustarHeader(path, size) {
  const header = Buffer.alloc(512, 0)
  const pathBytes = Buffer.from(path, 'utf8')
  let name = pathBytes
  let prefix = Buffer.alloc(0)
  if (pathBytes.length > 100) {
    const split = path.lastIndexOf('/', path.length - 1)
    const candidatePrefix = split > 0 ? Buffer.from(path.slice(0, split), 'utf8') : null
    const candidateName = split > 0 ? Buffer.from(path.slice(split + 1), 'utf8') : null
    if (!candidatePrefix || candidatePrefix.length > 155 || candidateName.length > 100) {
      fail(`Bundle path is too long for a ustar archive: ${path}`)
    }
    prefix = candidatePrefix
    name = candidateName
  }
  name.copy(header, 0)
  header.write(octal(0o644, 8), 100, 'ascii')
  header.write(octal(0, 8), 108, 'ascii')
  header.write(octal(0, 8), 116, 'ascii')
  header.write(octal(size, 12), 124, 'ascii')
  header.write(octal(0, 12), 136, 'ascii')
  header.fill(0x20, 148, 156)
  header.write('0', 156, 'ascii')
  header.write('ustar\0', 257, 'ascii')
  header.write('00', 263, 'ascii')
  prefix.copy(header, 345)
  let checksum = 0
  for (const byte of header) checksum += byte
  header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii')
  return header
}

/** Deterministic `.tgz`: same files in, same bytes out, on any checkout. */
export function packBundleArchive(files) {
  const blocks = []
  for (const file of files) {
    blocks.push(ustarHeader(file.path, file.bytes.byteLength), file.bytes)
    const padding = (512 - (file.bytes.byteLength % 512)) % 512
    if (padding > 0) blocks.push(Buffer.alloc(padding, 0))
  }
  blocks.push(Buffer.alloc(1024, 0))
  return gzipSync(Buffer.concat(blocks), { level: 9 })
}

// ------------------------------------------------------------------------------------------------
// Descriptor
// ------------------------------------------------------------------------------------------------

function readManifest(manifestBytes) {
  const manifestJson = manifestBytes.toString('utf8')
  if (!Buffer.from(manifestJson, 'utf8').equals(manifestBytes)) {
    fail('manifest.json is not valid UTF-8.')
  }
  let value
  try {
    value = JSON.parse(manifestJson)
  } catch {
    fail('manifest.json is not JSON.')
  }
  const validated = validatePluginManifestForActivation(value)
  if (!validated.success) {
    const paths = validated.issues.slice(0, 10).map((issue) => issue.path.join('.') || '(root)')
    fail(
      `manifest.json fails contract validation: ${[validated.code, ...validated.semantic_rule_ids, ...paths].join(', ')}`
    )
  }
  return { manifestJson, manifest: validated.data }
}

/**
 * Pure core of the tool: from the manifest bytes, the three digests and the key, build the signed
 * body. Exported for tests; the CLI below only gathers inputs and writes files.
 */
export function buildRegistrationBody({
  manifestBytes,
  bundleSha256,
  bundleSizeBytes,
  contentTreeSha256,
  keyId,
  privateKey,
  publicKeyBase64,
  trustLevel = 'internal',
}) {
  if (!TRUST_LEVELS.has(trustLevel)) fail('--trust-level must be internal or verified.')
  if (typeof keyId !== 'string' || keyId.length < 1 || keyId.length > 200)
    fail('--key-id is required.')
  for (const [name, value] of [
    ['bundleSha256', bundleSha256],
    ['contentTreeSha256', contentTreeSha256],
  ]) {
    if (!/^[0-9a-f]{64}$/u.test(value ?? ''))
      fail(`${name} must be a lowercase SHA-256 hex digest.`)
  }
  if (
    !Number.isSafeInteger(bundleSizeBytes) ||
    bundleSizeBytes < 1 ||
    bundleSizeBytes > MAX_BUNDLE_CONTENT_BYTES
  ) {
    fail('bundleSizeBytes is out of range.')
  }
  const { manifestJson, manifest } = readManifest(manifestBytes)
  const plugin = manifest.plugin
  const signedContext = {
    key_id: keyId,
    plugin_slug: plugin.slug,
    plugin_version: plugin.version,
    manifest_sha256: sha256Hex(manifestBytes),
    content_tree_sha256: contentTreeSha256,
    bundle_sha256: bundleSha256,
    runtime_versions: PLUGIN_RUNTIME_VERSION_SET_V1,
  }
  const payload = {
    signature_payload_version: 1,
    signature_context: 'sara.plugin-bundle.v1',
    signature_algorithm: 'ed25519',
    ...signedContext,
  }
  const signature = sign(null, getBundleSignatureSigningBytesV1(payload), privateKey).toString(
    'base64'
  )
  const selfCheck = verifyDetachedBundleSignatureV1(
    {
      signature_format: 'sara.detached-ed25519.v1',
      payload,
      payload_sha256: sha256BundleSignaturePayloadV1(payload),
      signature_base64: signature,
    },
    publicKeyBase64,
    signedContext
  )
  if (!selfCheck.success)
    fail('The signature does not verify against the key pair; nothing written.')

  const body = {
    slug: plugin.slug,
    name: plugin.name,
    ...(plugin.description === undefined ? {} : { description: plugin.description }),
    publisher: plugin.publisher,
    trustLevel,
    version: plugin.version,
    apiVersion: plugin.api_version,
    manifestJson,
    bundleRef: `sha256/${bundleSha256}`,
    bundleSha256,
    uiContentSha256: contentTreeSha256,
    bundleSizeBytes,
    signature,
    signingKeyId: keyId,
  }
  return { body, manifestSha256: signedContext.manifest_sha256 }
}

/** `--bundle-dir`: tree + archive from the directory. */
export function describeBundleDirectory(bundleDir) {
  const files = collectBundleFiles(bundleDir)
  const manifestFile = files.find((file) => file.path === 'manifest.json')
  if (manifestFile === undefined) fail('--bundle-dir has no manifest.json at its root.')
  const { manifest } = readManifest(manifestFile.bytes)
  if (!files.some((file) => file.path === manifest.backend.entrypoint)) {
    fail(`The manifest's backend.entrypoint is not in the bundle: ${manifest.backend.entrypoint}`)
  }
  const archive = packBundleArchive(files)
  return {
    manifestBytes: manifestFile.bytes,
    contentTreeSha256: sha256BundleContentTreeV1(contentTreeOf(files)),
    archive,
    bundleSha256: sha256Hex(archive),
    bundleSizeBytes: archive.byteLength,
  }
}

/** `--descriptor-input`: digests supplied by whoever built the archive. */
export function readDescriptorInput(inputFile) {
  let input
  try {
    input = JSON.parse(readFileSync(inputFile, 'utf8'))
  } catch {
    fail('--descriptor-input is not readable JSON.')
  }
  const allowed = new Set(['manifestFile', 'bundleSha256', 'bundleSizeBytes', 'contentTreeSha256'])
  const unknown = Object.keys(input ?? {}).filter((key) => !allowed.has(key))
  if (unknown.length > 0) fail(`--descriptor-input has unknown fields: ${unknown.join(', ')}`)
  if (typeof input.manifestFile !== 'string') fail('--descriptor-input needs manifestFile.')
  return {
    manifestBytes: readFileSync(resolve(dirname(inputFile), input.manifestFile)),
    bundleSha256: input.bundleSha256,
    bundleSizeBytes: input.bundleSizeBytes,
    contentTreeSha256: input.contentTreeSha256,
    archive: null,
  }
}

// ------------------------------------------------------------------------------------------------
// CLI
// ------------------------------------------------------------------------------------------------

const FLAGS = new Set([
  '--key-file',
  '--key-id',
  '--bundle-dir',
  '--bundle-out',
  '--descriptor-input',
  '--out',
  '--trust-level',
])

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
  for (const required of ['--key-file', '--key-id', '--out']) {
    if (!options[required]) fail(`${required} is required.`)
  }
  const fromDirectory = options['--bundle-dir'] !== undefined
  const fromDescriptor = options['--descriptor-input'] !== undefined
  if (fromDirectory === fromDescriptor) {
    fail('Give exactly one of --bundle-dir (with --bundle-out) or --descriptor-input.')
  }
  if (fromDirectory && !options['--bundle-out']) fail('--bundle-dir needs --bundle-out.')
  if (fromDescriptor && options['--bundle-out']) fail('--bundle-out only applies to --bundle-dir.')
  return options
}

const writeExclusive = (path, bytes, mode) => {
  try {
    writeFileSync(path, bytes, { flag: 'wx', mode })
  } catch (error) {
    if (error?.code === 'EEXIST') fail(`Refusing to overwrite an existing file: ${path}`)
    throw error
  }
}

export function run(argv, { currentUid = process.getuid(), stdout = process.stdout } = {}) {
  if (argv.includes('--print-public-key')) {
    const rest = argv.filter((argument) => argument !== '--print-public-key')
    if (rest.length !== 2 || rest[0] !== '--key-file' || !rest[1] || argv.length !== 3) {
      fail('--print-public-key takes exactly one other argument: --key-file <path>.')
    }
    const { publicKeyBase64 } = loadSigningKey(rest[1], currentUid)
    const summary = {
      public_key_base64: publicKeyBase64,
      public_key_sha256: publicKeyFingerprint(publicKeyBase64),
    }
    stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
    return summary
  }
  const options = parseArguments(argv)
  // Gather and validate every input BEFORE the key is read, so a bad bundle never loads the key.
  const bundle = options['--bundle-dir']
    ? describeBundleDirectory(resolve(options['--bundle-dir']))
    : readDescriptorInput(resolve(options['--descriptor-input']))
  const { privateKey, publicKeyBase64 } = loadSigningKey(options['--key-file'], currentUid)
  const { body, manifestSha256 } = buildRegistrationBody({
    ...bundle,
    keyId: options['--key-id'],
    privateKey,
    publicKeyBase64,
    trustLevel: options['--trust-level'] ?? 'internal',
  })
  const outPath = resolve(options['--out'])
  if (bundle.archive !== null)
    writeExclusive(resolve(options['--bundle-out']), bundle.archive, 0o644)
  writeExclusive(outPath, `${JSON.stringify(body, null, 2)}\n`, 0o600)
  const summary = {
    out: outPath,
    ...(bundle.archive !== null ? { bundle_out: resolve(options['--bundle-out']) } : {}),
    slug: body.slug,
    version: body.version,
    publisher: body.publisher,
    trust_level: body.trustLevel,
    signing_key_id: body.signingKeyId,
    public_key_sha256: publicKeyFingerprint(publicKeyBase64),
    manifest_sha256: manifestSha256,
    content_tree_sha256: body.uiContentSha256,
    bundle_sha256: body.bundleSha256,
    bundle_size_bytes: body.bundleSizeBytes,
  }
  stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
  return summary
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    run(process.argv.slice(2))
  } catch (error) {
    // SignToolError messages are ours and carry no key bytes; anything else is reduced to its name.
    const message =
      error instanceof SignToolError
        ? error.message
        : `unexpected ${error?.name ?? 'error'}${typeof error?.code === 'string' ? ` (${error.code})` : ''}`
    process.stderr.write(`sign-plugin-version: ${message}\n`)
    process.exitCode = 1
  }
}

export const TOOL_PATH = fileURLToPath(import.meta.url)
