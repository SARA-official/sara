import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  PLUGIN_KEY_DEPLOYMENTS,
  REVIEWED_TRUSTED_PUBLISHER_KEYS,
  TrustedPublisherKeySchema,
  createTrustedPublisherKeyRegistry,
  publishersVisibleOnDeployment,
  resolvePluginKeyDeployment,
} from './trusted-publisher-keys'

/** Decided 2026-09-25 (Option A): the one reviewed key, byte for byte. */
const DEV_PREVIEW_KEY_ID = 'sara-dev-preview-only-2026-09-25'
const DEV_PREVIEW_PUBLIC_KEY_BASE64 = 'zUAfqKwXfA9Ex83D/lf59MoCJjHVQv4Ww25XlIlfArI='
const DEV_PREVIEW_PUBLIC_KEY_SHA256 =
  'b182af2541a8d53c83b36459b9ad78d2f43e31492633228c8d1bfd6d5b88d30e'

/** Lane decision D1=B 2026-09-29 (PLG live on Demo): the Demo-only SARA key, byte for byte. */
const DEMO_KEY_ID = 'sara-internal-demo-2026-09-29'
const DEMO_PUBLIC_KEY_BASE64 = 'qSHoFfNw3rhpFydy/3q0TcyNT5alFGlC3Xcz6X5CiMo='
const DEMO_PUBLIC_KEY_SHA256 = '3d773f0119bc6d63a625a6a32c56492612d121cee1cfed5ca8f059ae00435932'

const fingerprintOf = (publicKeyBase64: string): string =>
  createHash('sha256').update(Buffer.from(publicKeyBase64, 'base64')).digest('hex')

const validKey = {
  keyId: 'k-1',
  publicKeyBase64: DEV_PREVIEW_PUBLIC_KEY_BASE64,
  publisher: 'p',
  trustLevel: 'internal',
  status: 'active',
  allowedDeployments: ['dev-preview'],
}

describe('REVIEWED_TRUSTED_PUBLISHER_KEYS', () => {
  it('(e) the committed registry contains exactly the dev-preview-only key and the Demo-only SARA key', () => {
    expect(REVIEWED_TRUSTED_PUBLISHER_KEYS).toEqual([
      {
        keyId: DEV_PREVIEW_KEY_ID,
        publicKeyBase64: DEV_PREVIEW_PUBLIC_KEY_BASE64,
        publisher: 'sara-dev-preview-only',
        trustLevel: 'internal',
        status: 'active',
        allowedDeployments: ['dev-preview'],
      },
      {
        keyId: DEMO_KEY_ID,
        publicKeyBase64: DEMO_PUBLIC_KEY_BASE64,
        publisher: 'SARA',
        trustLevel: 'internal',
        status: 'active',
        allowedDeployments: ['demo'],
      },
    ])
    const registry = createTrustedPublisherKeyRegistry(REVIEWED_TRUSTED_PUBLISHER_KEYS)
    expect(registry.size).toBe(2)
    expect(registry.find(DEV_PREVIEW_KEY_ID)?.allowedDeployments).toEqual(['dev-preview'])
    expect(registry.find(DEMO_KEY_ID)?.allowedDeployments).toEqual(['demo'])
  })

  it('(e) each committed public key decodes to exactly 32 raw bytes with its reviewed fingerprint', () => {
    const expected: Record<string, string> = {
      [DEV_PREVIEW_KEY_ID]: DEV_PREVIEW_PUBLIC_KEY_SHA256,
      [DEMO_KEY_ID]: DEMO_PUBLIC_KEY_SHA256,
    }
    for (const key of REVIEWED_TRUSTED_PUBLISHER_KEYS) {
      const raw = Buffer.from(key.publicKeyBase64, 'base64')
      expect(raw.byteLength).toBe(32)
      expect(raw.toString('base64')).toBe(key.publicKeyBase64)
      expect(fingerprintOf(key.publicKeyBase64)).toBe(expected[key.keyId])
    }
    // The two keys are distinct key material, not one key listed twice.
    expect(DEMO_PUBLIC_KEY_SHA256).not.toBe(DEV_PREVIEW_PUBLIC_KEY_SHA256)
  })

  it('no committed key is allowed on production; each key is bound to exactly one deployment', () => {
    // Widening any committed key must be a deliberate, reviewed change to this test as well as to
    // the registry.
    expect(REVIEWED_TRUSTED_PUBLISHER_KEYS.length).toBeGreaterThan(0)
    for (const key of REVIEWED_TRUSTED_PUBLISHER_KEYS) {
      expect(key.allowedDeployments).not.toContain('production')
      expect(key.allowedDeployments).toHaveLength(1)
    }
    expect(
      REVIEWED_TRUSTED_PUBLISHER_KEYS.filter((key) => key.allowedDeployments.includes('demo')).map(
        (key) => key.keyId
      )
    ).toEqual([DEMO_KEY_ID])
    expect(
      REVIEWED_TRUSTED_PUBLISHER_KEYS.filter((key) =>
        key.allowedDeployments.includes('dev-preview')
      ).map((key) => key.keyId)
    ).toEqual([DEV_PREVIEW_KEY_ID])
  })

  it('is frozen, so no code path can add a key at runtime', () => {
    expect(Object.isFrozen(REVIEWED_TRUSTED_PUBLISHER_KEYS)).toBe(true)
    for (const key of REVIEWED_TRUSTED_PUBLISHER_KEYS) {
      expect(Object.isFrozen(key)).toBe(true)
      expect(Object.isFrozen(key.allowedDeployments)).toBe(true)
    }
  })
})

describe('TrustedPublisherKeySchema — allowedDeployments is required and closed', () => {
  it('accepts a key bound to known deployments', () => {
    expect(TrustedPublisherKeySchema.safeParse(validKey).success).toBe(true)
  })

  it('refuses a key without, with an empty, a repeated or an unknown deployment list', () => {
    const withoutDeployments: Record<string, unknown> = { ...validKey }
    delete withoutDeployments.allowedDeployments
    for (const candidate of [
      withoutDeployments,
      { ...validKey, allowedDeployments: [] },
      { ...validKey, allowedDeployments: ['dev-preview', 'dev-preview'] },
      { ...validKey, allowedDeployments: ['dev'] },
      { ...validKey, allowedDeployments: ['*'] },
      { ...validKey, allowedDeployments: 'dev-preview' },
    ]) {
      expect(TrustedPublisherKeySchema.safeParse(candidate).success).toBe(false)
      expect(() => createTrustedPublisherKeyRegistry([candidate])).toThrow()
    }
  })
})

describe('resolvePluginKeyDeployment — root-managed process identity', () => {
  it.each([
    [
      { SARA_RUNTIME_ENVIRONMENT: 'dev', SARA_PROCESS_NAME: 'sara-core-dev-preview' },
      'dev-preview',
    ],
    [
      { SARA_RUNTIME_ENVIRONMENT: ' dev ', SARA_PROCESS_NAME: ' sara-core-dev-preview ' },
      'dev-preview',
    ],
    [{ SARA_RUNTIME_ENVIRONMENT: 'production', SARA_PROCESS_NAME: 'sara-core-dev' }, 'production'],
    [{ SARA_RUNTIME_ENVIRONMENT: 'production' }, 'production'],
    [{ SARA_RUNTIME_ENVIRONMENT: 'dev', SARA_PROCESS_NAME: 'sara-core-demo' }, 'demo'],
    [{ SARA_RUNTIME_ENVIRONMENT: 'demo', SARA_PROCESS_NAME: 'sara-core-demo-candidate' }, 'demo'],
  ] as const)('names %j as %s', (source, expected) => {
    expect(resolvePluginKeyDeployment(source)).toBe(expected)
  })

  it.each([
    [{}],
    [{ SARA_RUNTIME_ENVIRONMENT: '' }],
    [{ SARA_RUNTIME_ENVIRONMENT: '   ', SARA_PROCESS_NAME: 'sara-core-dev-preview' }],
    [{ SARA_PROCESS_NAME: 'sara-core-dev-preview' }],
    [{ SARA_RUNTIME_ENVIRONMENT: 'dev' }],
    [{ SARA_RUNTIME_ENVIRONMENT: 'dev', SARA_PROCESS_NAME: 'sara-core-dev' }],
    [{ SARA_RUNTIME_ENVIRONMENT: 'dev', SARA_PROCESS_NAME: 'sara-core-worker-dev' }],
    [{ SARA_RUNTIME_ENVIRONMENT: 'demo', SARA_PROCESS_NAME: 'sara-core-dev-preview' }],
    [{ SARA_RUNTIME_ENVIRONMENT: 'staging', SARA_PROCESS_NAME: 'sara-core-dev-preview' }],
    [{ SARA_RUNTIME_ENVIRONMENT: 'DEV', SARA_PROCESS_NAME: 'sara-core-dev-preview' }],
    [{ SARA_RUNTIME_ENVIRONMENT: 'dev-preview', SARA_PROCESS_NAME: 'sara-core-dev-preview' }],
    [
      {
        SARA_RUNTIME_ENVIRONMENT: 'dev',
        SARA_PROCESS_NAME: 'sara-core-dev-preview',
        SARA_PRODUCTION_WORKER_CUTOVER_ENABLED: 'maybe',
      },
    ],
  ])('cannot name %j, so it is unidentified', (source) => {
    expect(resolvePluginKeyDeployment(source)).toBeNull()
  })

  it('only ever answers with a deployment from the closed vocabulary or null', () => {
    const answer = resolvePluginKeyDeployment()
    expect(answer === null || PLUGIN_KEY_DEPLOYMENTS.includes(answer)).toBe(true)
  })
})

describe('the Core entrypoint captures the process identity before any env file is read', () => {
  // `resolvePluginKeyDeployment` trusts the identity `config/runtimeEnvironment.ts` snapshots at its
  // first evaluation. If `dotenv/config` ran first, a `.env` in the working directory could supply
  // SARA_RUNTIME_ENVIRONMENT=dev + SARA_PROCESS_NAME=sara-core-dev-preview to any Core process
  // started without them, and that process would honour the dev-preview-only key. Measured: with
  // `dotenv/config` first, the resolver answered `dev-preview` from a `.env` alone; with the capture
  // first, `null`. The tsup bundle keeps this order (runtimeEnvironment is an `__esm` init called
  // from the entry before `require("dotenv/config")`).
  it('imports config/runtimeEnvironment before dotenv/config in src/index.ts', () => {
    const source = readFileSync(resolve(__dirname, '../../index.ts'), 'utf8')
    const imports = [...source.matchAll(/^import\s+(?:[^'"\n]+from\s+)?['"]([^'"]+)['"]/gm)].map(
      (match) => match[1]
    )
    expect(imports[0]).toBe('./config/runtimeEnvironment')
    expect(imports.indexOf('dotenv/config')).toBeGreaterThan(0)
  })
})

describe('publishersVisibleOnDeployment — catalog listing visibility', () => {
  const key = (overrides: Record<string, unknown>) => ({ ...validKey, ...overrides })

  it('with the committed keys: dev-preview sees only sara-dev-preview-only, demo sees only SARA; production and unidentified see none', () => {
    expect(publishersVisibleOnDeployment(REVIEWED_TRUSTED_PUBLISHER_KEYS, 'dev-preview')).toEqual([
      'sara-dev-preview-only',
    ])
    expect(publishersVisibleOnDeployment(REVIEWED_TRUSTED_PUBLISHER_KEYS, 'production')).toEqual([])
    expect(publishersVisibleOnDeployment(REVIEWED_TRUSTED_PUBLISHER_KEYS, 'demo')).toEqual(['SARA'])
    expect(publishersVisibleOnDeployment(REVIEWED_TRUSTED_PUBLISHER_KEYS, null)).toEqual([])
  })

  it('a revoked key makes its publisher visible nowhere', () => {
    const revoked = [key({ status: 'revoked', allowedDeployments: ['dev-preview', 'production'] })]
    for (const deployment of PLUGIN_KEY_DEPLOYMENTS) {
      expect(publishersVisibleOnDeployment(revoked, deployment)).toEqual([])
    }
  })

  it('a publisher with an allowed and a disallowed key is visible exactly where some active key is allowed', () => {
    const keys = [
      key({ keyId: 'dev', publisher: 'p', allowedDeployments: ['dev-preview'] }),
      key({
        keyId: 'prod-revoked',
        publisher: 'p',
        status: 'revoked',
        allowedDeployments: ['production'],
      }),
      key({ keyId: 'demo', publisher: 'p', allowedDeployments: ['demo'] }),
      key({ keyId: 'other', publisher: 'q', allowedDeployments: ['production'] }),
    ]
    expect(publishersVisibleOnDeployment(keys, 'dev-preview')).toEqual(['p'])
    expect(publishersVisibleOnDeployment(keys, 'demo')).toEqual(['p'])
    expect(publishersVisibleOnDeployment(keys, 'production')).toEqual(['q'])
    expect(publishersVisibleOnDeployment(keys, null)).toEqual([])
  })

  it('de-duplicates, sorts and freezes the publisher set', () => {
    const keys = [
      key({ keyId: 'a', publisher: 'zeta' }),
      key({ keyId: 'b', publisher: 'alpha' }),
      key({ keyId: 'c', publisher: 'zeta' }),
    ]
    const visible = publishersVisibleOnDeployment(keys, 'dev-preview')
    expect(visible).toEqual(['alpha', 'zeta'])
    expect(Object.isFrozen(visible)).toBe(true)
  })

  it('throws on a malformed record instead of widening visibility', () => {
    expect(() =>
      publishersVisibleOnDeployment([key({ allowedDeployments: ['*'] })], 'dev-preview')
    ).toThrow()
    expect(() => publishersVisibleOnDeployment([key({ allowedDeployments: [] })], null)).toThrow()
  })
})
