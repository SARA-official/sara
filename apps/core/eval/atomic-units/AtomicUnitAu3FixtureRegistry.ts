import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { redactSensitiveForLog } from '../../src/services/logging/SensitiveLogRedaction'
import {
  ATOMIC_UNIT_AU3_FIXTURE_LOCK_SCHEMA,
  atomicUnitAu3FixturePackSchema,
  type AtomicUnitAu3Fixture,
  type AtomicUnitAu3FixturePack,
} from './AtomicUnitAu3Contracts'

export const DEFAULT_ATOMIC_UNIT_AU3_FIXTURE_PACK_PATH = join(
  __dirname,
  'fixtures',
  'atomic-unit-au3.v1.json'
)
export const DEFAULT_ATOMIC_UNIT_AU3_FIXTURE_LOCK_PATH = join(
  __dirname,
  'fixtures',
  'atomic-unit-au3.v1.lock.json'
)

interface AtomicUnitAu3FixtureLock {
  schema: typeof ATOMIC_UNIT_AU3_FIXTURE_LOCK_SCHEMA
  pack_key: string
  pack_version: string
  content_hash: string
  fixture_hashes: Record<string, string>
}

export function canonicalAtomicUnitEvaluationJson(value: unknown): string {
  if (value === null) return 'null'
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('Evaluation JSON contains a non-finite number.')
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalAtomicUnitEvaluationJson(item)).join(',')}]`
  }
  if (typeof value !== 'object' || value === undefined) {
    throw new Error('Evaluation JSON contains a non-JSON value.')
  }
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, child]) => `${JSON.stringify(key)}:${canonicalAtomicUnitEvaluationJson(child)}`)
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
  return createHash('sha256').update(canonicalAtomicUnitEvaluationJson(value)).digest('hex')
}

function fixtureIdentity(fixture: Pick<AtomicUnitAu3Fixture, 'fixture_key' | 'fixture_version'>) {
  return `${fixture.fixture_key}@${fixture.fixture_version}`
}

export function hashAtomicUnitAu3Fixture(fixture: AtomicUnitAu3Fixture): string {
  return sha256(fixture)
}

export function hashAtomicUnitAu3FixturePack(pack: AtomicUnitAu3FixturePack): string {
  return sha256(pack)
}

export function assertRedactedAtomicUnitAu3FixturePack(pack: AtomicUnitAu3FixturePack): void {
  if (
    canonicalAtomicUnitEvaluationJson(pack) !==
    canonicalAtomicUnitEvaluationJson(redactSensitiveForLog(pack))
  ) {
    throw new Error('AU3 fixtures contain credential or token material.')
  }

  const serialized = JSON.stringify(pack)
  const forbidden: Array<[RegExp, string]> = [
    [/[A-Z0-9._%+-]+@(?![A-Z0-9.-]+\.example\.test\b)[A-Z0-9.-]+\.[A-Z]{2,}/i, 'email'],
    [/\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/i, 'UUID'],
    [/(?:^|["'\s])\/(?:root|home|var\/lib)\//i, 'absolute path'],
    [/\b(?:authorization|cookie|set-cookie|received):/i, 'raw header'],
    [/\b(?:pipedrive|moco|dolibarr)\b/i, 'provider-specific runtime term'],
  ]
  for (const [pattern, label] of forbidden) {
    if (pattern.test(serialized)) {
      throw new Error(`AU3 fixtures contain forbidden ${label} material.`)
    }
  }
}

async function assertLock(
  pack: AtomicUnitAu3FixturePack,
  contentHash: string,
  lockPath: string
): Promise<void> {
  const lock = JSON.parse(await readFile(lockPath, 'utf8')) as AtomicUnitAu3FixtureLock
  if (
    lock.schema !== ATOMIC_UNIT_AU3_FIXTURE_LOCK_SCHEMA ||
    lock.pack_key !== pack.pack_key ||
    lock.pack_version !== pack.pack_version ||
    lock.content_hash !== contentHash
  ) {
    throw new Error('AU3 fixture lock does not match the versioned pack.')
  }
  for (const fixture of pack.fixtures) {
    const identity = fixtureIdentity(fixture)
    if (lock.fixture_hashes[identity] !== hashAtomicUnitAu3Fixture(fixture)) {
      throw new Error(`AU3 fixture lock mismatch for ${identity}.`)
    }
  }
  if (Object.keys(lock.fixture_hashes).length !== pack.fixtures.length) {
    throw new Error('AU3 fixture lock contains an unexpected fixture set.')
  }
}

export async function loadAtomicUnitAu3FixturePack(input?: {
  packPath?: string
  lockPath?: string | null
}): Promise<{ pack: AtomicUnitAu3FixturePack; content_hash: string }> {
  const packPath = input?.packPath ?? DEFAULT_ATOMIC_UNIT_AU3_FIXTURE_PACK_PATH
  const lockPath =
    input?.lockPath === undefined
      ? packPath === DEFAULT_ATOMIC_UNIT_AU3_FIXTURE_PACK_PATH
        ? DEFAULT_ATOMIC_UNIT_AU3_FIXTURE_LOCK_PATH
        : null
      : input.lockPath
  const pack = atomicUnitAu3FixturePackSchema.parse(JSON.parse(await readFile(packPath, 'utf8')))
  assertRedactedAtomicUnitAu3FixturePack(pack)
  const contentHash = hashAtomicUnitAu3FixturePack(pack)
  if (lockPath) await assertLock(pack, contentHash, lockPath)
  return { pack: deepFreeze(pack), content_hash: contentHash }
}
