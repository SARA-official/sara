import { createHash } from 'node:crypto'

import { z } from 'zod'

import { TOOL_BROKER_QUEUE_SLO_EVIDENCE_SCHEMA } from '../../src/toolbroker/rollout/ToolBrokerQueueSloService'
import { TOOL_BROKER_ROLLOUT_DRILL_SCHEMA } from '../../src/toolbroker/rollout/ToolBrokerRolloutDrillService'

export const TOOL_BROKER_C0_OPERATIONAL_EVIDENCE_SCHEMA =
  'sara.toolbroker.c0-operational-evidence.v1' as const

const boundedString = (maximum: number) => z.string().trim().min(1).max(maximum)

const queueGateSchema = z
  .object({
    queue: boundedString(200),
    passed: z.boolean(),
    observed_maximum_waiting: z.number().int().min(0),
    observed_maximum_oldest_waiting_age_ms: z.number().int().min(0),
    observed_failed_delta: z.number().int().min(0),
    thresholds: z
      .object({
        maximum_oldest_waiting_age_ms: z.number().int().min(0),
        maximum_waiting: z.number().int().min(0),
        maximum_failed_delta: z.number().int().min(0),
      })
      .strict(),
    failures: z.array(boundedString(160)).max(20),
  })
  .strict()

const queueEvidenceSchema = z
  .object({
    schema: z.literal(TOOL_BROKER_QUEUE_SLO_EVIDENCE_SCHEMA),
    sample_count: z.number().int().min(1),
    sampled_queue_count: z.number().int().min(1),
    gates: z.array(queueGateSchema).min(1).max(30),
    passed: z.boolean(),
  })
  .strict()

const rolloutEvidenceSchema = z
  .object({
    schema: z.literal(TOOL_BROKER_ROLLOUT_DRILL_SCHEMA),
    capability_id: boundedString(200),
    capability_version: boundedString(100),
    original_decision_id: boundedString(200),
    disabled_decision_id: boundedString(200),
    restored_decision_id: boundedString(200),
    original_stage: z.enum(['disabled', 'shadow', 'canary', 'preferred', 'default']),
    restored_stage: z.enum(['disabled', 'shadow', 'canary', 'preferred', 'default']),
    disable_blocked_execution: z.boolean(),
    stale_compare_and_set_rejected: z.boolean(),
    restored_exact_state: z.boolean(),
    unrelated_capability_unchanged: z.boolean(),
    passed: z.boolean(),
  })
  .strict()

export const c0OperationalEvidenceSchema = z
  .object({
    schema: z.literal(TOOL_BROKER_C0_OPERATIONAL_EVIDENCE_SCHEMA),
    captured_at: z.string().datetime(),
    harness: z
      .object({
        load_sample_count: z.number().int().min(1),
        successful_sample_count: z.number().int().min(0),
        p95_wall_clock_ms: z.number().int().min(0),
        maximum_persisted_result_bytes: z.number().int().min(0),
        all_sessions_reused: z.boolean(),
        exactly_once_finals: z.boolean(),
        no_late_results: z.boolean(),
        security_invariants_passed: z.boolean(),
        passed: z.boolean(),
      })
      .strict(),
    queues: queueEvidenceSchema,
    rollout: rolloutEvidenceSchema,
    critical_failures: z.array(boundedString(200)).max(100),
    passed: z.boolean(),
  })
  .strict()
  .superRefine((value, context) => {
    const derivedPassed =
      value.harness.passed &&
      value.queues.passed &&
      value.rollout.passed &&
      value.critical_failures.length === 0
    if (value.passed !== derivedPassed) {
      context.addIssue({
        code: 'custom',
        message: 'C0 operational evidence passed state does not match its critical gates.',
      })
    }
  })

export type C0OperationalEvidence = z.infer<typeof c0OperationalEvidenceSchema>

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
    .join(',')}}`
}

export function hashC0OperationalEvidence(value: C0OperationalEvidence): string {
  const parsed = c0OperationalEvidenceSchema.parse(value)
  return createHash('sha256').update(canonicalJson(parsed)).digest('hex')
}

/**
 * Hashes the operational gate contract without run-specific measurements or
 * database row identities. This is the immutable retry identity; the full
 * evidence hash above remains the audit identity for each observation run.
 */
export function hashC0OperationalEvidenceContract(value: C0OperationalEvidence): string {
  const parsed = c0OperationalEvidenceSchema.parse(value)
  const contract = {
    schema: parsed.schema,
    harness: {
      load_sample_count: parsed.harness.load_sample_count,
      successful_sample_count: parsed.harness.successful_sample_count,
      all_sessions_reused: parsed.harness.all_sessions_reused,
      exactly_once_finals: parsed.harness.exactly_once_finals,
      no_late_results: parsed.harness.no_late_results,
      security_invariants_passed: parsed.harness.security_invariants_passed,
      passed: parsed.harness.passed,
    },
    queues: {
      schema: parsed.queues.schema,
      sampled_queue_count: parsed.queues.sampled_queue_count,
      gates: parsed.queues.gates
        .map((gate) => ({
          queue: gate.queue,
          passed: gate.passed,
          thresholds: gate.thresholds,
          failures: [...gate.failures].sort(),
        }))
        .sort((left, right) => left.queue.localeCompare(right.queue)),
      passed: parsed.queues.passed,
    },
    rollout: {
      schema: parsed.rollout.schema,
      capability_id: parsed.rollout.capability_id,
      capability_version: parsed.rollout.capability_version,
      original_stage: parsed.rollout.original_stage,
      restored_stage: parsed.rollout.restored_stage,
      disable_blocked_execution: parsed.rollout.disable_blocked_execution,
      stale_compare_and_set_rejected: parsed.rollout.stale_compare_and_set_rejected,
      restored_exact_state: parsed.rollout.restored_exact_state,
      unrelated_capability_unchanged: parsed.rollout.unrelated_capability_unchanged,
      passed: parsed.rollout.passed,
    },
    critical_failures: [...parsed.critical_failures].sort(),
    passed: parsed.passed,
  }
  return createHash('sha256').update(canonicalJson(contract)).digest('hex')
}

export function assertPassingC0OperationalEvidence(value: unknown): C0OperationalEvidence {
  if (value == null) {
    throw new Error('Passing C0 operational evidence is required for canonical scorecards.')
  }
  const parsed = c0OperationalEvidenceSchema.parse(value)
  if (!parsed.passed) {
    throw new Error(
      `C0 operational evidence is not passing: ${parsed.critical_failures.join(', ') || 'one or more operational gates failed'}`
    )
  }
  return parsed
}
