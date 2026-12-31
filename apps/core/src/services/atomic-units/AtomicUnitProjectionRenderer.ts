import { z } from 'zod'

import { TypedValueSchema, UnitTypeSchema, type TypedValue, type UnitType } from './AtomicUnitTypes'
import type {
  AtomicUnitCompatibilityProjectionInput,
  AtomicUnitCompatibilitySection,
} from './AtomicUnitCompatibilityProjectionService'

const HashSchema = z.string().regex(/^[a-f0-9]{64}$/)
const VersionSchema = z.string().trim().min(1).max(200)
const NullableVersionSchema = VersionSchema.nullable()

const SelectedUnitSchema = z
  .object({
    unit_id: z.string().uuid(),
    semantic_fingerprint: HashSchema,
    source_set_hash: HashSchema,
    evidence_set_hash: HashSchema,
    source_origin: z.enum(['canonical_source', 'current_typed_evidence']),
    label_key: z.string().trim().min(1).max(200),
    label_schema_version: VersionSchema,
    unit_type: UnitTypeSchema,
    lifecycle_state: z.enum(['active', 'contradicted']),
    contradiction_group_id: z.string().uuid().nullable(),
    value_json: TypedValueSchema,
    sensitivity: z.enum(['public', 'internal', 'confidential', 'sensitive', 'restricted']),
    stale_after: z.string().datetime({ offset: true }).nullable().optional(),
  })
  .strict()

const ProjectionRenderInputSchema = z
  .object({
    tenant_scope_hash: HashSchema,
    record_type: z.string().trim().min(1).max(160),
    object_family: z.string().trim().min(1).max(120),
    primary_entity_id_hash: HashSchema,
    projection_contract_version: VersionSchema,
    selection_revision: VersionSchema,
    language: z.string().trim().min(1).max(32),
    label_registry_version: VersionSchema,
    renderer_version: VersionSchema,
    model: z
      .object({ provider: VersionSchema, name: VersionSchema, version: VersionSchema })
      .strict()
      .nullable(),
    prompt_version: NullableVersionSchema,
    title: z.string().trim().min(1).max(1024).nullable(),
    coverage: z
      .object({
        status: z.enum(['complete', 'partial', 'unavailable']),
        limitations: z.array(z.string().trim().min(1).max(2048)).max(32),
      })
      .strict(),
    omissions: z
      .object({
        count: z.number().int().min(0),
        reasons: z.array(z.string().trim().min(1).max(160)).max(16),
        continuation_ref: z.string().trim().min(1).max(512).nullable(),
      })
      .strict(),
    selected_units: z.array(SelectedUnitSchema).min(1).max(64),
    legacy_fallback_record_id: z.string().uuid().nullable(),
  })
  .strict()

const SECTION_BY_UNIT_TYPE = {
  fact: 'fact',
  observation: 'fact',
  state: 'status',
  decision: 'decision',
  commitment: 'action_item',
  preference: 'fact',
  requirement: 'fact',
  constraint: 'fact',
  metric: 'fact',
  risk: 'risk',
  blocker: 'risk',
  opportunity: 'opportunity',
  relationship: 'fact',
  hypothesis: 'limitation',
  open_question: 'limitation',
  recommendation: 'opportunity',
  next_action: 'action_item',
  correction: 'fact',
  rejected_option: 'fact',
} as const satisfies Record<UnitType, AtomicUnitCompatibilitySection>

export class AtomicUnitProjectionRenderError extends Error {
  readonly code = 'ATOMIC_UNIT_PROJECTION_RENDER_REJECTED' as const

  constructor(message: string) {
    super(message)
    this.name = 'AtomicUnitProjectionRenderError'
  }
}

function assertNever(value: never): never {
  throw new AtomicUnitProjectionRenderError(`Unsupported typed value: ${JSON.stringify(value)}`)
}

/**
 * Deterministic plain-text rendering of a typed Atomic Unit value. Shared by the
 * compatibility projection renderer and the canonical retrieval representation renderer.
 */
export function renderTypedValue(value: TypedValue): string {
  switch (value.type) {
    case 'string':
    case 'date':
    case 'datetime':
    case 'enum':
      return value.value
    case 'number':
      return String(value.value)
    case 'boolean':
      return value.value ? 'true' : 'false'
    case 'object_ref':
      return `${value.value.object_type}:${value.value.object_id}`
    case 'quantity':
      return `${value.amount} ${value.unit}`
    case 'interval':
      return `${renderTypedValue(value.lower)} to ${renderTypedValue(value.upper)}`
    case 'structured':
      switch (value.schema_id) {
        case 'decision.v1':
          return value.fields.summary
        case 'commitment.v1':
          return value.fields.action
        case 'preference.v1':
          return value.fields.preference
        case 'working_note.v1':
          return value.fields.note
        case 'weekly_availability.v1':
          return `${value.fields.timezone}: ${value.fields.windows
            .map((window) => `${window.day} ${window.start}-${window.end}`)
            .join(', ')}`
        case 'relationship.v1':
          return `${value.fields.relation_type} ${value.fields.target.object_type}:${value.fields.target.object_id}`
        case 'source_literal.v1':
          return value.fields.quote
        default:
          return assertNever(value)
      }
    default:
      return assertNever(value)
  }
}

export class AtomicUnitProjectionRenderer {
  render(input: unknown): AtomicUnitCompatibilityProjectionInput {
    const parsed = ProjectionRenderInputSchema.parse(input)
    const sensitive = parsed.selected_units.find((unit) =>
      ['sensitive', 'restricted'].includes(unit.sensitivity)
    )
    if (sensitive) {
      throw new AtomicUnitProjectionRenderError(
        'Sensitive Atomic Units require an encrypted projection renderer.'
      )
    }

    return {
      tenant_scope_hash: parsed.tenant_scope_hash,
      record_type: parsed.record_type,
      primary_entity_type: parsed.object_family,
      primary_entity_id_hash: parsed.primary_entity_id_hash,
      projection_contract_version: parsed.projection_contract_version,
      selection_revision: parsed.selection_revision,
      language: parsed.language,
      label_registry_version: parsed.label_registry_version,
      renderer_version: parsed.renderer_version,
      model: parsed.model,
      prompt_version: parsed.prompt_version,
      title: parsed.title,
      availability: 'current',
      stale_after: null,
      coverage: parsed.coverage,
      omissions: parsed.omissions,
      selected_units: [...parsed.selected_units]
        .sort((left, right) => left.unit_id.localeCompare(right.unit_id))
        .map((unit) => ({
          unit_id: unit.unit_id,
          semantic_fingerprint: unit.semantic_fingerprint,
          source_set_hash: unit.source_set_hash,
          evidence_set_hash: unit.evidence_set_hash,
          source_origin: unit.source_origin,
          source_current: true,
          label_key: unit.label_key,
          label_schema_version: unit.label_schema_version,
          lifecycle_state: unit.lifecycle_state,
          contradiction_group_id: unit.contradiction_group_id,
          section:
            unit.lifecycle_state === 'contradicted'
              ? 'contradiction'
              : SECTION_BY_UNIT_TYPE[unit.unit_type],
          rendered_value: renderTypedValue(unit.value_json),
          stale_after: unit.stale_after ?? null,
        })),
      legacy_fallback_record_id: parsed.legacy_fallback_record_id,
    }
  }
}
