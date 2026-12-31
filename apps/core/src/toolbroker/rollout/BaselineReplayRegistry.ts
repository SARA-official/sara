import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { redactSensitiveForLog } from '../../services/logging/SensitiveLogRedaction'
import {
  toolBrokerBaselinePackSchema,
  type ToolBrokerBaselineFixture,
  type ToolBrokerBaselinePack,
} from './types'

export const DEFAULT_TOOL_BROKER_BASELINE_PACK_PATH = join(
  __dirname,
  '../../../eval/toolbroker/fixtures',
  'tool-broker-baseline.v1.json'
)
export const DEFAULT_TOOL_BROKER_BASELINE_LOCK_PATH = join(
  __dirname,
  '../../../eval/toolbroker/fixtures',
  'tool-broker-baseline.v1.lock.json'
)

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, child]) => `${JSON.stringify(key)}:${stableJson(child)}`)
    .join(',')}}`
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child)
  }
  return value
}

export function hashToolBrokerBaselinePack(pack: ToolBrokerBaselinePack): string {
  return createHash('sha256').update(stableJson(pack)).digest('hex')
}

export function hashToolBrokerBaselineFixture(fixture: ToolBrokerBaselineFixture): string {
  return createHash('sha256').update(stableJson(fixture)).digest('hex')
}

export function assertRedactedBaselinePack(pack: ToolBrokerBaselinePack): void {
  const original = stableJson(pack)
  const redacted = stableJson(redactSensitiveForLog(pack))
  if (original !== redacted) {
    throw new Error('Tool Broker baseline fixture pack contains sensitive key or token material.')
  }

  const serialized = JSON.stringify(pack)
  const forbiddenPatterns: Array<[RegExp, string]> = [
    [/[A-Z0-9._%+-]+@(?![A-Z0-9.-]+\.example\.test\b)[A-Z0-9.-]+\.[A-Z]{2,}/i, 'email'],
    [/\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/i, 'uuid'],
    [/(?:^|["'\s])\/(?:root|home|var\/lib)\//i, 'absolute path'],
    [/\b(?:authorization|cookie|set-cookie|x-spam-status|received):/i, 'raw header'],
  ]
  for (const [pattern, label] of forbiddenPatterns) {
    if (pattern.test(serialized)) {
      throw new Error(`Tool Broker baseline fixture pack contains forbidden ${label} material.`)
    }
  }
}

interface ToolBrokerBaselineLock {
  schema: 'sara.toolbroker.baseline-replay-lock.v1'
  pack_key: string
  pack_version: string
  content_hash: string
  fixture_hashes: Record<string, string>
}

async function assertBaselineLock(
  pack: ToolBrokerBaselinePack,
  contentHash: string,
  lockPath: string
): Promise<void> {
  const lock = JSON.parse(await readFile(lockPath, 'utf8')) as ToolBrokerBaselineLock
  if (
    lock.schema !== 'sara.toolbroker.baseline-replay-lock.v1' ||
    lock.pack_key !== pack.pack_key ||
    lock.pack_version !== pack.pack_version ||
    lock.content_hash !== contentHash
  ) {
    throw new Error('Tool Broker baseline lock does not match the versioned fixture pack.')
  }
  for (const fixture of pack.fixtures) {
    const identity = `${fixture.fixture_key}@${fixture.fixture_version}`
    if (lock.fixture_hashes[identity] !== hashToolBrokerBaselineFixture(fixture)) {
      throw new Error(`Tool Broker baseline lock mismatch for fixture ${identity}.`)
    }
  }
  if (Object.keys(lock.fixture_hashes).length !== pack.fixtures.length) {
    throw new Error('Tool Broker baseline lock contains an unexpected fixture set.')
  }
}

export async function loadToolBrokerBaselinePack(
  filePath = DEFAULT_TOOL_BROKER_BASELINE_PACK_PATH,
  lockPath: string | null = filePath === DEFAULT_TOOL_BROKER_BASELINE_PACK_PATH
    ? DEFAULT_TOOL_BROKER_BASELINE_LOCK_PATH
    : null
): Promise<{ pack: ToolBrokerBaselinePack; content_hash: string }> {
  const raw = await readFile(filePath, 'utf8')
  const pack = toolBrokerBaselinePackSchema.parse(JSON.parse(raw))
  assertRedactedBaselinePack(pack)
  const contentHash = hashToolBrokerBaselinePack(pack)
  if (lockPath) await assertBaselineLock(pack, contentHash, lockPath)
  return {
    pack: deepFreeze(pack),
    content_hash: contentHash,
  }
}

export function findBaselineFixture(
  pack: ToolBrokerBaselinePack,
  fixtureKey: string,
  fixtureVersion?: string
): ToolBrokerBaselineFixture | null {
  return (
    pack.fixtures.find(
      (fixture) =>
        fixture.fixture_key === fixtureKey &&
        (fixtureVersion === undefined || fixture.fixture_version === fixtureVersion)
    ) ?? null
  )
}
