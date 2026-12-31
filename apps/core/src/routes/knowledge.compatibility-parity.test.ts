import { describe, expect, it, vi } from 'vitest'

import { AtomicUnitCompatibilityProjectionService } from '../services/atomic-units/AtomicUnitCompatibilityProjectionService'
import { AtomicUnitPersistedCompatibilityWriter } from '../services/atomic-units/AtomicUnitPersistedCompatibilityWriter'
import type { KnowledgeRecordUpsertInput } from '../services/KnowledgeRecordService'
import { presentKnowledgeRecord } from './knowledge'

/**
 * Shape parity for the C13 gate sentence ("unit-generated compatibility records pass all existing
 * API/UI/retrieval snapshots for a family"). There is no such snapshot in the repository, and a
 * dual-read comparison is impossible while zero unit-generated records exist, so parity here means
 * what a consumer can observe: one legacy `contact_rollup` row shaped like the live ones and one
 * compatibility-writer output go through the SAME `presentKnowledgeRecord` mapper the two Knowledge
 * routes use, and must agree on key set and type for every consumer-visible field.
 *
 * The legacy fixture is the measured live shape (owner tenant, 75 current `contact_rollup` rows,
 * 2026-09-07): `facts_json` elements are plain strings (376 of 437) or `{label, value}` objects
 * (61), and `metadata_json` carries the same 20 keys on 74 of the 75 rows.
 */
const CONSUMER_VISIBLE_FIELDS = [
  'title',
  'summary_short',
  'summary_long',
  'status_text',
  'source_count',
  'generation_mode',
  'language',
  'stale_after',
] as const

const tenantId = '00000000-0000-4000-8000-000000000001'
const contactId = '217d8c59-af35-4e42-945c-3f8fbfe2bb40'
const unitId = '11111111-1111-4111-8111-111111111111'
const generatedAt = new Date('2026-09-07T10:00:00.000Z')
const staleAfter = '2099-01-01T00:00:00.000Z'

/** The live legacy row: `contact_rollup`, string facts, the 20 measured metadata keys. */
function legacyContactRollupRow(): Record<string, unknown> {
  return {
    id: '0f2f2b3a-1c65-4a0e-9c7c-6f6c2a6f9a11',
    tenant_id: tenantId,
    record_type: 'contact_rollup',
    generation_mode: 'auto',
    primary_entity_type: 'contact',
    primary_entity_id: contactId,
    title: 'Contact rollup',
    summary_short: 'Works with the team on the migration.',
    summary_long: 'Works with the team on the migration.\nPrefers email over calls.',
    status_text: 'Active correspondent.',
    facts_json: JSON.stringify([
      'Prefers email over calls.',
      { label: 'Timezone', value: 'Europe/Vienna' },
    ]),
    decisions_json: JSON.stringify([]),
    action_items_json: JSON.stringify([]),
    risks_json: JSON.stringify([]),
    opportunities_json: JSON.stringify([]),
    entity_refs_json: JSON.stringify([]),
    metadata_json: {
      active_topics: [],
      communication_stats: {},
      evidence_hash: 'evidence-hash',
      facts: [],
      generation_strategy: 'contact_rollup_v1',
      graph_connection_labels: [],
      high_confidence_affiliations: [],
      links_hash: 'links-hash',
      open_loop_topics: [],
      recurring_contexts: [],
      source_entity_id: contactId,
      source_entity_type: 'contact',
      source_fingerprint_version: '1',
      source_scope: 'contact',
      top_calendar_event_ids: [],
      top_cohort_ids: [],
      top_note_ids: [],
      top_task_ids: [],
      top_thread_ids: [],
      top_workstream_ids: [],
    },
    language: 'en',
    confidence_score: null,
    source_count: 4,
    generation_model_provider: 'google',
    generation_model_name: 'gemini-flash',
    generation_model_version: '1',
    generation_prompt_version: 'knowledge-v1',
    is_current: true,
    generated_at: generatedAt,
    stale_after: new Date(staleAfter),
  }
}

const projection = new AtomicUnitCompatibilityProjectionService(
  '0123456789abcdef0123456789abcdef',
  {
    now: () => generatedAt,
  }
).build({
  tenant_scope_hash: 'tenant-hash',
  record_type: 'contact_rollup',
  primary_entity_type: 'contact',
  primary_entity_id_hash: 'entity-hash',
  projection_contract_version: '1.0.0',
  selection_revision: 'selection-1',
  language: 'en',
  label_registry_version: '1.0.0',
  renderer_version: '1.0.0',
  model: { provider: 'google', name: 'gemini-flash', version: '1' },
  prompt_version: 'knowledge-v1',
  title: 'Contact rollup',
  availability: 'current',
  stale_after: staleAfter,
  coverage: { status: 'partial', limitations: ['Selection capped at 64 units.'] },
  omissions: { count: 2, reasons: ['selection_cap'], continuation_ref: null },
  selected_units: [
    {
      unit_id: unitId,
      semantic_fingerprint: 'semantic-1',
      source_set_hash: 'source-1',
      evidence_set_hash: 'evidence-1',
      source_origin: 'current_typed_evidence',
      source_current: true,
      label_key: 'contact.status',
      label_schema_version: '1',
      lifecycle_state: 'active',
      contradiction_group_id: null,
      section: 'status',
      rendered_value: 'Active correspondent.',
      stale_after: null,
    },
    {
      unit_id: '22222222-2222-4222-8222-222222222222',
      semantic_fingerprint: 'semantic-2',
      source_set_hash: 'source-2',
      evidence_set_hash: 'evidence-2',
      source_origin: 'current_typed_evidence',
      source_current: true,
      label_key: 'contact.fact',
      label_schema_version: '1',
      lifecycle_state: 'active',
      contradiction_group_id: null,
      section: 'fact',
      rendered_value: 'Prefers email over calls.',
      stale_after: null,
    },
  ],
  legacy_fallback_record_id: null,
})

/**
 * The row `KnowledgeRecordService.createOrReplaceCurrent` inserts for a writer input
 * (`KnowledgeRecordService.ts:209-250`), so the writer output reaches the mapper exactly as the
 * database would hand it back.
 */
function toDatabaseRow(input: KnowledgeRecordUpsertInput, evidenceCount: number) {
  return {
    id: '9f2f2b3a-1c65-4a0e-9c7c-6f6c2a6f9a22',
    tenant_id: input.tenantId,
    record_type: input.recordType,
    generation_mode: input.generationMode,
    primary_entity_type: input.primaryEntityType ?? null,
    primary_entity_id: input.primaryEntityId ?? null,
    title: input.title || null,
    summary_short: input.summaryShort || null,
    summary_long: input.summaryLong || null,
    status_text: input.statusText || null,
    facts_json: JSON.stringify(input.facts || []),
    decisions_json: JSON.stringify(input.decisions || []),
    action_items_json: JSON.stringify(input.actionItems || []),
    risks_json: JSON.stringify(input.risks || []),
    opportunities_json: JSON.stringify(input.opportunities || []),
    entity_refs_json: JSON.stringify(input.entityRefs || []),
    metadata_json: input.metadata || {},
    language: input.language || null,
    confidence_score: input.confidenceScore ?? null,
    source_count: input.sourceCount ?? evidenceCount,
    generation_model_provider: input.generationModelProvider || null,
    generation_model_name: input.generationModelName || null,
    generation_model_version: input.generationModelVersion || null,
    generation_prompt_version: input.generationPromptVersion || null,
    is_current: true,
    generated_at: generatedAt,
    stale_after: input.staleAfter || null,
  }
}

async function unitGeneratedRow() {
  const createOrReplaceCurrent = vi.fn().mockResolvedValue({ id: 'record-1' })
  const evidence = [
    {
      sourceEntityType: 'email_message',
      sourceEntityId: '66666666-6666-4666-8666-666666666666',
      evidenceRole: 'supporting' as const,
      sourceHash: 'source-hash',
      snippetPreview: null,
    },
  ]
  await new AtomicUnitPersistedCompatibilityWriter(
    {
      loadCurrent: async () => ({
        projectionRowId: '55555555-5555-4555-8555-555555555555',
        projection,
        includedUnitIds: projection.lineage.included_unit_ids,
        writerDecisionId: '44444444-4444-4444-8444-444444444444',
        writerDecisionRevision: 'legacy-baseline-1',
        links: [],
        evidence,
      }),
    },
    { createOrReplaceCurrent }
  ).write({
    tenantId,
    objectFamily: 'contact',
    recordType: 'contact_rollup',
    primaryEntityId: contactId,
    capabilityId: 'atomic-units.compatibility.contact',
    capabilityVersion: '1.0.0',
    expectedDecisionId: '44444444-4444-4444-8444-444444444444',
    expectedDecisionRevision: 'legacy-baseline-1',
  })
  const call = createOrReplaceCurrent.mock.calls[0]?.[0] as {
    record: KnowledgeRecordUpsertInput
  }
  return toDatabaseRow(call.record, evidence.length)
}

describe('knowledge compatibility parity (legacy vs unit-generated contact_rollup)', () => {
  it('presents both records with the same consumer-visible key set and types', async () => {
    const legacy = presentKnowledgeRecord(legacyContactRollupRow())
    const unitGenerated = presentKnowledgeRecord(await unitGeneratedRow())

    for (const field of CONSUMER_VISIBLE_FIELDS) {
      const legacyValue = (legacy as Record<string, unknown>)[field]
      const unitValue = (unitGenerated as Record<string, unknown>)[field]
      expect({ field, present: field in legacy }).toEqual({ field, present: true })
      expect({ field, present: field in unitGenerated }).toEqual({ field, present: true })
      expect({ field, value: legacyValue === null || legacyValue === undefined }).toEqual({
        field,
        value: false,
      })
      expect({ field, value: unitValue === null || unitValue === undefined }).toEqual({
        field,
        value: false,
      })
      expect({ field, type: typeof unitValue }).toEqual({ field, type: typeof legacyValue })
    }
    expect(unitGenerated.record_type).toBe(legacy.record_type)
    expect(unitGenerated.primary_entity_type).toBe(legacy.primary_entity_type)
    expect(unitGenerated.generation_mode).toBe(legacy.generation_mode)
  })

  it('gives the retrieval ranker the same non-empty text projection for both records', async () => {
    // `KnowledgeRetrievalService` ranks on `to_tsvector(title || summary_short || summary_long)`
    // (`KnowledgeRetrievalService.ts:132,142`). The SQL itself needs a database; what a unit test
    // can prove is that the unit-generated record feeds that expression the same non-empty input a
    // legacy record does, so a promoted family cannot silently drop out of retrieval.
    const rankingInput = (record: Record<string, unknown>) =>
      [record.title, record.summary_short, record.summary_long]
        .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
        .join('\n')

    const legacy = rankingInput(presentKnowledgeRecord(legacyContactRollupRow()))
    const unitGenerated = rankingInput(presentKnowledgeRecord(await unitGeneratedRow()))

    expect(legacy.length).toBeGreaterThan(0)
    expect(unitGenerated.length).toBeGreaterThan(0)
    expect(unitGenerated).toContain('Contact rollup')
    expect(unitGenerated).toContain('Active correspondent.')
  })

  it('renders every item list as text, so no consumer can print [object Object]', async () => {
    const unitGenerated = presentKnowledgeRecord(await unitGeneratedRow())
    const legacy = presentKnowledgeRecord(legacyContactRollupRow())

    // Without the mapper's normalisation the unit-generated facts are objects: this is the
    // measurement that makes the normalisation necessary rather than cosmetic.
    const rawFacts = JSON.parse((await unitGeneratedRow()).facts_json) as unknown[]
    expect(rawFacts.map((item) => String(item))).toContain('[object Object]')

    for (const list of [
      unitGenerated.facts,
      unitGenerated.decisions,
      unitGenerated.action_items,
      unitGenerated.risks,
      unitGenerated.opportunities,
      legacy.facts,
    ]) {
      for (const item of list) {
        expect(typeof item).toBe('string')
        expect(String(item)).not.toBe('[object Object]')
      }
    }
    expect(unitGenerated.facts).toEqual(['contact.fact: Prefers email over calls.'])
    expect(legacy.facts).toEqual(['Prefers email over calls.', 'Timezone: Europe/Vienna'])
  })

  it('keeps the unit lineage a disclosure consumer needs and adds no legacy prose', async () => {
    const unitGenerated = presentKnowledgeRecord(await unitGeneratedRow())
    const metadata = unitGenerated.metadata_json as Record<string, unknown>

    expect(metadata.projection_origin).toBe('atomic_units')
    expect(metadata.included_unit_ids).toEqual([unitId, '22222222-2222-4222-8222-222222222222'])
    expect((metadata.omissions as { count: number }).count).toBe(2)
    expect(JSON.stringify(unitGenerated)).not.toContain('legacy_summary')
  })
})
