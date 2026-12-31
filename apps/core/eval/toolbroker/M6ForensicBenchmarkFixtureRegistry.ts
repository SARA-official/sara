import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { z } from 'zod'

import { redactSensitiveForLog } from '../../src/services/logging/SensitiveLogRedaction'

export const M6_FORENSIC_BENCHMARK_PACK_SCHEMA =
  'sara.toolbroker.m6-forensic-benchmark-pack.v1' as const
export const M6_FORENSIC_BENCHMARK_LOCK_SCHEMA =
  'sara.toolbroker.m6-forensic-benchmark-lock.v1' as const

export const DEFAULT_M6_FORENSIC_BENCHMARK_PACK_PATH = join(
  __dirname,
  'fixtures',
  'tool-broker-m6-forensic.v1.json'
)
export const DEFAULT_M6_FORENSIC_BENCHMARK_LOCK_PATH = join(
  __dirname,
  'fixtures',
  'tool-broker-m6-forensic.v1.lock.json'
)

const boundedString = (maximum: number) => z.string().trim().min(1).max(maximum)
const claimStatusSchema = z.enum(['supported', 'partially_supported', 'unknown', 'contradicted'])
const visualVerificationStatusSchema = z.enum(['verified', 'unavailable', 'not_applicable'])

export const m6ForensicBenchmarkFixtureSchema = z
  .object({
    fixture_key: boundedString(200),
    fixture_version: boundedString(100),
    scenario_class: boundedString(200),
    critical: z.boolean(),
    provenance: z
      .object({
        source: z.literal('synthetic_redacted'),
        provider_neutral: z.literal(true),
        mutable_history_dependency: z.literal(false),
        eval_only: z.literal(true),
      })
      .strict(),
    input: z
      .object({
        lifecycle_path: z.enum([
          'complete_chain',
          'legacy_source_file_fallback',
          'blank_signature_abstention',
          'cancel_late_result',
          'restart_resume',
          'reproducibility_replay',
        ]),
        include_visual_verification: z.boolean(),
      })
      .strict(),
    expected: z
      .object({
        terminal_state: z.enum(['completed', 'partial', 'cancelled']),
        dossier_required: z.boolean(),
        dossier_status: z.enum(['completed', 'partial']).nullable(),
        exact_dossier_count: z.number().int().min(0).max(1),
        exact_unique_final_count: z.number().int().min(0).max(1),
        required_chain_kinds: z.array(boundedString(120)).max(30),
        required_visual_states: z
          .array(
            z.enum([
              'visibly_signed',
              'unsigned_in_inspected_version',
              'not_visually_verified',
              'unknown',
            ])
          )
          .max(10),
        required_claims: z
          .array(
            z
              .object({
                claim_key: boundedString(200),
                status: claimStatusSchema,
                visual_verification_status: visualVerificationStatusSchema,
                minimum_evidence_ref_count: z.number().int().min(0).max(100),
                minimum_visual_page_ref_count: z.number().int().min(0).max(50),
              })
              .strict()
          )
          .max(30),
        minimum_false_positive_count: z.number().int().min(0).max(100),
        minimum_reproduction_step_count: z.number().int().min(0).max(100),
        legacy_source_file_fallback_required: z.boolean(),
        replay_required: z.boolean(),
        same_dossier_ref_required: z.boolean(),
      })
      .strict(),
  })
  .strict()

export const m6ForensicBenchmarkPackSchema = z
  .object({
    schema: z.literal(M6_FORENSIC_BENCHMARK_PACK_SCHEMA),
    pack_key: boundedString(200),
    pack_version: boundedString(100),
    execution_policy: z
      .object({
        promotion_allowed: z.literal(false),
        temporary_tenant_required: z.literal(true),
        cleanup_required: z.literal(true),
        maximum_wall_clock_ms: z.number().int().min(1),
        maximum_critical_failures: z.literal(0),
      })
      .strict(),
    fixtures: z.array(m6ForensicBenchmarkFixtureSchema).min(1).max(100),
  })
  .strict()
  .superRefine((pack, context) => {
    const identities = new Set<string>()
    const lifecyclePaths = new Set<string>()
    for (const fixture of pack.fixtures) {
      const identity = `${fixture.fixture_key}@${fixture.fixture_version}`
      if (identities.has(identity)) {
        context.addIssue({ code: 'custom', message: `Duplicate fixture identity: ${identity}` })
      }
      identities.add(identity)
      lifecyclePaths.add(fixture.input.lifecycle_path)
    }
    const requiredPaths = [
      'complete_chain',
      'legacy_source_file_fallback',
      'blank_signature_abstention',
      'cancel_late_result',
      'restart_resume',
      'reproducibility_replay',
    ]
    for (const lifecyclePath of requiredPaths) {
      if (!lifecyclePaths.has(lifecyclePath)) {
        context.addIssue({
          code: 'custom',
          message: `Missing required M6 lifecycle fixture: ${lifecyclePath}`,
        })
      }
    }
  })

export type M6ForensicBenchmarkFixture = z.infer<typeof m6ForensicBenchmarkFixtureSchema>
export type M6ForensicBenchmarkPack = z.infer<typeof m6ForensicBenchmarkPackSchema>

interface M6ForensicBenchmarkLock {
  schema: typeof M6_FORENSIC_BENCHMARK_LOCK_SCHEMA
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

export function hashM6ForensicBenchmarkFixture(fixture: M6ForensicBenchmarkFixture): string {
  return sha256(fixture)
}

export function hashM6ForensicBenchmarkPack(pack: M6ForensicBenchmarkPack): string {
  return sha256(pack)
}

export function assertRedactedM6ForensicBenchmarkPack(pack: M6ForensicBenchmarkPack): void {
  if (canonicalJson(pack) !== canonicalJson(redactSensitiveForLog(pack))) {
    throw new Error('M6 forensic benchmark fixtures contain credential or token material.')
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
      throw new Error(`M6 forensic benchmark fixtures contain forbidden ${label} material.`)
    }
  }
}

async function assertLock(
  pack: M6ForensicBenchmarkPack,
  contentHash: string,
  lockPath: string
): Promise<void> {
  const lock = JSON.parse(await readFile(lockPath, 'utf8')) as M6ForensicBenchmarkLock
  if (
    lock.schema !== M6_FORENSIC_BENCHMARK_LOCK_SCHEMA ||
    lock.pack_key !== pack.pack_key ||
    lock.pack_version !== pack.pack_version ||
    lock.content_hash !== contentHash
  ) {
    throw new Error('M6 forensic benchmark lock does not match the versioned pack.')
  }
  for (const fixture of pack.fixtures) {
    const identity = `${fixture.fixture_key}@${fixture.fixture_version}`
    if (lock.fixture_hashes[identity] !== hashM6ForensicBenchmarkFixture(fixture)) {
      throw new Error(`M6 forensic benchmark lock mismatch for ${identity}.`)
    }
  }
  if (Object.keys(lock.fixture_hashes).length !== pack.fixtures.length) {
    throw new Error('M6 forensic benchmark lock contains an unexpected fixture set.')
  }
}

export async function loadM6ForensicBenchmarkPack(input?: {
  packPath?: string
  lockPath?: string | null
}): Promise<{ pack: M6ForensicBenchmarkPack; content_hash: string }> {
  const packPath = input?.packPath ?? DEFAULT_M6_FORENSIC_BENCHMARK_PACK_PATH
  const lockPath =
    input?.lockPath === undefined
      ? packPath === DEFAULT_M6_FORENSIC_BENCHMARK_PACK_PATH
        ? DEFAULT_M6_FORENSIC_BENCHMARK_LOCK_PATH
        : null
      : input.lockPath
  const pack = m6ForensicBenchmarkPackSchema.parse(JSON.parse(await readFile(packPath, 'utf8')))
  assertRedactedM6ForensicBenchmarkPack(pack)
  const contentHash = hashM6ForensicBenchmarkPack(pack)
  if (lockPath) await assertLock(pack, contentHash, lockPath)
  return { pack: deepFreeze(pack), content_hash: contentHash }
}
