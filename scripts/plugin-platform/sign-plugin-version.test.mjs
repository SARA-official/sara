import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'

import { require as tsxRequire } from 'tsx/cjs/api'

import {
  assertKeyFileStat,
  collectBundleFiles,
  contentTreeOf,
  loadSigningKey,
  packBundleArchive,
  publicKeyFingerprint,
  rawPublicKeyBase64,
  run,
} from './sign-plugin-version.mjs'

// `tar` is a dependency of apps/plugin-runner, not of the repository root, so resolve it from
// there; a root-level import only resolved where node_modules happened to be shared.
const { Parser } = createRequire(new URL('../../apps/plugin-runner/package.json', import.meta.url))(
  'tar'
)

const registration = tsxRequire(
  '../../apps/core/src/plugins/catalog/registration.ts',
  import.meta.url
)
const trustedKeys = tsxRequire(
  '../../apps/core/src/plugins/catalog/trusted-publisher-keys.ts',
  import.meta.url
)
const { sha256BundleContentTreeV1 } = tsxRequire(
  '../../packages/plugin-contracts/src/index.ts',
  import.meta.url
)

const KEY_ID = 'sara-test-throwaway-key'
const PUBLISHER = 'sara-test-throwaway'
const scratch = mkdtempSync(join(tmpdir(), 'sign-plugin-version-test-'))
after(() => rmSync(scratch, { recursive: true, force: true }))

let sequence = 0
const fresh = (name) => join(scratch, `${++sequence}-${name}`)

const manifest = {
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
    {
      key: 'test.health',
      export: 'testHealth',
      invocation_types: ['test'],
      idempotency: 'required',
    },
  ],
  permissions: [],
  hooks: [],
  gateway_routes: [],
  ui: { surfaces: [], translations: {} },
  settings: { schema: { type: 'object', additionalProperties: false }, defaults: {} },
  secrets: [],
  storage: { migrations: [] },
}

/** A throwaway key pair generated in memory; only the test's own temp file ever holds it. */
function throwawayKey(mode = 0o600) {
  const pair = generateKeyPairSync('ed25519')
  const keyFile = fresh('key.pem')
  writeFileSync(keyFile, pair.privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode })
  chmodSync(keyFile, mode)
  return { ...pair, keyFile, publicKeyBase64: rawPublicKeyBase64(pair.publicKey) }
}

function bundleDir() {
  const dir = fresh('bundle')
  mkdirSync(join(dir, 'backend'), { recursive: true })
  writeFileSync(join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  writeFileSync(join(dir, 'backend/index.mjs'), 'export const testHealth = () => ({ ok: true })\n')
  return dir
}

const silent = { write: () => true }

function sign(key, dir = bundleDir(), extra = []) {
  const out = fresh('body.json')
  const bundleOut = fresh('bundle.tgz')
  const summary = run(
    [
      '--key-file',
      key.keyFile,
      '--key-id',
      KEY_ID,
      '--bundle-dir',
      dir,
      '--bundle-out',
      bundleOut,
      '--out',
      out,
      ...extra,
    ],
    { stdout: silent }
  )
  return { out, bundleOut, summary, body: JSON.parse(readFileSync(out, 'utf8')) }
}

function coreService(publicKeyBase64, deployment = 'dev-preview') {
  const rows = { versions: 0 }
  const transaction = {
    controlPlanePresent: async () => true,
    lockSlug: async () => {},
    findCatalogBySlug: async () => null,
    insertCatalog: async () => ({ id: '00000000-0000-4000-8000-000000000001' }),
    findVersionsByIdentity: async () => [],
    insertVersion: async () => {
      rows.versions += 1
      return { id: '00000000-0000-4000-8000-000000000002' }
    },
    insertAudit: async () => {},
  }
  const service = new registration.PluginVersionRegistrationService({
    store: { transaction: (work) => work(transaction) },
    trustedKeys: trustedKeys.createTrustedPublisherKeyRegistry([
      {
        keyId: KEY_ID,
        publicKeyBase64,
        publisher: PUBLISHER,
        trustLevel: 'internal',
        status: 'active',
        allowedDeployments: ['dev-preview'],
      },
    ]),
    readDatabaseContext: () => ({ isPlatformAdmin: true }),
    readDeployment: () => deployment,
  })
  return { service, rows }
}

const ACTOR = { actorId: '22222222-2222-4222-8222-222222222222', requestId: 'req-1' }

async function refusalCode(promise) {
  try {
    await promise
  } catch (error) {
    return error.code
  }
  return null
}

describe('sign-plugin-version — Core accepts what the tool signs', () => {
  it('a body produced by the tool is accepted by the Core registration service with the matching public key', async () => {
    const key = throwawayKey()
    const { body, summary } = sign(key)
    const { service, rows } = coreService(key.publicKeyBase64)

    const result = await service.register(body, ACTOR)

    assert.equal(result.status, 'registered')
    assert.equal(rows.versions, 1)
    assert.equal(summary.public_key_sha256, publicKeyFingerprint(key.publicKeyBase64))
    assert.deepEqual(Object.keys(body).sort(), [
      'apiVersion',
      'bundleRef',
      'bundleSha256',
      'bundleSizeBytes',
      'description',
      'manifestJson',
      'name',
      'publisher',
      'signature',
      'signingKeyId',
      'slug',
      'trustLevel',
      'uiContentSha256',
      'version',
    ])
    assert.equal(body.bundleRef, `sha256/${body.bundleSha256}`)
  })

  it('a tampered manifest is refused by Core (PLUGIN_SIGNATURE_INVALID), writing nothing', async () => {
    const key = throwawayKey()
    const { body } = sign(key)
    const { service, rows } = coreService(key.publicKeyBase64)
    // Same JSON value, different bytes: the signed manifest_sha256 covers the exact text.
    const tampered = { ...body, manifestJson: body.manifestJson.replace(/\n$/u, '\n\n') }
    assert.notEqual(tampered.manifestJson, body.manifestJson)

    assert.equal(await refusalCode(service.register(tampered, ACTOR)), 'PLUGIN_SIGNATURE_INVALID')
    assert.equal(rows.versions, 0)
  })

  it('a tampered bundle digest or content-tree digest is refused by Core', async () => {
    const key = throwawayKey()
    const { body } = sign(key)
    const { service } = coreService(key.publicKeyBase64)
    const otherSha = 'e'.repeat(64)
    assert.equal(
      await refusalCode(
        service.register(
          { ...body, bundleSha256: otherSha, bundleRef: `sha256/${otherSha}` },
          ACTOR
        )
      ),
      'PLUGIN_SIGNATURE_INVALID'
    )
    assert.equal(
      await refusalCode(service.register({ ...body, uiContentSha256: otherSha }, ACTOR)),
      'PLUGIN_SIGNATURE_INVALID'
    )
  })

  it('a body signed by another key is refused by a Core that trusts only the registered public key', async () => {
    const trusted = throwawayKey()
    const other = throwawayKey()
    const { body } = sign(other)
    const { service } = coreService(trusted.publicKeyBase64)
    assert.equal(await refusalCode(service.register(body, ACTOR)), 'PLUGIN_SIGNATURE_INVALID')
  })

  it('the same body is refused on a deployment the key is not allowed on', async () => {
    const key = throwawayKey()
    const { body } = sign(key)
    const { service, rows } = coreService(key.publicKeyBase64, 'production')
    assert.equal(
      await refusalCode(service.register(body, ACTOR)),
      'PLUGIN_SIGNING_KEY_DEPLOYMENT_REFUSED'
    )
    assert.equal(rows.versions, 0)
  })
})

describe('sign-plugin-version — digests and archive', () => {
  it('packs a deterministic archive whose entries are exactly the signed content tree', async () => {
    const dir = bundleDir()
    const files = collectBundleFiles(dir)
    const first = packBundleArchive(files)
    const second = packBundleArchive(collectBundleFiles(dir))
    assert.ok(first.equals(second), 'same files must produce the same archive bytes')

    const entries = []
    await new Promise((resolve, reject) => {
      const parser = new Parser({
        onReadEntry: (entry) => {
          const chunks = []
          entry.on('data', (chunk) => chunks.push(chunk))
          entry.on('end', () =>
            entries.push({ path: entry.path, type: entry.type, bytes: Buffer.concat(chunks) })
          )
        },
      })
      parser.on('end', resolve)
      parser.on('error', reject)
      parser.end(first)
    })
    assert.deepEqual(
      entries.map((entry) => [entry.path, entry.type]),
      files.map((file) => [file.path, 'File'])
    )
    for (const [index, entry] of entries.entries()) {
      assert.ok(entry.bytes.equals(files[index].bytes))
    }
  })

  it('reports the digests Core signs over: manifest bytes, content tree, archive', () => {
    const key = throwawayKey()
    const dir = bundleDir()
    const { body, bundleOut, summary } = sign(key, dir)
    const archive = readFileSync(bundleOut)
    const files = collectBundleFiles(dir)

    assert.equal(body.manifestJson, readFileSync(join(dir, 'manifest.json'), 'utf8'))
    assert.equal(body.bundleSizeBytes, archive.byteLength)
    assert.equal(summary.bundle_sha256, body.bundleSha256)
    assert.equal(body.uiContentSha256, sha256BundleContentTreeV1(contentTreeOf(files)))
    assert.deepEqual(
      contentTreeOf(files).entries.map((entry) => entry.path),
      ['backend/index.mjs', 'manifest.json']
    )
  })

  it('writes the body 0600 and never overwrites an existing output', () => {
    const key = throwawayKey()
    const { out } = sign(key)
    assert.equal(statSync(out).mode & 0o777, 0o600)
    assert.throws(
      () =>
        run(
          [
            '--key-file',
            key.keyFile,
            '--key-id',
            KEY_ID,
            '--bundle-dir',
            bundleDir(),
            '--bundle-out',
            fresh('bundle.tgz'),
            '--out',
            out,
          ],
          { stdout: silent }
        ),
      /Refusing to overwrite/u
    )
  })

  it('refuses a bundle without manifest.json, with a symbolic link, or with a native addon', () => {
    const key = throwawayKey()
    const noManifest = bundleDir()
    rmSync(join(noManifest, 'manifest.json'))
    assert.throws(() => sign(key, noManifest), /no manifest\.json/u)

    const withLink = bundleDir()
    symlinkSync('/etc/hostname', join(withLink, 'backend/link'))
    assert.throws(() => sign(key, withLink), /symbolic link/u)

    const withAddon = bundleDir()
    writeFileSync(join(withAddon, 'backend/addon.node'), 'x')
    assert.throws(() => sign(key, withAddon), /native addon/u)
  })

  it('refuses a hard-linked file, so bytes from outside the bundle are never packed and signed', () => {
    const key = throwawayKey()
    const withHardLink = bundleDir()
    // A hard link to the private key itself: the worst case this refusal exists for.
    linkSync(key.keyFile, join(withHardLink, 'backend/key.pem'))
    assert.throws(() => sign(key, withHardLink), /hard-linked file/u)
  })

  it('refuses a node_modules path, which the runner import would reject after signing', () => {
    const key = throwawayKey()
    const withNodeModules = bundleDir()
    mkdirSync(join(withNodeModules, 'backend/Node_Modules/dep'), { recursive: true })
    writeFileSync(join(withNodeModules, 'backend/Node_Modules/dep/index.js'), 'x')
    assert.throws(() => sign(key, withNodeModules), /node_modules path/u)
  })
})

describe('sign-plugin-version — key file handling', () => {
  it('accepts 0400 and 0600 key files owned by the current uid', () => {
    for (const mode of [0o400, 0o600]) {
      const key = throwawayKey(mode)
      assert.equal(loadSigningKey(key.keyFile).publicKeyBase64, key.publicKeyBase64)
    }
  })

  it('refuses a group- or world-readable key file', () => {
    for (const mode of [0o640, 0o644, 0o604, 0o700]) {
      const key = throwawayKey(mode)
      assert.throws(() => loadSigningKey(key.keyFile), /mode must be 0400 or 0600/u)
    }
  })

  it('refuses a key file owned by another uid', () => {
    const key = throwawayKey()
    assert.throws(
      () => loadSigningKey(key.keyFile, process.getuid() + 1),
      /owned by the current user/u
    )
    assert.throws(
      () => assertKeyFileStat({ ...statSync(key.keyFile), isFile: () => true, uid: 12345 }, 0),
      /owned by the current user/u
    )
  })

  it('refuses a FIFO at the key path without blocking on it', () => {
    const fifo = fresh('key.fifo')
    execFileSync('mkfifo', ['-m', '0600', fifo])
    assert.throws(() => loadSigningKey(fifo), /regular file/u)
  })

  it('refuses a symbolic link to a key file', () => {
    const key = throwawayKey()
    const link = fresh('key-link.pem')
    symlinkSync(key.keyFile, link)
    assert.throws(() => loadSigningKey(link), /symbolic link/u)
  })

  it('refuses a non-Ed25519 key and a non-key file without echoing any of its bytes', () => {
    const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    const ecFile = fresh('ec.pem')
    writeFileSync(ecFile, ec.privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 })
    assert.throws(() => loadSigningKey(ecFile), /not an Ed25519 key/u)

    const garbage = fresh('garbage.pem')
    const marker = 'MARKER-THAT-MUST-NOT-LEAK-0123456789'
    writeFileSync(garbage, ['-----BEGIN', ' PRIVATE KEY-----\n', marker, '\n-----END', ' PRIVATE KEY-----\n'].join(''), {
      mode: 0o600,
    })
    assert.throws(
      () => loadSigningKey(garbage),
      (error) => {
        assert.match(error.message, /not a PEM private key/u)
        assert.ok(!error.message.includes(marker))
        return true
      }
    )
  })

  it('prints only public values: no private key byte reaches stdout or the body', () => {
    const key = throwawayKey()
    const printed = []
    const out = fresh('body.json')
    run(
      [
        '--key-file',
        key.keyFile,
        '--key-id',
        KEY_ID,
        '--bundle-dir',
        bundleDir(),
        '--bundle-out',
        fresh('bundle.tgz'),
        '--out',
        out,
      ],
      { stdout: { write: (text) => printed.push(text) } }
    )
    const pem = readFileSync(key.keyFile, 'utf8')
    const privateDer = key.privateKey.export({ format: 'der', type: 'pkcs8' })
    const seed = privateDer.subarray(privateDer.length - 32)
    const everything = printed.join('') + readFileSync(out, 'utf8')
    for (const line of pem.split('\n').filter((line) => line && !line.startsWith('-----'))) {
      assert.ok(!everything.includes(line))
    }
    assert.ok(!everything.includes(seed.toString('base64')))
    assert.ok(!everything.includes(seed.toString('hex')))
  })

  it('reads the bundle before the key: a bad bundle never opens the key file', () => {
    const noManifest = bundleDir()
    rmSync(join(noManifest, 'manifest.json'))
    assert.throws(
      () =>
        run(
          [
            '--key-file',
            join(scratch, 'does-not-exist.pem'),
            '--key-id',
            KEY_ID,
            '--bundle-dir',
            noManifest,
            '--bundle-out',
            fresh('bundle.tgz'),
            '--out',
            fresh('body.json'),
          ],
          { stdout: silent }
        ),
      /no manifest\.json/u
    )
  })
})

describe('sign-plugin-version — arguments and explicit descriptor input', () => {
  it('signs from an explicit descriptor input, and Core accepts it', async () => {
    const key = throwawayKey()
    const dir = fresh('descriptor')
    mkdirSync(dir)
    const manifestText = `${JSON.stringify(manifest)}\n`
    writeFileSync(join(dir, 'manifest.json'), manifestText)
    const input = join(dir, 'input.json')
    writeFileSync(
      input,
      JSON.stringify({
        manifestFile: 'manifest.json',
        bundleSha256: 'c'.repeat(64),
        bundleSizeBytes: 2048,
        contentTreeSha256: 'd'.repeat(64),
      })
    )
    const out = fresh('body.json')
    run(
      ['--key-file', key.keyFile, '--key-id', KEY_ID, '--descriptor-input', input, '--out', out],
      {
        stdout: silent,
      }
    )
    const body = JSON.parse(readFileSync(out, 'utf8'))
    assert.equal(body.manifestJson, manifestText)
    assert.equal(body.bundleSha256, 'c'.repeat(64))
    const { service } = coreService(key.publicKeyBase64)
    assert.equal((await service.register(body, ACTOR)).status, 'registered')
  })

  it('--print-public-key prints only the public half and its fingerprint, and signs nothing', () => {
    const key = throwawayKey()
    const printed = []
    const summary = run(['--print-public-key', '--key-file', key.keyFile], {
      stdout: { write: (text) => printed.push(text) },
    })
    assert.deepEqual(summary, {
      public_key_base64: key.publicKeyBase64,
      public_key_sha256: publicKeyFingerprint(key.publicKeyBase64),
    })
    assert.deepEqual(JSON.parse(printed.join('')), summary)
    assert.throws(
      () =>
        run(['--print-public-key', '--key-file', key.keyFile, '--out', 'x'], { stdout: silent }),
      /exactly one other argument/u
    )
  })

  it('refuses unknown flags, missing values, and both or neither input mode', () => {
    assert.throws(() => run(['--key', 'x'], { stdout: silent }), /Unknown argument/u)
    assert.throws(() => run(['--key-file'], { stdout: silent }), /needs a value/u)
    assert.throws(
      () => run(['--key-file', 'k', '--key-id', 'i', '--out', 'o'], { stdout: silent }),
      /exactly one of/u
    )
    assert.throws(
      () =>
        run(['--key-file', 'k', '--key-id', 'i', '--out', 'o', '--bundle-dir', 'd'], {
          stdout: silent,
        }),
      /needs --bundle-out/u
    )
  })
})
