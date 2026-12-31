import { createHash } from 'node:crypto'

import { z } from 'zod'

import type {
  KnowledgeEvidenceInput,
  KnowledgeLinkInput,
  KnowledgeRecordService,
  KnowledgeRecordUpsertInput,
} from '../KnowledgeRecordService'
import type { AtomicUnitCompatibilityProjection } from './AtomicUnitCompatibilityProjectionService'
import {
  AtomicUnitCompatibilityStaleWriterError,
  type AtomicUnitKnowledgeCompatibilityWriteRequest,
} from './AtomicUnitKnowledgeCompatibilityWriter'

export interface AtomicUnitCurrentProjection {
  readonly projectionRowId: string
  readonly projection: AtomicUnitCompatibilityProjection
  readonly includedUnitIds: readonly string[]
  readonly writerDecisionId: string
  readonly writerDecisionRevision: string
  readonly links: readonly KnowledgeLinkInput[]
  readonly evidence: readonly KnowledgeEvidenceInput[]
}

export interface AtomicUnitCurrentProjectionProvider {
  loadCurrent(
    request: Readonly<AtomicUnitKnowledgeCompatibilityWriteRequest>
  ): Promise<AtomicUnitCurrentProjection | null>
}

type CompatibilityRecordWriter = Pick<KnowledgeRecordService, 'createOrReplaceCurrent'>

const CompatibilityWriteRequestSchema = z
  .object({
    tenantId: z.string().uuid(),
    objectFamily: z.string().trim().min(1).max(120),
    recordType: z.string().trim().min(1).max(160),
    primaryEntityId: z.string().trim().min(1).max(512),
    capabilityId: z.string().trim().min(1).max(200),
    capabilityVersion: z.string().trim().min(1).max(200),
    expectedDecisionId: z.string().uuid(),
    expectedDecisionRevision: z.string().trim().min(1).max(200),
  })
  .strict()

function recordItems(
  items: AtomicUnitCompatibilityProjection['sections'][keyof AtomicUnitCompatibilityProjection['sections']]
) {
  return items.map((item) => ({
    label: item.label_key,
    value: item.text,
    unit_ids: item.unit_ids,
  }))
}

/**
 * The two summary strings the compatibility record carries, built only from rendered unit items,
 * contradictions, coverage limitations and omissions. Exported so an operator dry run can report
 * the exact lengths this writer would persist without re-deriving them.
 */
export function compatibilityProjectionSummary(projection: AtomicUnitCompatibilityProjection) {
  const primary = [
    ...projection.sections.status,
    ...projection.sections.fact,
    ...projection.sections.decision,
    ...projection.sections.action_item,
    ...projection.sections.risk,
    ...projection.sections.opportunity,
  ]
  const short = primary
    .slice(0, 3)
    .map((item) => item.text)
    .join(' ')
    .slice(0, 280)
  const long = [
    ...primary.map((item) => item.text),
    ...projection.contradictions.map(
      (group) => `Unresolved contradiction: ${group.sides.join(' | ')}`
    ),
    ...projection.coverage.limitations.map((item) => `Limitation: ${item}`),
    ...projection.omissions.reasons.map(
      (reason) => `Omission: ${reason} (${projection.omissions.count})`
    ),
  ].join('\n')
  return { short: short || null, long: long || null }
}

/**
 * The consumer-visible fields of the record this writer persists, in the column names a Knowledge
 * route's `presentKnowledgeRecord` mapper reads. Exported so the AU6 shadow comparator can put the
 * compatibility side through that same mapper without persisting anything and without a second
 * copy of this mapping: `write()` below builds its upsert input from exactly this object, so the
 * two cannot drift.
 */
export type AtomicUnitCompatibilityRecordFields = {
  readonly record_type: string
  readonly title: string | null
  readonly summary_short: string | null
  readonly summary_long: string | null
  readonly status_text: string | null
  readonly facts_json: readonly unknown[]
  readonly decisions_json: readonly unknown[]
  readonly action_items_json: readonly unknown[]
  readonly risks_json: readonly unknown[]
  readonly opportunities_json: readonly unknown[]
}

export function compatibilityProjectionRecordRow(
  projection: AtomicUnitCompatibilityProjection
): AtomicUnitCompatibilityRecordFields {
  const summary = compatibilityProjectionSummary(projection)
  return Object.freeze({
    record_type: projection.record_type,
    title: projection.title,
    summary_short: summary.short,
    summary_long: summary.long,
    status_text: projection.sections.status[0]?.text ?? null,
    facts_json: recordItems(projection.sections.fact),
    decisions_json: recordItems(projection.sections.decision),
    action_items_json: recordItems(projection.sections.action_item),
    risks_json: recordItems(projection.sections.risk),
    opportunities_json: recordItems(projection.sections.opportunity),
  })
}

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort()
}

function assertSelectedLineage(current: AtomicUnitCurrentProjection): void {
  const selected = sortedUnique(current.includedUnitIds)
  const projected = sortedUnique(current.projection.lineage.included_unit_ids)
  const rendered = sortedUnique(
    Object.values(current.projection.sections).flatMap((items) =>
      items.flatMap((item) => item.unit_ids)
    )
  )
  const contradictionUnits = sortedUnique(
    current.projection.contradictions.flatMap((group) => group.unit_ids)
  )
  const selectedSet = new Set(selected)
  const hasForeignContradiction = contradictionUnits.some((unitId) => !selectedSet.has(unitId))

  if (
    JSON.stringify(projected) !== JSON.stringify(selected) ||
    JSON.stringify(rendered) !== JSON.stringify(selected) ||
    hasForeignContradiction
  ) {
    throw new AtomicUnitCompatibilityStaleWriterError(
      'Persisted projection content does not match its selected Atomic Unit lineage.'
    )
  }
}

export class AtomicUnitPersistedCompatibilityWriter {
  constructor(
    private readonly projections: AtomicUnitCurrentProjectionProvider,
    private readonly records: CompatibilityRecordWriter
  ) {}

  async write(request: Readonly<AtomicUnitKnowledgeCompatibilityWriteRequest>) {
    const parsed = CompatibilityWriteRequestSchema.parse(request)
    const current = await this.projections.loadCurrent(parsed)
    if (!current || current.projection.projection_state !== 'shadow_ready') {
      throw new AtomicUnitCompatibilityStaleWriterError(
        'No current persisted Atomic Unit projection is available.'
      )
    }
    if (
      current.writerDecisionId !== parsed.expectedDecisionId ||
      current.writerDecisionRevision !== parsed.expectedDecisionRevision
    ) {
      throw new AtomicUnitCompatibilityStaleWriterError(
        'Persisted projection writer decision changed before compatibility persistence.'
      )
    }
    const projectedUnitIds = sortedUnique(current.projection.lineage.included_unit_ids)
    assertSelectedLineage(current)
    if (
      JSON.stringify(projectedUnitIds) !== JSON.stringify(sortedUnique(current.includedUnitIds)) ||
      current.projection.primary_entity_type !== parsed.objectFamily ||
      current.projection.record_type !== parsed.recordType
    ) {
      throw new AtomicUnitCompatibilityStaleWriterError(
        'Persisted projection lineage does not match its selected Atomic Units.'
      )
    }

    const fields = compatibilityProjectionRecordRow(current.projection)
    const exactRetryKey = createHash('sha256')
      .update('persisted-atomic-compatibility-v1\u0000')
      .update(current.projectionRowId)
      .update('\u0000')
      .update(current.projection.projection_id)
      .digest('hex')
    const record: KnowledgeRecordUpsertInput = {
      tenantId: parsed.tenantId,
      recordType: fields.record_type,
      generationMode: 'auto',
      primaryEntityType: current.projection.primary_entity_type,
      primaryEntityId: parsed.primaryEntityId,
      title: fields.title,
      summaryShort: fields.summary_short,
      summaryLong: fields.summary_long,
      statusText: fields.status_text,
      facts: [...fields.facts_json],
      decisions: [...fields.decisions_json],
      actionItems: [...fields.action_items_json],
      risks: [...fields.risks_json],
      opportunities: [...fields.opportunities_json],
      metadata: {
        schema: current.projection.schema,
        projection_origin: current.projection.projection_origin,
        object_projection_id: current.projectionRowId,
        projection_id: current.projection.projection_id,
        projection_contract_version: current.projection.projection_contract_version,
        included_unit_ids: projectedUnitIds,
        unit_set_hash: current.projection.lineage.unit_set_hash,
        coverage: current.projection.coverage,
        omissions: current.projection.omissions,
        contradictions: current.projection.contradictions,
        source_set_hash: current.projection.lineage.source_set_hash,
        evidence_set_hash: current.projection.lineage.evidence_set_hash,
        label_registry_version: current.projection.lineage.label_registry_version,
        renderer_version: current.projection.lineage.renderer_version,
        generated_at: current.projection.generated_at,
        stale_after: current.projection.staleness.stale_after,
        selection_revision: current.projection.lineage.selection_revision,
        writer_decision_id: parsed.expectedDecisionId,
        writer_decision_revision: parsed.expectedDecisionRevision,
      },
      language: current.projection.language,
      confidenceScore: null,
      sourceCount: current.evidence.length,
      generationModelProvider: current.projection.lineage.model_provider,
      generationModelName: current.projection.lineage.model_name,
      generationModelVersion: current.projection.lineage.model_version,
      generationPromptVersion: current.projection.lineage.prompt_version,
      staleAfter: current.projection.staleness.stale_after
        ? new Date(current.projection.staleness.stale_after)
        : null,
    }
    const persisted = await this.records.createOrReplaceCurrent({
      sourceHash: exactRetryKey,
      record,
      links: [...current.links],
      evidence: current.evidence.map((item) => ({ ...item, snippetPreview: null })),
      writer: {
        writer: 'compatibility_projector',
        objectFamily: parsed.objectFamily,
        capabilityId: parsed.capabilityId,
        capabilityVersion: parsed.capabilityVersion,
        expectedDecisionId: parsed.expectedDecisionId,
        expectedDecisionRevision: parsed.expectedDecisionRevision,
      },
    })
    return { record: persisted, projection: current.projection, exactRetryKey }
  }
}
