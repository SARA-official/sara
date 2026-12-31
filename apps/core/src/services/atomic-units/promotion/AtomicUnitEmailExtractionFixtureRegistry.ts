import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { z } from 'zod'

import { redactSensitiveForLog } from '../../logging/SensitiveLogRedaction'
import {
  ATOMIC_UNIT_EMAIL_EXTRACTION_FIXTURE_LOCK_SCHEMA,
  atomicUnitEmailExtractionFixturePackSchema,
  type AtomicUnitEmailExtractionFixture,
  type AtomicUnitEmailExtractionFixturePack,
} from './AtomicUnitEmailExtractionFixtureContracts'

export const DEFAULT_ATOMIC_UNIT_EMAIL_EXTRACTION_FIXTURE_PACK_PATH = join(
  __dirname,
  '../../../../eval/atomic-units/fixtures',
  'atomic-unit-email-extraction.v1.json'
)
export const DEFAULT_ATOMIC_UNIT_EMAIL_EXTRACTION_FIXTURE_LOCK_PATH = join(
  __dirname,
  '../../../../eval/atomic-units/fixtures',
  'atomic-unit-email-extraction.v1.lock.json'
)

const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/)
const fixtureLockSchema = z
  .object({
    schema: z.literal(ATOMIC_UNIT_EMAIL_EXTRACTION_FIXTURE_LOCK_SCHEMA),
    pack_key: z.string().trim().min(1).max(200),
    pack_version: z.string().trim().min(1).max(100),
    content_hash: sha256Schema,
    fixture_hashes: z.record(z.string().min(1), sha256Schema),
  })
  .strict()

export function canonicalAtomicUnitEmailExtractionJson(value: unknown): string {
  if (value === null) return 'null'
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error('Email extraction fixture JSON contains a non-finite number.')
    }
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalAtomicUnitEmailExtractionJson).join(',')}]`
  }
  if (!value || typeof value !== 'object') {
    throw new Error('Email extraction fixture contains a non-JSON value.')
  }
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(
      ([key, child]) => `${JSON.stringify(key)}:${canonicalAtomicUnitEmailExtractionJson(child)}`
    )
    .join(',')}}`
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child)
  }
  return value
}

function sha256(value: unknown): string {
  return createHash('sha256').update(canonicalAtomicUnitEmailExtractionJson(value)).digest('hex')
}

function fixtureIdentity(
  fixture: Pick<AtomicUnitEmailExtractionFixture, 'fixture_key' | 'fixture_version'>
): string {
  return `${fixture.fixture_key}@${fixture.fixture_version}`
}

export function hashAtomicUnitEmailExtractionFixture(
  fixture: AtomicUnitEmailExtractionFixture
): string {
  return sha256(fixture)
}

export function hashAtomicUnitEmailExtractionFixturePack(
  pack: AtomicUnitEmailExtractionFixturePack
): string {
  return sha256(pack)
}

export function assertRedactedAtomicUnitEmailExtractionFixturePack(
  pack: AtomicUnitEmailExtractionFixturePack
): void {
  // Reset the shared redactor's bounded depth for every independently replayable record.
  // The prompt shape is intentionally nested more deeply than the logger's whole-pack limit.
  const independentlyRedactedValues: readonly unknown[] = [
    {
      schema: pack.schema,
      pack_key: pack.pack_key,
      pack_version: pack.pack_version,
      execution_policy: pack.execution_policy,
    },
    ...pack.cell_policies,
    ...pack.fixtures,
  ]
  for (const value of independentlyRedactedValues) {
    if (
      canonicalAtomicUnitEmailExtractionJson(value) !==
      canonicalAtomicUnitEmailExtractionJson(redactSensitiveForLog(value))
    ) {
      throw new Error('Email extraction fixtures contain credential or token material.')
    }
  }

  const serialized = JSON.stringify(pack)
  const emailAddresses = serialized.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi) ?? []
  if (
    emailAddresses.some((address) => {
      const domain = address.slice(address.lastIndexOf('@') + 1).toLowerCase()
      return domain !== 'example.test' && !domain.endsWith('.example.test')
    })
  ) {
    throw new Error('Email extraction fixtures contain forbidden email material.')
  }
  const forbidden: ReadonlyArray<readonly [RegExp, string]> = [
    [/\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/i, 'UUID'],
    [/(?:^|["'\s])(?:\/(?:[^/"'\s]+\/)*[^/"'\s]+|[A-Z]:\\[^"'\s]+)/i, 'absolute path'],
    [
      /\b(?:from|to|cc|bcc|date|subject|message-id|in-reply-to|references|received|return-path|dkim-signature|authorization|cookie|set-cookie):\s/i,
      'raw header',
    ],
    [
      /\b(?:openai|anthropic|deepseek|google|microsoft|pipedrive|moco|dolibarr)\b/i,
      'provider-specific term',
    ],
    [
      /\b(?:sk-[a-z0-9_-]{8,}|ghp_[a-z0-9]{8,}|AKIA[A-Z0-9]{8,}|password|client_secret|private_key)\b/i,
      'credential',
    ],
  ]
  for (const [pattern, label] of forbidden) {
    if (pattern.test(serialized)) {
      throw new Error(`Email extraction fixtures contain forbidden ${label} material.`)
    }
  }
}

async function assertLock(
  pack: AtomicUnitEmailExtractionFixturePack,
  contentHash: string,
  lockPath: string
): Promise<void> {
  const lock = fixtureLockSchema.parse(JSON.parse(await readFile(lockPath, 'utf8')))
  if (
    lock.pack_key !== pack.pack_key ||
    lock.pack_version !== pack.pack_version ||
    lock.content_hash !== contentHash
  ) {
    throw new Error('Email extraction fixture lock does not match the versioned pack.')
  }

  const fixtureIdentities = new Set(pack.fixtures.map(fixtureIdentity))
  if (
    Object.keys(lock.fixture_hashes).length !== fixtureIdentities.size ||
    Object.keys(lock.fixture_hashes).some((identity) => !fixtureIdentities.has(identity))
  ) {
    throw new Error('Email extraction fixture lock contains an unexpected fixture set.')
  }
  for (const fixture of pack.fixtures) {
    const identity = fixtureIdentity(fixture)
    if (lock.fixture_hashes[identity] !== hashAtomicUnitEmailExtractionFixture(fixture)) {
      throw new Error(`Email extraction fixture lock mismatch for ${identity}.`)
    }
  }
}

export async function loadAtomicUnitEmailExtractionFixturePack(input?: {
  packPath?: string
  lockPath?: string | null
}): Promise<{ pack: AtomicUnitEmailExtractionFixturePack; content_hash: string }> {
  const packPath = input?.packPath ?? DEFAULT_ATOMIC_UNIT_EMAIL_EXTRACTION_FIXTURE_PACK_PATH
  const lockPath =
    input?.lockPath === undefined
      ? packPath === DEFAULT_ATOMIC_UNIT_EMAIL_EXTRACTION_FIXTURE_PACK_PATH
        ? DEFAULT_ATOMIC_UNIT_EMAIL_EXTRACTION_FIXTURE_LOCK_PATH
        : null
      : input.lockPath
  const pack = atomicUnitEmailExtractionFixturePackSchema.parse(
    JSON.parse(await readFile(packPath, 'utf8'))
  )
  assertRedactedAtomicUnitEmailExtractionFixturePack(pack)
  const contentHash = hashAtomicUnitEmailExtractionFixturePack(pack)
  if (lockPath) await assertLock(pack, contentHash, lockPath)
  return deepFreeze({ pack: deepFreeze(pack), content_hash: contentHash })
}
