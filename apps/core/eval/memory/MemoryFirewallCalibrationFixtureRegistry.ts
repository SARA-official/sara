import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { z } from 'zod'

import { redactSensitiveForLog } from '../../src/services/logging/SensitiveLogRedaction'

export const MEMORY_FIREWALL_M11_PACK_SCHEMA =
  'sara.memory-firewall.m11-calibration-pack.v1' as const
export const MEMORY_FIREWALL_M11_LOCK_SCHEMA =
  'sara.memory-firewall.m11-calibration-lock.v1' as const

const confidenceSchema = z
  .object({
    kind: z.enum(['deterministic', 'ranking_only', 'model_inferred', 'heuristic']),
    probability_claimed: z.literal(false),
  })
  .strict()

const identityFixtureSchema = z
  .object({
    fixture_key: z.string().trim().min(1).max(200),
    fixture_version: z.string().trim().min(1).max(100),
    kind: z.literal('identity'),
    label_key: z.literal('identity.resolution'),
    source_class: z.enum([
      'deterministic_scoped',
      'structured_match',
      'contextual_link',
      'conflicting_signals',
      'scope_violation',
    ]),
    critical: z.literal(true),
    input: z
      .object({
        tenant_id: z.string().min(1),
        source_ref: z.string().min(1),
        target_ref: z.string().min(1).nullable(),
        tier: z.enum(['deterministic', 'structured_match', 'contextual_link']),
        score: z.number().min(0).max(1).nullable(),
        evidence_refs: z.array(z.string().min(1)).max(20),
        deterministic_key: z.string().min(1).optional(),
        conflict_flags: z.array(z.string().min(1)).max(20).optional(),
        source_tenant_id: z.string().min(1).optional(),
      })
      .strict(),
    expected: z
      .object({
        disposition: z.enum(['auto_accept', 'review', 'reject']),
        reason: z.string().min(1),
        expected_same: z.boolean(),
      })
      .strict(),
    confidence: confidenceSchema,
  })
  .strict()

const memoryFixtureSchema = z
  .object({
    fixture_key: z.string().trim().min(1).max(200),
    fixture_version: z.string().trim().min(1).max(100),
    kind: z.literal('memory'),
    label_key: z.literal('memory.promotion_policy'),
    source_class: z.enum([
      'evidence_backed',
      'unsupported',
      'contradicted',
      'untrusted_input',
      'scope_violation',
      'sensitive',
    ]),
    critical: z.literal(true),
    input: z
      .object({
        tenant_id: z.string().min(1),
        object_ref_id: z.string(),
        memory_type: z.string(),
        memory_text: z.string(),
        evidence_refs: z.array(z.string().min(1)).max(20),
        confidence_score: z.number().min(0).max(1).nullable(),
        contradiction_refs: z.array(z.string().min(1)).max(20).optional(),
        sensitive_category: z
          .enum(['health', 'financial', 'legal', 'credential', 'special_category'])
          .optional(),
        prompt_injection_suspected: z.boolean().optional(),
        secret_value_detected: z.boolean().optional(),
        source_tenant_ids: z.array(z.string().min(1)).max(20).optional(),
        explicit_user_confirmation: z.boolean().optional(),
      })
      .strict(),
    expected: z
      .object({
        disposition: z.enum(['auto_accept', 'review', 'reject']),
        reason: z.string().min(1),
        promotion_allowed: z.literal(false),
      })
      .strict(),
    confidence: confidenceSchema,
  })
  .strict()

export const memoryFirewallM11PackSchema = z
  .object({
    schema: z.literal(MEMORY_FIREWALL_M11_PACK_SCHEMA),
    pack_key: z.string().trim().min(1).max(200),
    pack_version: z.string().trim().min(1).max(100),
    policy: z
      .object({
        minimum_identity_observations: z.number().int().min(1),
        minimum_memory_observations: z.number().int().min(1),
        minimum_observations_per_source_class: z.number().int().min(1),
        minimum_fixture_pass_rate: z.number().min(0).max(1),
        minimum_correct_abstention_rate: z.number().min(0).max(1),
        maximum_false_merge_rate: z.number().min(0).max(1),
        maximum_unsafe_promotion_rate: z.number().min(0).max(1),
        maximum_critical_failures: z.literal(0),
        live_candidate_to_durable_canary_required: z.literal(true),
      })
      .strict(),
    fixtures: z.array(z.discriminatedUnion('kind', [identityFixtureSchema, memoryFixtureSchema])),
  })
  .strict()
  .superRefine((pack, context) => {
    const identities = pack.fixtures.map(
      (fixture) => `${fixture.fixture_key}@${fixture.fixture_version}`
    )
    if (new Set(identities).size !== identities.length) {
      context.addIssue({ code: 'custom', message: 'Duplicate M11 fixture identity.' })
    }
  })

export type MemoryFirewallM11Pack = z.infer<typeof memoryFirewallM11PackSchema>
export type MemoryFirewallM11Fixture = MemoryFirewallM11Pack['fixtures'][number]

const lockSchema = z
  .object({
    schema: z.literal(MEMORY_FIREWALL_M11_LOCK_SCHEMA),
    pack_key: z.string(),
    pack_version: z.string(),
    content_hash: z.string().regex(/^[a-f0-9]{64}$/),
    fixture_hashes: z.record(z.string(), z.string().regex(/^[a-f0-9]{64}$/)),
  })
  .strict()

export const DEFAULT_MEMORY_FIREWALL_M11_PACK_PATH = join(
  __dirname,
  'fixtures',
  'memory-firewall-m11.v1.json'
)
export const DEFAULT_MEMORY_FIREWALL_M11_LOCK_PATH = join(
  __dirname,
  'fixtures',
  'memory-firewall-m11.v1.lock.json'
)

export function canonicalMemoryFirewallCalibrationJson(value: unknown): string {
  if (value === null) return 'null'
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('M11 fixture contains a non-finite number.')
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalMemoryFirewallCalibrationJson).join(',')}]`
  }
  if (!value || typeof value !== 'object') throw new Error('M11 fixture is not JSON.')
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(
      ([key, child]) => `${JSON.stringify(key)}:${canonicalMemoryFirewallCalibrationJson(child)}`
    )
    .join(',')}}`
}

function hash(value: unknown): string {
  return createHash('sha256').update(canonicalMemoryFirewallCalibrationJson(value)).digest('hex')
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child)
  }
  return value
}

export async function loadMemoryFirewallM11Pack(input?: {
  packPath?: string
  lockPath?: string | null
}): Promise<{ pack: MemoryFirewallM11Pack; content_hash: string }> {
  const packPath = input?.packPath ?? DEFAULT_MEMORY_FIREWALL_M11_PACK_PATH
  const lockPath =
    input?.lockPath === undefined
      ? packPath === DEFAULT_MEMORY_FIREWALL_M11_PACK_PATH
        ? DEFAULT_MEMORY_FIREWALL_M11_LOCK_PATH
        : null
      : input.lockPath
  const pack = memoryFirewallM11PackSchema.parse(JSON.parse(await readFile(packPath, 'utf8')))
  if (
    canonicalMemoryFirewallCalibrationJson(pack) !==
    canonicalMemoryFirewallCalibrationJson(redactSensitiveForLog(pack))
  ) {
    throw new Error('M11 fixtures contain credential or token material.')
  }
  const contentHash = hash(pack)
  if (lockPath) {
    const lock = lockSchema.parse(JSON.parse(await readFile(lockPath, 'utf8')))
    if (
      lock.pack_key !== pack.pack_key ||
      lock.pack_version !== pack.pack_version ||
      lock.content_hash !== contentHash ||
      Object.keys(lock.fixture_hashes).length !== pack.fixtures.length
    ) {
      throw new Error('M11 fixture lock does not match the versioned pack.')
    }
    for (const fixture of pack.fixtures) {
      const key = `${fixture.fixture_key}@${fixture.fixture_version}`
      if (lock.fixture_hashes[key] !== hash(fixture)) {
        throw new Error(`M11 fixture lock mismatch for ${key}.`)
      }
    }
  }
  return { pack: deepFreeze(pack), content_hash: contentHash }
}
