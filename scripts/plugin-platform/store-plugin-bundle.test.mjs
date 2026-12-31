import assert from 'node:assert/strict'
import { generateKeyPairSync, createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { gzipSync } from 'node:zlib'

import { run as sign } from './sign-plugin-version.mjs'
import {
  StoreToolError,
  expectedDigestFromRegistration,
  parseArguments,
  run as storeCli,
  storeBundle,
} from './store-plugin-bundle.mjs'

const PUBLISHER = 'sara-test-throwaway'
const scratch = mkdtempSync(join(tmpdir(), 'store-plugin-bundle-test-'))
after(() => rmSync(scratch, { recursive: true, force: true }))

let sequence = 0
const fresh = (name) => join(scratch, `${++sequence}-${name}`)
const silent = { write: () => true }

// ------------------------------------------------------------------------------------------------
// A real signed bundle, produced the same way an operator would, to test the happy paths and the
// layout against.
// ------------------------------------------------------------------------------------------------

function manifestWithMigration(sql) {
  return {
    schema_version: '1',
    plugin: {
      slug: 'hello-plugin',
      name: 'Hello Plugin',
      version: '0.1.0',
      api_version: '1',
      publisher: PUBLISHER,
      description: 'Says hello.',
    },
    backend: { entrypoint: 'backend/index.mjs', node_range: '>=22 <23' },
    runtime: { timeout_ms: 1000, max_concurrency: 1, max_attempts: 1, result_limit_bytes: 262144 },
    handlers: [
      { key: 'test.health', export: 'testHealth', invocation_types: ['test'], idempotency: 'required' },
    ],
    permissions: [],
    hooks: [],
    gateway_routes: [],
    ui: { surfaces: [], translations: {} },
    settings: { schema: { type: 'object', additionalProperties: false }, defaults: {} },
    secrets: [],
    storage: {
      migrations: [
        {
          key: 'm1',
          path: 'migrations/0001.sql',
          sha256: createHash('sha256').update(sql).digest('hex'),
          destructive: false,
        },
      ],
    },
  }
}

function realBundleDir() {
  const dir = fresh('bundle')
  const sql = 'select 1;\n'
  mkdirSync(join(dir, 'backend'), { recursive: true })
  mkdirSync(join(dir, 'migrations'), { recursive: true })
  writeFileSync(join(dir, 'manifest.json'), `${JSON.stringify(manifestWithMigration(sql), null, 2)}\n`)
  writeFileSync(join(dir, 'backend/index.mjs'), 'export const testHealth = () => ({ ok: true })\n')
  writeFileSync(join(dir, 'migrations/0001.sql'), sql)
  return { dir, sql }
}

function signRealBundle() {
  const pair = generateKeyPairSync('ed25519')
  const keyFile = fresh('key.pem')
  writeFileSync(keyFile, pair.privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 })
  chmodSync(keyFile, 0o600)
  const { dir, sql } = realBundleDir()
  const out = fresh('body.json')
  const bundleOut = fresh('bundle.tgz')
  sign(
    ['--key-file', keyFile, '--key-id', 'k1', '--bundle-dir', dir, '--bundle-out', bundleOut, '--out', out],
    { stdout: silent }
  )
  return { bundleOut, registrationOut: out, body: JSON.parse(readFileSync(out, 'utf8')), sql }
}

// ------------------------------------------------------------------------------------------------
// Hand-crafted malicious archives: raw ustar entries the signing tool would never itself produce,
// to exercise the store's own defenses independently of the signer.
// ------------------------------------------------------------------------------------------------

const octal = (value, width) => value.toString(8).padStart(width - 1, '0') + '\0'

function ustarHeader(path, size, typeflag, linkname = '') {
  const header = Buffer.alloc(512, 0)
  Buffer.from(path, 'utf8').copy(header, 0)
  header.write(octal(0o644, 8), 100, 'ascii')
  header.write(octal(0, 8), 108, 'ascii')
  header.write(octal(0, 8), 116, 'ascii')
  header.write(octal(size, 12), 124, 'ascii')
  header.write(octal(0, 12), 136, 'ascii')
  header.fill(0x20, 148, 156)
  header.write(typeflag, 156, 'ascii')
  if (linkname) Buffer.from(linkname, 'utf8').copy(header, 157)
  header.write('ustar\0', 257, 'ascii')
  header.write('00', 263, 'ascii')
  let checksum = 0
  for (const byte of header) checksum += byte
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii')
  return header
}

function packRawEntries(entries) {
  const blocks = []
  for (const entry of entries) {
    const bytes = entry.content ? Buffer.from(entry.content) : Buffer.alloc(0)
    blocks.push(ustarHeader(entry.path, bytes.length, entry.type ?? '0', entry.linkname ?? ''))
    blocks.push(bytes)
    const padding = (512 - (bytes.length % 512)) % 512
    if (padding > 0) blocks.push(Buffer.alloc(padding, 0))
  }
  blocks.push(Buffer.alloc(1024, 0))
  return gzipSync(Buffer.concat(blocks), { level: 9 })
}

function writeRawArchive(name, entries) {
  const path = fresh(name)
  writeFileSync(path, packRawEntries(entries))
  return path
}

describe('digest verification', () => {
  it('refuses a bundle whose archive does not hash to the expected bundleSha256', async () => {
    const { bundleOut } = signRealBundle()
    const storeDir = fresh('store')
    await assert.rejects(
      () => storeBundle({ archiveBytes: readFileSync(bundleOut), expectedSha256: '0'.repeat(64), storeDir }),
      (error) => {
        assert.ok(error instanceof StoreToolError)
        assert.match(error.message, /does not match the expected bundleSha256/)
        return true
      }
    )
    assert.equal(existsSync(join(storeDir, 'sha256')), false)
  })

  it('reads the expected digest from a sign-plugin-version.mjs registration body', () => {
    const { registrationOut, body } = signRealBundle()
    const digest = expectedDigestFromRegistration(readFileSync(registrationOut, 'utf8'))
    assert.equal(digest, body.bundleSha256)
  })

  it('refuses a registration body whose bundleRef disagrees with its bundleSha256', () => {
    assert.throws(
      () =>
        expectedDigestFromRegistration(
          JSON.stringify({ bundleSha256: '1'.repeat(64), bundleRef: 'sha256/2'.padEnd(71, '2') })
        ),
      /bundleRef does not match/
    )
  })
})

describe('unsafe archive entries', () => {
  it('refuses a path-traversal entry and leaves nothing outside the store root', async () => {
    const archivePath = writeRawArchive('traversal.tgz', [{ path: '../evil.txt', content: 'pwn' }])
    const archiveBytes = readFileSync(archivePath)
    const expectedSha256 = createHash('sha256').update(archiveBytes).digest('hex')
    const storeDir = fresh('store')
    const outsideMarker = join(scratch, 'evil.txt')
    rmSync(outsideMarker, { force: true })
    await assert.rejects(
      () => storeBundle({ archiveBytes, expectedSha256, storeDir }),
      /safe bundle-relative path/
    )
    assert.equal(existsSync(outsideMarker), false, 'traversal entry must not escape the store')
    assert.equal(
      existsSync(join(storeDir, 'sha256', expectedSha256)),
      false,
      'a refused archive must not publish a release directory'
    )
    // no leftover staging directory either
    const leftovers = existsSync(storeDir)
      ? readdirSync(storeDir).filter((name) => name.startsWith('.bundle-store-stage-'))
      : []
    assert.deepEqual(leftovers, [])
  })

  it('refuses an absolute-path entry', async () => {
    const archivePath = writeRawArchive('absolute.tgz', [{ path: '/etc/evil.txt', content: 'pwn' }])
    const archiveBytes = readFileSync(archivePath)
    const expectedSha256 = createHash('sha256').update(archiveBytes).digest('hex')
    await assert.rejects(
      () => storeBundle({ archiveBytes, expectedSha256, storeDir: fresh('store') }),
      /not bundle-relative|safe bundle-relative path/
    )
  })

  it('refuses a symbolic link entry', async () => {
    const archivePath = writeRawArchive('symlink.tgz', [
      { path: 'link.txt', type: '2', linkname: '/etc/passwd' },
    ])
    const archiveBytes = readFileSync(archivePath)
    const expectedSha256 = createHash('sha256').update(archiveBytes).digest('hex')
    await assert.rejects(
      () => storeBundle({ archiveBytes, expectedSha256, storeDir: fresh('store') }),
      /SymbolicLink entry/
    )
  })

  it('refuses a hard link entry', async () => {
    const archivePath = writeRawArchive('hardlink.tgz', [
      { path: 'hard.txt', type: '1', linkname: 'manifest.json' },
    ])
    const archiveBytes = readFileSync(archivePath)
    const expectedSha256 = createHash('sha256').update(archiveBytes).digest('hex')
    await assert.rejects(
      () => storeBundle({ archiveBytes, expectedSha256, storeDir: fresh('store') }),
      /Link entry/
    )
  })

  it('refuses a node_modules path even when otherwise safe', async () => {
    const archivePath = writeRawArchive('node-modules.tgz', [
      { path: 'backend/node_modules/x/index.js', content: 'x' },
    ])
    const archiveBytes = readFileSync(archivePath)
    const expectedSha256 = createHash('sha256').update(archiveBytes).digest('hex')
    await assert.rejects(
      () => storeBundle({ archiveBytes, expectedSha256, storeDir: fresh('store') }),
      /node_modules/
    )
  })

  it('a valid archive with only safe entries still publishes normally', async () => {
    const archivePath = writeRawArchive('safe.tgz', [
      { path: 'dir', type: '5' },
      { path: 'dir/file.txt', content: 'hello' },
    ])
    const archiveBytes = readFileSync(archivePath)
    const expectedSha256 = createHash('sha256').update(archiveBytes).digest('hex')
    const storeDir = fresh('store')
    const result = await storeBundle({ archiveBytes, expectedSha256, storeDir })
    assert.equal(result.status, 'published')
    assert.equal(readFileSync(join(result.releaseRoot, 'dir/file.txt'), 'utf8'), 'hello')
  })
})

describe('idempotency and layout', () => {
  it('is idempotent: a second store of the same archive succeeds without rewriting anything odd', async () => {
    const { bundleOut, body } = signRealBundle()
    const storeDir = fresh('store')
    const archiveBytes = readFileSync(bundleOut)
    const first = await storeBundle({ archiveBytes, expectedSha256: body.bundleSha256, storeDir })
    assert.equal(first.status, 'published')
    const second = await storeBundle({ archiveBytes, expectedSha256: body.bundleSha256, storeDir })
    assert.equal(second.status, 'already_present')
    assert.equal(second.releaseRoot, first.releaseRoot)
    // still readable and correct after the second run
    assert.equal(
      readFileSync(join(first.releaseRoot, 'migrations/0001.sql'), 'utf8'),
      'select 1;\n'
    )
  })

  it('refuses to overwrite an existing release directory that holds different content', async () => {
    const { bundleOut, body } = signRealBundle()
    const storeDir = fresh('store')
    // Plant a conflicting release directory under the exact digest this archive will resolve to.
    const releaseRoot = join(storeDir, 'sha256', body.bundleSha256)
    mkdirSync(releaseRoot, { recursive: true })
    writeFileSync(join(releaseRoot, 'manifest.json'), '{"tampered":true}')
    await assert.rejects(
      () =>
        storeBundle({
          archiveBytes: readFileSync(bundleOut),
          expectedSha256: body.bundleSha256,
          storeDir,
        }),
      /already exists with different content/
    )
    // the planted content must survive untouched
    assert.equal(readFileSync(join(releaseRoot, 'manifest.json'), 'utf8'), '{"tampered":true}')
  })

  it('matches the layout resolveBundleStoreRoot / createDirectoryBundleReader expect: files sit directly under <dir>/sha256/<bundleSha256>/ at their bundle-relative paths, with no extra nesting', async () => {
    const { bundleOut, body } = signRealBundle()
    const storeDir = fresh('store')
    const { releaseRoot } = await storeBundle({
      archiveBytes: readFileSync(bundleOut),
      expectedSha256: body.bundleSha256,
      storeDir,
    })
    // resolveBundleStoreRoot(root)(bundle) === `${root}/sha256/${bundleSha256}` — reproduced here
    // verbatim from apps/core/src/plugins/installation/release-lifecycle.ts on
    // origin/feat/plugin-plat105-lifecycle-20260928, since that module does not exist on this branch.
    const resolveBundleStoreRoot = (root) => (bundle) =>
      /^[0-9a-f]{64}$/u.test(bundle.bundleSha256) && bundle.bundleRef === `sha256/${bundle.bundleSha256}`
        ? `${root.replace(/\/+$/u, '')}/sha256/${bundle.bundleSha256}`
        : null
    const expectedRoot = resolveBundleStoreRoot(storeDir)({
      bundleRef: body.bundleRef,
      bundleSha256: body.bundleSha256,
    })
    assert.equal(releaseRoot, expectedRoot)
    // manifest.json and the declared migration are directly under the release root — the reader
    // joins the bundle-relative path onto the resolved root with no further prefix.
    assert.equal(existsSync(join(releaseRoot, 'manifest.json')), true)
    assert.equal(existsSync(join(releaseRoot, 'migrations/0001.sql')), true)
    assert.equal(existsSync(join(releaseRoot, 'content')), false, 'no extra content/ nesting level')
  })
})

describe('CLI', () => {
  it('requires exactly one of --registration or --bundle-sha256', () => {
    assert.throws(
      () => parseArguments(['--bundle', 'b.tgz', '--store-dir', 'd']),
      /exactly one of --registration/
    )
    assert.throws(
      () =>
        parseArguments([
          '--bundle',
          'b.tgz',
          '--store-dir',
          'd',
          '--registration',
          'r.json',
          '--bundle-sha256',
          '1'.repeat(64),
        ]),
      /exactly one of --registration/
    )
  })

  it('runs end to end from files on disk and prints the release root', async () => {
    const { bundleOut, registrationOut, body } = signRealBundle()
    const storeDir = fresh('store')
    const summary = await storeCli(
      ['--bundle', bundleOut, '--registration', registrationOut, '--store-dir', storeDir],
      { stdout: silent }
    )
    assert.equal(summary.status, 'published')
    assert.equal(summary.bundle_sha256, body.bundleSha256)
    assert.equal(existsSync(join(summary.release_root, 'manifest.json')), true)
  })
})
