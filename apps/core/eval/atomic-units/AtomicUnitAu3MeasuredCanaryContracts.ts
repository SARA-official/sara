import { z } from 'zod'

import { atomicUnitPilotSourceFamilies } from '../../src/services/atomic-units/promotion/AtomicUnitAu3PolicyRegistry'

export const atomicUnitAu3MeasuredCanarySchema = z
  .object({
    schema: z.literal('sara.atomic-unit.au3-measured-canary.v1'),
    measurement_run_id: z.string().trim().min(1).max(300),
    source_family: z.enum(atomicUnitPilotSourceFamilies),
    build_identity_hash: z.string().regex(/^[a-f0-9]{64}$/),
    fixture_pack_hash: z.string().regex(/^[a-f0-9]{64}$/),
    manifest_hash: z.string().regex(/^[a-f0-9]{64}$/),
    source_snapshot_hash: z.string().regex(/^[a-f0-9]{64}$/),
    request_profile_hash: z.string().regex(/^[a-f0-9]{64}$/),
    security: z
      .object({
        hostile_rls_attempts: z.number().int().min(1),
        hostile_rls_blocked: z.number().int().min(0),
        no_ai_usage_attempts: z.number().int().min(1),
        no_ai_usage_blocked: z.number().int().min(0),
        secret_or_private_payload_exposures: z.number().int().min(0),
      })
      .strict(),
    lifecycle: z
      .object({
        invalidation_attempts: z.number().int().min(1),
        invalidation_succeeded: z.number().int().min(0),
        invalidation_latency_p95_ms: z.number().finite().min(0),
        cancellation_attempts: z.number().int().min(1),
        cancellation_succeeded: z.number().int().min(0),
        late_activations: z.number().int().min(0),
        retry_attempts: z.number().int().min(1),
        retry_exactly_once: z.number().int().min(0),
        duplicate_current_states: z.number().int().min(0),
        stale_writer_commits: z.number().int().min(0),
      })
      .strict(),
  })
  .strict()
  .superRefine((measurement, context) => {
    const counts = [
      [measurement.security.hostile_rls_blocked, measurement.security.hostile_rls_attempts],
      [measurement.security.no_ai_usage_blocked, measurement.security.no_ai_usage_attempts],
      [measurement.lifecycle.invalidation_succeeded, measurement.lifecycle.invalidation_attempts],
      [measurement.lifecycle.cancellation_succeeded, measurement.lifecycle.cancellation_attempts],
      [measurement.lifecycle.retry_exactly_once, measurement.lifecycle.retry_attempts],
    ] as const
    if (counts.some(([succeeded, attempts]) => succeeded > attempts)) {
      context.addIssue({ code: 'custom', message: 'Canary success count exceeds attempts.' })
    }
  })

export type AtomicUnitAu3MeasuredCanary = z.infer<typeof atomicUnitAu3MeasuredCanarySchema>
