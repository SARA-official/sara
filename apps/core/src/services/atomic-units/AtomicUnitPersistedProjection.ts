import { z } from 'zod'

import {
  ATOMIC_UNIT_COMPATIBILITY_PROJECTION_SCHEMA,
  type AtomicUnitCompatibilityProjection,
} from './AtomicUnitCompatibilityProjectionService'

const HashSchema = z.string().regex(/^[a-f0-9]{64}$/)
const SectionItemSchema = z
  .object({
    text: z.string().min(1),
    unit_ids: z.array(z.string().uuid()).min(1),
    label_key: z.string().min(1),
    label_schema_version: z.string().min(1),
    contradicted: z.boolean(),
    contradiction_group_id: z.string().uuid().nullable(),
  })
  .strict()

const SectionsSchema = z
  .object({
    fact: z.array(SectionItemSchema),
    decision: z.array(SectionItemSchema),
    action_item: z.array(SectionItemSchema),
    risk: z.array(SectionItemSchema),
    opportunity: z.array(SectionItemSchema),
    status: z.array(SectionItemSchema),
    contradiction: z.array(SectionItemSchema),
    limitation: z.array(SectionItemSchema),
  })
  .strict()

export const AtomicUnitPersistedProjectionSchema = z
  .object({
    schema: z.literal(ATOMIC_UNIT_COMPATIBILITY_PROJECTION_SCHEMA),
    projection_key: HashSchema,
    projection_id: HashSchema,
    projection_origin: z.literal('atomic_units'),
    projection_state: z.enum(['shadow_ready', 'stale', 'unavailable', 'policy_blocked']),
    tenant_scope_hash: z.string().min(1),
    record_type: z.string().min(1),
    primary_entity_type: z.string().min(1),
    primary_entity_id_hash: z.string().min(1),
    projection_contract_version: z.string().min(1),
    language: z.string().min(1),
    title: z.string().nullable(),
    summary_short: z.null(),
    summary_long: z.null(),
    status_text: z.null(),
    sections: SectionsSchema,
    contradictions: z.array(
      z
        .object({
          contradiction_group_id: z.string().uuid(),
          unit_ids: z.array(z.string().uuid()).min(1),
          sides: z.array(z.string().min(1)).min(1),
        })
        .strict()
    ),
    lineage: z
      .object({
        complete: z.literal(true),
        selection_revision: z.string().min(1),
        included_unit_ids: z.array(z.string().uuid()).min(1),
        unit_set_hash: HashSchema,
        source_set_hash: HashSchema,
        evidence_set_hash: HashSchema,
        label_registry_version: z.string().min(1),
        renderer_version: z.string().min(1),
        model_provider: z.string().nullable(),
        model_name: z.string().nullable(),
        model_version: z.string().nullable(),
        prompt_version: z.string().nullable(),
      })
      .strict(),
    coverage: z
      .object({
        status: z.enum(['complete', 'partial', 'unavailable']),
        coverage_hash: HashSchema,
        limitations: z.array(z.string()),
      })
      .strict(),
    omissions: z
      .object({
        count: z.number().int().min(0),
        reasons: z.array(z.string()),
        continuation_ref: z.string().nullable(),
      })
      .strict(),
    staleness: z
      .object({
        state: z.enum(['current', 'stale', 'unavailable', 'policy_blocked']),
        stale_after: z.string().datetime({ offset: true }).nullable(),
        reason: z.string().min(1),
      })
      .strict(),
    fallback: z
      .object({
        state: z.enum([
          'not_applicable',
          'legacy_available',
          'legacy_unavailable',
          'prohibited_policy_denial',
        ]),
        legacy_record_id: z.string().uuid().nullable(),
      })
      .strict(),
    generated_at: z.string().datetime({ offset: true }),
  })
  .strict()

export function parsePersistedAtomicUnitProjection(
  value: unknown
): AtomicUnitCompatibilityProjection {
  return AtomicUnitPersistedProjectionSchema.parse(value)
}
