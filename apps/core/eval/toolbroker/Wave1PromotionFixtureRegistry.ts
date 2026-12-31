import { join } from 'node:path'

import { z } from 'zod'

import { hashToolBrokerBaselinePack, loadToolBrokerBaselinePack } from '../../src/toolbroker/rollout/BaselineReplayRegistry'
import {
  hashToolBrokerReplayExecutionPack,
  loadToolBrokerReplayExecutionPack,
} from './ReplayExecutionRegistry'
import type {
  ToolBrokerBaselineFixture,
  ToolBrokerBaselinePack,
  ToolBrokerReplayExecutionFixture,
  ToolBrokerReplayExecutionPack,
} from '../../src/toolbroker/rollout/types'
import type { ToolBrokerIntent } from '../../src/toolbroker/types'

export const DEFAULT_TOOL_BROKER_WAVE1_PROMOTION_PACK_PATH = join(
  __dirname,
  'fixtures',
  'tool-broker-wave1-promotion.v1.json'
)
export const DEFAULT_TOOL_BROKER_WAVE1_PROMOTION_LOCK_PATH = join(
  __dirname,
  'fixtures',
  'tool-broker-wave1-promotion.v1.lock.json'
)
export const DEFAULT_TOOL_BROKER_WAVE1_PROMOTION_EXECUTION_PACK_PATH = join(
  __dirname,
  'fixtures',
  'tool-broker-wave1-promotion.v1.execution.json'
)
export const DEFAULT_TOOL_BROKER_WAVE1_PROMOTION_EXECUTION_LOCK_PATH = join(
  __dirname,
  'fixtures',
  'tool-broker-wave1-promotion.v1.execution.lock.json'
)

const semanticReadIntentSchema = z
  .object({
    operation: z.literal('read'),
    provider: z.string().trim().min(1).max(120),
    entity: z.string().trim().min(1).max(120),
    mode: z.string().trim().min(1).max(120),
    count: z.number().int().min(1).max(100).optional(),
    result_level: z.enum(['preview', 'summary', 'full']).default('preview'),
    connection_id: z.string().uuid().optional(),
    query: z.string().trim().min(1).max(1_000).optional(),
    record_ref: z.string().trim().min(1).max(1_000).optional(),
  })
  .strict()

export type ToolBrokerWave1PromotionIntent = z.infer<typeof semanticReadIntentSchema>

export interface ToolBrokerWave1PromotionFixtures {
  pack: ToolBrokerBaselinePack
  pack_hash: string
  execution_pack: ToolBrokerReplayExecutionPack
  execution_pack_hash: string
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child)
  }
  return value
}

function fixtureIdentity(fixture: { fixture_key: string; fixture_version: string }): string {
  return `${fixture.fixture_key}@${fixture.fixture_version}`
}

function requirePromotionReadFixture(
  fixture: ToolBrokerReplayExecutionFixture
): ToolBrokerWave1PromotionIntent {
  if (fixture.tool_name !== 'connected_system_read') {
    throw new Error(
      `Wave 1 promotion fixture ${fixtureIdentity(fixture)} must use connected_system_read.`
    )
  }
  return semanticReadIntentSchema.parse(fixture.tool_payload)
}

/**
 * Loads independently locked, redacted promotion fixtures. These fixtures are
 * evaluation data only: they cannot add runtime aliases, provider routes, or
 * automatic rollout decisions.
 */
export async function loadToolBrokerWave1PromotionFixtures(input?: {
  packPath?: string
  lockPath?: string | null
  executionPackPath?: string
  executionLockPath?: string | null
}): Promise<ToolBrokerWave1PromotionFixtures> {
  const packPath = input?.packPath ?? DEFAULT_TOOL_BROKER_WAVE1_PROMOTION_PACK_PATH
  const packLockPath =
    input?.lockPath === undefined
      ? packPath === DEFAULT_TOOL_BROKER_WAVE1_PROMOTION_PACK_PATH
        ? DEFAULT_TOOL_BROKER_WAVE1_PROMOTION_LOCK_PATH
        : null
      : input.lockPath
  const executionPackPath =
    input?.executionPackPath ?? DEFAULT_TOOL_BROKER_WAVE1_PROMOTION_EXECUTION_PACK_PATH
  const executionLockPath =
    input?.executionLockPath === undefined
      ? executionPackPath === DEFAULT_TOOL_BROKER_WAVE1_PROMOTION_EXECUTION_PACK_PATH
        ? DEFAULT_TOOL_BROKER_WAVE1_PROMOTION_EXECUTION_LOCK_PATH
        : null
      : input.executionLockPath

  const { pack, content_hash: packHash } = await loadToolBrokerBaselinePack(packPath, packLockPath)
  const { pack: executionPack, content_hash: executionPackHash } =
    await loadToolBrokerReplayExecutionPack({
      filePath: executionPackPath,
      lockPath: executionLockPath,
      baseline: pack,
    })

  if (hashToolBrokerBaselinePack(pack) !== packHash) {
    throw new Error('Wave 1 promotion fixture pack hash changed during loading.')
  }
  if (hashToolBrokerReplayExecutionPack(executionPack) !== executionPackHash) {
    throw new Error('Wave 1 promotion execution pack hash changed during loading.')
  }

  return deepFreeze({
    pack,
    pack_hash: packHash,
    execution_pack: executionPack,
    execution_pack_hash: executionPackHash,
  })
}

export function findToolBrokerWave1PromotionFixture(
  fixtures: ToolBrokerWave1PromotionFixtures,
  fixtureKey: string,
  fixtureVersion?: string
): {
  fixture: ToolBrokerBaselineFixture
  execution: ToolBrokerReplayExecutionFixture
  intent: ToolBrokerIntent
} | null {
  const fixture =
    fixtures.pack.fixtures.find(
      (candidate) =>
        candidate.fixture_key === fixtureKey &&
        (fixtureVersion === undefined || candidate.fixture_version === fixtureVersion)
    ) ?? null
  if (!fixture) return null
  const execution =
    fixtures.execution_pack.fixtures.find(
      (candidate) =>
        candidate.fixture_key === fixture.fixture_key &&
        candidate.fixture_version === fixture.fixture_version
    ) ?? null
  if (!execution) {
    throw new Error(`Wave 1 promotion fixture ${fixtureIdentity(fixture)} has no execution entry.`)
  }
  return { fixture, execution, intent: requirePromotionReadFixture(execution) }
}
