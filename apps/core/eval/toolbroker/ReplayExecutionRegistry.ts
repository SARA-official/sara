import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { redactSensitiveText } from '../../src/services/logging/SensitiveLogRedaction'
import {
  DEFAULT_TOOL_BROKER_BASELINE_PACK_PATH,
  loadToolBrokerBaselinePack,
} from '../../src/toolbroker/rollout/BaselineReplayRegistry'
import {
  toolBrokerReplayExecutionPackSchema,
  type ToolBrokerBaselinePack,
  type ToolBrokerReplayExecutionFixture,
  type ToolBrokerReplayExecutionPack,
} from '../../src/toolbroker/rollout/types'

export const TOOL_BROKER_REPLAY_EXECUTION_V1_PACK_PATH = join(
  __dirname,
  'fixtures',
  'tool-broker-baseline.v1.execution.json'
)
export const TOOL_BROKER_REPLAY_EXECUTION_V1_LOCK_PATH = join(
  __dirname,
  'fixtures',
  'tool-broker-baseline.v1.execution.lock.json'
)
export const TOOL_BROKER_REPLAY_EXECUTION_V2_PACK_PATH = join(
  __dirname,
  'fixtures',
  'tool-broker-baseline.v2.execution.json'
)
export const TOOL_BROKER_REPLAY_EXECUTION_V2_LOCK_PATH = join(
  __dirname,
  'fixtures',
  'tool-broker-baseline.v2.execution.lock.json'
)

export const DEFAULT_TOOL_BROKER_REPLAY_EXECUTION_PACK_PATH =
  TOOL_BROKER_REPLAY_EXECUTION_V1_PACK_PATH
export const DEFAULT_TOOL_BROKER_REPLAY_EXECUTION_LOCK_PATH =
  TOOL_BROKER_REPLAY_EXECUTION_V1_LOCK_PATH

export const TOOL_BROKER_REPLAY_EXECUTION_PACK_SELECTIONS = {
  historicalV1: 'historical-v1',
  currentCanonicalSurfaceV2: 'current-canonical-surface-v2',
} as const

export type ToolBrokerReplayExecutionPackSelection =
  (typeof TOOL_BROKER_REPLAY_EXECUTION_PACK_SELECTIONS)[keyof typeof TOOL_BROKER_REPLAY_EXECUTION_PACK_SELECTIONS]

export const CURRENT_CANONICAL_AGENT_REPLAY_EXECUTION_PACK_SELECTION =
  TOOL_BROKER_REPLAY_EXECUTION_PACK_SELECTIONS.currentCanonicalSurfaceV2

const REPLAY_EXECUTION_PACK_PATHS: Record<
  ToolBrokerReplayExecutionPackSelection,
  { packPath: string; lockPath: string }
> = {
  [TOOL_BROKER_REPLAY_EXECUTION_PACK_SELECTIONS.historicalV1]: {
    packPath: TOOL_BROKER_REPLAY_EXECUTION_V1_PACK_PATH,
    lockPath: TOOL_BROKER_REPLAY_EXECUTION_V1_LOCK_PATH,
  },
  [TOOL_BROKER_REPLAY_EXECUTION_PACK_SELECTIONS.currentCanonicalSurfaceV2]: {
    packPath: TOOL_BROKER_REPLAY_EXECUTION_V2_PACK_PATH,
    lockPath: TOOL_BROKER_REPLAY_EXECUTION_V2_LOCK_PATH,
  },
}

interface ToolBrokerReplayExecutionLock {
  schema: 'sara.toolbroker.replay-execution-lock.v1'
  pack_key: string
  pack_version: string
  content_hash: string
  fixture_hashes: Record<string, string>
}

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

function executionFixtureIdentity(fixture: ToolBrokerReplayExecutionFixture): string {
  return `${fixture.fixture_key}@${fixture.fixture_version}`
}

const SENSITIVE_KEY_PATTERN =
  /^(access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?token|api[_-]?key|x[_-]?api[_-]?key|dolapikey|client[_-]?secret|secret|password|bot[_-]?token|webhook[_-]?secret|authorization|cookie|set-cookie|token)$/i

function assertNoSensitiveReplayValue(value: unknown, path = 'root'): void {
  if (typeof value === 'string') {
    if (redactSensitiveText(value) !== value) {
      throw new Error(`Tool Broker replay execution pack contains sensitive text at ${path}.`)
    }
    return
  }
  if (value === null || typeof value !== 'object') return
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoSensitiveReplayValue(item, `${path}[${index}]`))
    return
  }
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      throw new Error(`Tool Broker replay execution pack contains sensitive key ${path}.${key}.`)
    }
    assertNoSensitiveReplayValue(nested, `${path}.${key}`)
  }
}

export function hashToolBrokerReplayExecutionPack(pack: ToolBrokerReplayExecutionPack): string {
  return createHash('sha256').update(stableJson(pack)).digest('hex')
}

export function hashToolBrokerReplayExecutionFixture(
  fixture: ToolBrokerReplayExecutionFixture
): string {
  return createHash('sha256').update(stableJson(fixture)).digest('hex')
}

export function assertRedactedReplayExecutionPack(pack: ToolBrokerReplayExecutionPack): void {
  assertNoSensitiveReplayValue(pack)

  const serialized = JSON.stringify(pack)
  const forbiddenPatterns: Array<[RegExp, string]> = [
    [/[A-Z0-9._%+-]+@(?![A-Z0-9.-]+\.example\.test\b)[A-Z0-9.-]+\.[A-Z]{2,}/i, 'email'],
    [/\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/i, 'uuid'],
    [/(?:^|["'\s])\/(?:root|home|var\/lib)\//i, 'absolute path'],
    [/\b(?:authorization|cookie|set-cookie|x-spam-status|received):/i, 'raw header'],
  ]
  for (const [pattern, label] of forbiddenPatterns) {
    if (pattern.test(serialized)) {
      throw new Error(`Tool Broker replay execution pack contains forbidden ${label} material.`)
    }
  }
}

function assertFixtureSetMatchesBaseline(
  pack: ToolBrokerReplayExecutionPack,
  baseline: ToolBrokerBaselinePack
): void {
  if (
    pack.baseline_pack_key !== baseline.pack_key ||
    pack.baseline_pack_version !== baseline.pack_version
  ) {
    throw new Error('Replay execution pack does not target the loaded baseline pack version.')
  }

  const baselineByIdentity = new Map(
    baseline.fixtures.map((fixture) => [
      `${fixture.fixture_key}@${fixture.fixture_version}`,
      fixture,
    ])
  )
  if (baselineByIdentity.size !== pack.fixtures.length) {
    throw new Error('Replay execution pack fixture count does not match the baseline fixture set.')
  }

  for (const executionFixture of pack.fixtures) {
    const baselineFixture = baselineByIdentity.get(executionFixtureIdentity(executionFixture))
    if (!baselineFixture) {
      throw new Error(
        `Replay execution fixture ${executionFixtureIdentity(executionFixture)} has no baseline fixture.`
      )
    }
    if (!baselineFixture.replay_snapshot.tool_scope.includes(executionFixture.tool_name)) {
      throw new Error(
        `Replay execution fixture ${executionFixtureIdentity(executionFixture)} uses a tool outside its locked tool scope.`
      )
    }
    const expectedInputHash = baselineFixture.replay_snapshot.deterministic_inputs[0]?.input_hash
    if (!expectedInputHash || executionFixture.deterministic_input_hash !== expectedInputHash) {
      throw new Error(
        `Replay execution fixture ${executionFixtureIdentity(executionFixture)} does not match the locked deterministic input.`
      )
    }
  }
}

async function assertExecutionLock(
  pack: ToolBrokerReplayExecutionPack,
  contentHash: string,
  lockPath: string
): Promise<void> {
  const lock = JSON.parse(await readFile(lockPath, 'utf8')) as ToolBrokerReplayExecutionLock
  if (
    lock.schema !== 'sara.toolbroker.replay-execution-lock.v1' ||
    lock.pack_key !== pack.pack_key ||
    lock.pack_version !== pack.pack_version ||
    lock.content_hash !== contentHash
  ) {
    throw new Error('Tool Broker replay execution lock does not match the versioned fixture pack.')
  }
  for (const fixture of pack.fixtures) {
    const identity = executionFixtureIdentity(fixture)
    if (lock.fixture_hashes[identity] !== hashToolBrokerReplayExecutionFixture(fixture)) {
      throw new Error(`Tool Broker replay execution lock mismatch for fixture ${identity}.`)
    }
  }
  if (Object.keys(lock.fixture_hashes).length !== pack.fixtures.length) {
    throw new Error('Tool Broker replay execution lock contains an unexpected fixture set.')
  }
}

interface ToolBrokerReplayExecutionPackLoadInput {
  selection?: ToolBrokerReplayExecutionPackSelection
  filePath?: string
  lockPath?: string | null
  baseline?: ToolBrokerBaselinePack
  baselinePath?: string
  baselineLockPath?: string | null
}

export async function loadToolBrokerReplayExecutionPack(
  input?: ToolBrokerReplayExecutionPackLoadInput
): Promise<{ pack: ToolBrokerReplayExecutionPack; content_hash: string }> {
  const selectedPaths = input?.selection ? REPLAY_EXECUTION_PACK_PATHS[input.selection] : undefined
  const filePath =
    input?.filePath ?? selectedPaths?.packPath ?? DEFAULT_TOOL_BROKER_REPLAY_EXECUTION_PACK_PATH
  const lockPath =
    input?.lockPath === undefined
      ? input?.filePath === undefined
        ? (selectedPaths?.lockPath ?? DEFAULT_TOOL_BROKER_REPLAY_EXECUTION_LOCK_PATH)
        : null
      : input.lockPath
  const baseline =
    input?.baseline ??
    (
      await loadToolBrokerBaselinePack(
        input?.baselinePath ?? DEFAULT_TOOL_BROKER_BASELINE_PACK_PATH,
        input?.baselineLockPath
      )
    ).pack

  const raw = await readFile(filePath, 'utf8')
  const pack = toolBrokerReplayExecutionPackSchema.parse(JSON.parse(raw))
  assertRedactedReplayExecutionPack(pack)
  assertFixtureSetMatchesBaseline(pack, baseline)
  const contentHash = hashToolBrokerReplayExecutionPack(pack)
  if (lockPath) await assertExecutionLock(pack, contentHash, lockPath)

  return {
    pack: deepFreeze(pack),
    content_hash: contentHash,
  }
}

export async function loadCurrentCanonicalAgentReplayExecutionPack(
  input?: Pick<
    ToolBrokerReplayExecutionPackLoadInput,
    'baseline' | 'baselinePath' | 'baselineLockPath'
  >
): Promise<{ pack: ToolBrokerReplayExecutionPack; content_hash: string }> {
  return loadToolBrokerReplayExecutionPack({
    ...input,
    selection: CURRENT_CANONICAL_AGENT_REPLAY_EXECUTION_PACK_SELECTION,
  })
}

export function findReplayExecutionFixture(
  pack: ToolBrokerReplayExecutionPack,
  fixtureKey: string,
  fixtureVersion: string
): ToolBrokerReplayExecutionFixture | null {
  return (
    pack.fixtures.find(
      (fixture) => fixture.fixture_key === fixtureKey && fixture.fixture_version === fixtureVersion
    ) ?? null
  )
}
