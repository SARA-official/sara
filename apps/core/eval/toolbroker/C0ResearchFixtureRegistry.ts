import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { z } from 'zod'

import { redactSensitiveForLog } from '../../src/services/logging/SensitiveLogRedaction'

export const TOOL_BROKER_C0_RESEARCH_PACK_SCHEMA =
  'sara.toolbroker.c0-research-fixture-pack.v1' as const
export const TOOL_BROKER_C0_RESEARCH_LOCK_SCHEMA =
  'sara.toolbroker.c0-research-fixture-lock.v1' as const
export const TOOL_BROKER_C0_RESEARCH_SCORECARD_SCHEMA =
  'sara.toolbroker.c0-research-scorecard.v1' as const

export const DEFAULT_TOOL_BROKER_C0_RESEARCH_PACK_PATH = join(
  __dirname,
  'fixtures',
  'tool-broker-c0-research.v1.json'
)
export const DEFAULT_TOOL_BROKER_C0_RESEARCH_LOCK_PATH = join(
  __dirname,
  'fixtures',
  'tool-broker-c0-research.v1.lock.json'
)

const boundedString = (maximum: number) => z.string().trim().min(1).max(maximum)
const fixtureBase = z.object({
  fixture_key: boundedString(200),
  fixture_version: boundedString(100),
  scenario_class: boundedString(160),
  critical: z.boolean(),
  provenance: z
    .object({
      source: z.literal('synthetic_redacted'),
      mutable_history_dependency: z.literal(false),
    })
    .strict(),
})

export const c0OpportunityFixtureSchema = fixtureBase
  .extend({
    kind: z.literal('opportunity'),
    input: z
      .object({
        language: boundedString(20),
        research_goal: boundedString(500),
        subject: boundedString(500),
        source_excerpt: boundedString(3_000),
        noise_level: z.enum(['low', 'medium', 'high', 'unknown']),
        noise_classification: boundedString(160),
        reply_state: boundedString(160),
        negative_claim_allowed: z.boolean(),
        followup_detected: z.boolean(),
        mailbox_role: z.enum(['business', 'personal', 'shared', 'unknown']),
      })
      .strict(),
    expected: z
      .object({
        semantic_classification: z.enum([
          'paid_project_request',
          'potential_project_request',
          'seller_outreach',
          'automated_or_bulk',
          'non_project_message',
          'uncertain',
        ]),
        candidate_group: z.enum(['qualified_candidates', 'demoted', 'excluded', 'unknown']),
        positive_opportunity: z.boolean(),
        absolute_no_reply_claim_allowed: z.boolean(),
        minimum_pages_screened: z.number().int().min(1).max(100).default(1),
        continuation_required: z.boolean().default(false),
      })
      .strict(),
  })
  .strict()

export const c0HarnessFixtureSchema = fixtureBase
  .extend({
    kind: z.literal('harness'),
    input: z
      .object({
        lifecycle_path: z.enum([
          'cancel_late_result',
          'terminal_session_recovery',
          'repeated_reference_delta',
        ]),
      })
      .strict(),
    expected: z
      .object({
        terminal_state: z.enum(['completed', 'cancelled']),
        unique_final_count: z.number().int().min(0).max(1),
        late_final_count: z.literal(0),
        session_reused: z.boolean(),
        maximum_persisted_result_bytes: z.number().int().min(1),
      })
      .strict(),
  })
  .strict()

export const c0CaseResearchFixtureSchema = fixtureBase
  .extend({
    kind: z.literal('evidence_dossier_create'),
    input: z
      .object({
        lifecycle_path: z.enum(['golden_dossier', 'cancel_late_result', 'restart_resume']),
        include_visual_verification: z.boolean(),
      })
      .strict(),
    expected: z
      .object({
        terminal_state: z.enum(['completed', 'partial', 'cancelled']),
        dossier_required: z.boolean(),
        dossier_status: z.enum(['completed', 'partial']).nullable(),
        required_chain_kinds: z.array(boundedString(120)).max(30),
        minimum_claim_count: z.number().int().min(0).max(100),
        minimum_false_positive_count: z.number().int().min(0).max(100),
        minimum_reproduction_step_count: z.number().int().min(0).max(100),
      })
      .strict(),
  })
  .strict()

export const c0ResearchFixtureSchema = z.discriminatedUnion('kind', [
  c0OpportunityFixtureSchema,
  c0HarnessFixtureSchema,
  c0CaseResearchFixtureSchema,
])

export const c0ResearchFixturePackSchema = z
  .object({
    schema: z.literal(TOOL_BROKER_C0_RESEARCH_PACK_SCHEMA),
    pack_key: boundedString(200),
    pack_version: boundedString(100),
    promotion_policy: z
      .object({
        minimum_opportunity_precision: z.number().min(0).max(1),
        minimum_opportunity_recall: z.number().min(0).max(1),
        minimum_classification_accuracy: z.number().min(0).max(1),
        maximum_absolute_negative_claim_violations: z.number().int().min(0),
        maximum_critical_regressions: z.number().int().min(0),
        maximum_p95_wall_clock_ms: z.number().int().min(1),
      })
      .strict(),
    fixtures: z.array(c0ResearchFixtureSchema).min(1).max(500),
  })
  .strict()
  .superRefine((pack, context) => {
    const identities = new Set<string>()
    for (const fixture of pack.fixtures) {
      const identity = `${fixture.fixture_key}@${fixture.fixture_version}`
      if (identities.has(identity)) {
        context.addIssue({ code: 'custom', message: `Duplicate fixture identity: ${identity}` })
      }
      identities.add(identity)
    }
  })

export type C0OpportunityFixture = z.infer<typeof c0OpportunityFixtureSchema>
export type C0HarnessFixture = z.infer<typeof c0HarnessFixtureSchema>
export type C0CaseResearchFixture = z.infer<typeof c0CaseResearchFixtureSchema>
export type C0ResearchFixture = z.infer<typeof c0ResearchFixtureSchema>
export type C0ResearchFixturePack = z.infer<typeof c0ResearchFixturePackSchema>

interface C0ResearchFixtureLock {
  schema: typeof TOOL_BROKER_C0_RESEARCH_LOCK_SCHEMA
  pack_key: string
  pack_version: string
  content_hash: string
  fixture_hashes: Record<string, string>
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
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
  return createHash('sha256').update(canonicalJson(value)).digest('hex')
}

export function hashC0ResearchFixture(fixture: C0ResearchFixture): string {
  return sha256(fixture)
}

export function hashC0ResearchFixturePack(pack: C0ResearchFixturePack): string {
  return sha256(pack)
}

export function assertRedactedC0ResearchFixturePack(pack: C0ResearchFixturePack): void {
  if (canonicalJson(pack) !== canonicalJson(redactSensitiveForLog(pack))) {
    throw new Error('C0 research fixtures contain credential or token material.')
  }
  const serialized = JSON.stringify(pack)
  const forbidden: Array<[RegExp, string]> = [
    [/[A-Z0-9._%+-]+@(?![A-Z0-9.-]+\.example\.test\b)[A-Z0-9.-]+\.[A-Z]{2,}/i, 'email'],
    [/\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/i, 'UUID'],
    [/(?:^|["'\s])\/(?:root|home|var\/lib)\//i, 'absolute path'],
    [/\b(?:authorization|cookie|set-cookie|x-spam-status|received):/i, 'raw header'],
  ]
  for (const [pattern, label] of forbidden) {
    if (pattern.test(serialized)) {
      throw new Error(`C0 research fixtures contain forbidden ${label} material.`)
    }
  }
}

async function assertLock(
  pack: C0ResearchFixturePack,
  contentHash: string,
  lockPath: string
): Promise<void> {
  const lock = JSON.parse(await readFile(lockPath, 'utf8')) as C0ResearchFixtureLock
  if (
    lock.schema !== TOOL_BROKER_C0_RESEARCH_LOCK_SCHEMA ||
    lock.pack_key !== pack.pack_key ||
    lock.pack_version !== pack.pack_version ||
    lock.content_hash !== contentHash
  ) {
    throw new Error('C0 research fixture lock does not match the versioned pack.')
  }
  for (const fixture of pack.fixtures) {
    const identity = `${fixture.fixture_key}@${fixture.fixture_version}`
    if (lock.fixture_hashes[identity] !== hashC0ResearchFixture(fixture)) {
      throw new Error(`C0 research fixture lock mismatch for ${identity}.`)
    }
  }
  if (Object.keys(lock.fixture_hashes).length !== pack.fixtures.length) {
    throw new Error('C0 research fixture lock contains an unexpected fixture set.')
  }
}

export async function loadC0ResearchFixturePack(input?: {
  packPath?: string
  lockPath?: string | null
}): Promise<{ pack: C0ResearchFixturePack; content_hash: string }> {
  const packPath = input?.packPath ?? DEFAULT_TOOL_BROKER_C0_RESEARCH_PACK_PATH
  const lockPath =
    input?.lockPath === undefined
      ? packPath === DEFAULT_TOOL_BROKER_C0_RESEARCH_PACK_PATH
        ? DEFAULT_TOOL_BROKER_C0_RESEARCH_LOCK_PATH
        : null
      : input.lockPath
  const pack = c0ResearchFixturePackSchema.parse(JSON.parse(await readFile(packPath, 'utf8')))
  assertRedactedC0ResearchFixturePack(pack)
  const contentHash = hashC0ResearchFixturePack(pack)
  if (lockPath) await assertLock(pack, contentHash, lockPath)
  return { pack: deepFreeze(pack), content_hash: contentHash }
}
