import { z } from 'zod'

import { TypedValueSchema, UnitTypeSchema } from './AtomicUnitTypes'
import type {
  AtomicUnitProjectionHead,
  AtomicUnitProjectionSelection,
  AtomicUnitProjectionWriterControl,
} from './AtomicUnitProjectionService'

const HashSchema = z.string().regex(/^[a-f0-9]{64}$/)
const PositiveVersionSchema = z.coerce.number().int().positive().safe()
const HeadSelectionRowSchema = z
  .object({ head_key_hash: HashSchema, head_version: PositiveVersionSchema })
  .strict()

const UnitSelectionRowSchema = z
  .object({
    unit_id: z.string().uuid(),
    semantic_fingerprint: HashSchema,
    source_set_hash: HashSchema,
    evidence_set_hash: HashSchema,
    source_origin: z.enum(['canonical_source', 'current_typed_evidence']),
    label_key: z.string().min(1).max(200),
    label_schema_version: z.coerce.string().min(1),
    unit_type: UnitTypeSchema,
    lifecycle_state: z.enum(['active', 'contradicted']),
    contradiction_group_id: z.string().uuid().nullable(),
    value_json: TypedValueSchema,
    sensitivity: z.enum(['public', 'internal', 'confidential', 'sensitive', 'restricted']),
    stale_after: z.union([z.date(), z.string().datetime({ offset: true })]).nullable(),
  })
  .strict()

const WriterControlRowSchema = z
  .object({
    object_family: z.string().min(1),
    capability_id: z.string().min(1),
    capability_version: z.string().min(1),
    stage: z.enum(['legacy_primary', 'shadow', 'compatibility_primary', 'writer_freeze']),
    decision_id: z.string().uuid(),
    decision_revision: z.string().min(1),
    control_version: PositiveVersionSchema,
  })
  .strict()

const ProjectionHeadRowSchema = z
  .object({
    current_projection_id: z.string().uuid().nullable(),
    exposure_state: z.enum(['current', 'stale', 'inactive', 'hidden']),
    head_version: PositiveVersionSchema,
    selection_revision: z.string().min(1),
  })
  .strict()

export function parseProjectionSelection(
  headRows: readonly unknown[],
  unitRows: readonly unknown[]
): AtomicUnitProjectionSelection {
  const heads = headRows.map((row) => HeadSelectionRowSchema.parse(row))
  const units = parseProjectionUnitRows(unitRows)
  const uniqueUnits = new Map(units.map((unit) => [unit.unit_id, unit]))
  return {
    heads: heads.map((head) => ({
      headKeyHash: head.head_key_hash,
      headVersion: head.head_version,
    })),
    units: [...uniqueUnits.values()].sort((left, right) =>
      left.unit_id.localeCompare(right.unit_id)
    ),
  }
}

export function parseProjectionUnitRows(unitRows: readonly unknown[]) {
  return unitRows.map((row) => {
    const parsed = UnitSelectionRowSchema.parse(row)
    return {
      ...parsed,
      stale_after:
        parsed.stale_after instanceof Date ? parsed.stale_after.toISOString() : parsed.stale_after,
    }
  })
}

export function parseProjectionWriterControl(value: unknown): AtomicUnitProjectionWriterControl {
  const row = WriterControlRowSchema.parse(value)
  return {
    objectFamily: row.object_family,
    capabilityId: row.capability_id,
    capabilityVersion: row.capability_version,
    stage: row.stage,
    decisionId: row.decision_id,
    decisionRevision: row.decision_revision,
    controlVersion: row.control_version,
  }
}

export function parseProjectionHead(value: unknown): AtomicUnitProjectionHead {
  const row = ProjectionHeadRowSchema.parse(value)
  return {
    projectionId: row.current_projection_id,
    exposureState: row.exposure_state,
    headVersion: row.head_version,
    selectionRevision: row.selection_revision,
  }
}
