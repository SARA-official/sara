import { describe, expect, it, vi } from 'vitest'

import { presentKnowledgeRecord } from '../../routes/knowledge'
import {
  AtomicUnitCompatibilityProjectionService,
  type AtomicUnitCompatibilityProjection,
  type AtomicUnitCompatibilityProjectionUnit,
} from './AtomicUnitCompatibilityProjectionService'
import {
  AtomicUnitPersistedCompatibilityWriter,
  compatibilityProjectionRecordRow,
  type AtomicUnitCurrentProjection,
  type AtomicUnitCurrentProjectionProvider,
} from './AtomicUnitPersistedCompatibilityWriter'
import type { AtomicUnitProjectionWriterControl } from './AtomicUnitProjectionContracts'
import type { AtomicUnitProjectionWriterControlReader } from './AtomicUnitProjectionWriterControl'
import type { AtomicUnitKnowledgeCompatibilityWriteRequest } from './AtomicUnitKnowledgeCompatibilityWriter'
import type { KnowledgeRecordUpsertInput } from '../KnowledgeRecordService'
import {
  ATOMIC_UNIT_KNOWLEDGE_SHADOW_METRIC_EVENT,
  ATOMIC_UNIT_KNOWLEDGE_SHADOW_METRIC_SCHEMA,
  ATOMIC_UNIT_KNOWLEDGE_WRITER_CONTROL_TTL_MS,
  AtomicUnitKnowledgeConsumerDualReadService,
  AtomicUnitKnowledgeShadowMetricLogger,
  MemoizedAtomicUnitProjectionWriterControlReader,
  compareAtomicUnitKnowledgeRecords,
  type AtomicUnitKnowledgeComparedField,
  type AtomicUnitKnowledgeShadowMetric,
  type AtomicUnitKnowledgeShadowMetricStore,
} from './AtomicUnitKnowledgeConsumerDualReadService'

const tenantId = '00000000-0000-4000-8000-000000000001'
const contactId = '217d8c59-af35-4e42-945c-3f8fbfe2bb40'
const decisionId = '44444444-4444-4444-8444-444444444444'

function presented(overrides: Record<string, unknown> = {}) {
  return {
    id: '0f2f2b3a-1c65-4a0e-9c7c-6f6c2a6f9a11',
    record_type: 'contact_rollup',
    primary_entity_type: 'contact',
    primary_entity_id: contactId,
    title: 'Contact rollup',
    summary_short: 'Works with the team on the migration.',
    summary_long: 'Works with the team on the migration.\nPrefers email over calls.',
    status_text: 'Active correspondent.',
    facts: ['Prefers email over calls.'],
    decisions: [],
    action_items: [],
    risks: [],
    opportunities: [],
    ...overrides,
  }
}

function compare(
  legacy: Record<string, unknown>,
  atomic: Record<string, unknown> | null
): AtomicUnitKnowledgeShadowMetric {
  return compareAtomicUnitKnowledgeRecords({
    consumer: 'knowledge.entity',
    tenant_id: tenantId,
    object_family: 'contact',
    primary_entity_id: contactId,
    legacy,
    atomic,
    atomic_projection_id: atomic ? 'projection-1' : null,
    atomic_status: atomic ? 'present' : 'absent',
    atomic_reason_code: atomic ? null : 'NO_CURRENT_COMPATIBILITY_PROJECTION',
    writer_control_stage: 'shadow',
    writer_control_version: 5,
  })
}

function fieldOf(metric: AtomicUnitKnowledgeShadowMetric, field: AtomicUnitKnowledgeComparedField) {
  const diff = metric.fields.find((entry) => entry.field === field)
  if (!diff) throw new Error(`no diff for ${field}`)
  return diff
}

function unit(
  overrides: Partial<AtomicUnitCompatibilityProjectionUnit> & {
    unit_id: string
    section: AtomicUnitCompatibilityProjectionUnit['section']
    label_key: string
    rendered_value: string
  }
): AtomicUnitCompatibilityProjectionUnit {
  return {
    semantic_fingerprint: `semantic-${overrides.unit_id}`,
    source_set_hash: `source-${overrides.unit_id}`,
    evidence_set_hash: `evidence-${overrides.unit_id}`,
    source_origin: 'current_typed_evidence',
    source_current: true,
    label_schema_version: '1',
    lifecycle_state: 'active',
    contradiction_group_id: null,
    stale_after: null,
    ...overrides,
  }
}

function buildProjection(
  overrides: {
    recordType?: string
    title?: string
    status?: string
    fact?: string
  } = {}
): AtomicUnitCompatibilityProjection {
  return new AtomicUnitCompatibilityProjectionService('0123456789abcdef0123456789abcdef', {
    now: () => new Date('2026-09-07T10:00:00.000Z'),
  }).build({
    tenant_scope_hash: 'tenant-hash',
    record_type: overrides.recordType ?? 'contact_rollup',
    primary_entity_type: 'contact',
    primary_entity_id_hash: 'entity-hash',
    projection_contract_version: '1.0.0',
    selection_revision: 'selection-1',
    language: 'en',
    label_registry_version: '1.0.0',
    renderer_version: '1.0.0',
    model: { provider: 'google', name: 'gemini-flash', version: '1' },
    prompt_version: 'knowledge-v1',
    title: overrides.title ?? 'Contact rollup',
    availability: 'current',
    stale_after: null,
    coverage: { status: 'complete', limitations: [] },
    omissions: { count: 0, reasons: [], continuation_ref: null },
    selected_units: [
      unit({
        unit_id: '11111111-1111-4111-8111-111111111111',
        section: 'status',
        label_key: 'contact.status',
        rendered_value: overrides.status ?? 'Active correspondent.',
      }),
      unit({
        unit_id: '22222222-2222-4222-8222-222222222222',
        section: 'fact',
        label_key: 'contact.fact',
        rendered_value: overrides.fact ?? 'Prefers email over calls.',
      }),
    ],
    legacy_fallback_record_id: null,
  })
}

function currentProjection(
  projection: AtomicUnitCompatibilityProjection
): AtomicUnitCurrentProjection {
  return {
    projectionRowId: '55555555-5555-4555-8555-555555555555',
    projection,
    includedUnitIds: projection.lineage.included_unit_ids,
    writerDecisionId: decisionId,
    writerDecisionRevision: '7',
    links: [],
    evidence: [],
  }
}

function control(
  stage: AtomicUnitProjectionWriterControl['stage']
): AtomicUnitProjectionWriterControl {
  return {
    objectFamily: 'contact',
    capabilityId: 'atomic-units.compatibility.contact',
    capabilityVersion: '1.0.0',
    stage,
    decisionId,
    decisionRevision: '7',
    controlVersion: 4,
  }
}

function controls(stage: AtomicUnitProjectionWriterControl['stage'] | Error) {
  const getControl = vi.fn(async (_tenantId: string, _objectFamily: string) => {
    if (stage instanceof Error) throw stage
    return control(stage)
  })
  const reader: AtomicUnitProjectionWriterControlReader = { getControl }
  return { reader, getControl }
}

function projections(current: AtomicUnitCurrentProjection | null | Error) {
  const loadCurrent = vi.fn(async (_request: AtomicUnitKnowledgeCompatibilityWriteRequest) => {
    if (current instanceof Error) throw current
    return current
  })
  const provider: AtomicUnitCurrentProjectionProvider = { loadCurrent }
  return { provider, loadCurrent }
}

function metricStore(behaviour: 'ok' | Error = 'ok') {
  const persisted: AtomicUnitKnowledgeShadowMetric[] = []
  const persist = vi.fn(async (metric: Readonly<AtomicUnitKnowledgeShadowMetric>) => {
    if (behaviour instanceof Error) throw behaviour
    persisted.push(metric as AtomicUnitKnowledgeShadowMetric)
  })
  const store: AtomicUnitKnowledgeShadowMetricStore = { persist }
  return { store, persisted, persist }
}

function service(
  stage: AtomicUnitProjectionWriterControl['stage'] | Error,
  current: AtomicUnitCurrentProjection | null | Error,
  storeBehaviour: 'ok' | Error = 'ok'
) {
  const controlReader = controls(stage)
  const projectionReader = projections(current)
  const metrics = metricStore(storeBehaviour)
  const dualRead = new AtomicUnitKnowledgeConsumerDualReadService(
    controlReader.reader,
    projectionReader.provider,
    metrics.store,
    presentKnowledgeRecord
  )
  return {
    dualRead,
    controlReader: controlReader.getControl,
    projectionReader: projectionReader.loadCurrent,
    metrics,
  }
}

function observeContact(
  dualRead: AtomicUnitKnowledgeConsumerDualReadService,
  legacy = presented()
) {
  return dualRead.observe({
    consumer: 'knowledge.entity',
    tenant_id: tenantId,
    object_family: 'contact',
    primary_entity_id: contactId,
    legacy_record: legacy,
  })
}

describe('AU6 knowledge consumer comparator classifications', () => {
  it('classifies an identical field as match and not as a conflict', () => {
    const metric = compare(presented(), presented())

    expect(fieldOf(metric, 'title').diff_class).toBe('match')
    expect(fieldOf(metric, 'facts').diff_class).toBe('match')
    expect(metric.match_count).toBe(9)
    expect(metric.value_conflict_count).toBe(0)
    expect(metric.legacy_only_count).toBe(0)
    expect(metric.atomic_only_count).toBe(0)
  })

  it('classifies a field only the legacy record has as legacy_only, never as value_conflict', () => {
    const metric = compare(presented(), presented({ status_text: null, facts: [] }))

    expect(fieldOf(metric, 'status_text').diff_class).toBe('legacy_only')
    expect(fieldOf(metric, 'facts').diff_class).toBe('legacy_only')
    expect(fieldOf(metric, 'facts').legacy_item_count).toBe(1)
    expect(fieldOf(metric, 'facts').atomic_item_count).toBe(0)
    expect(metric.legacy_only_count).toBe(2)
    expect(metric.value_conflict_count).toBe(0)
    expect(metric.atomic_only_count).toBe(0)
  })

  it('classifies a field only the atomic record has as atomic_only, never as legacy_only', () => {
    const metric = compare(presented({ status_text: null, risks: [] }), presented({ risks: ['A'] }))

    expect(fieldOf(metric, 'status_text').diff_class).toBe('atomic_only')
    expect(fieldOf(metric, 'risks').diff_class).toBe('atomic_only')
    expect(metric.atomic_only_count).toBe(2)
    expect(metric.legacy_only_count).toBe(0)
    expect(metric.value_conflict_count).toBe(0)
  })

  it('classifies two different present values as value_conflict, never as match', () => {
    const metric = compare(
      presented(),
      presented({ title: 'Contact summary', facts: ['Prefers calls over email.'] })
    )

    expect(fieldOf(metric, 'title').diff_class).toBe('value_conflict')
    expect(fieldOf(metric, 'facts').diff_class).toBe('value_conflict')
    expect(fieldOf(metric, 'facts').matched_item_count).toBe(0)
    expect(fieldOf(metric, 'facts').legacy_only_item_count).toBe(1)
    expect(fieldOf(metric, 'facts').atomic_only_item_count).toBe(1)
    expect(metric.value_conflict_count).toBe(2)
    expect(metric.match_count).toBe(7)
  })

  it('separates a reordered list from a changed list through the item counts', () => {
    const metric = compare(presented({ facts: ['A', 'B'] }), presented({ facts: ['B', 'A'] }))
    const facts = fieldOf(metric, 'facts')

    expect(facts.diff_class).toBe('value_conflict')
    expect(facts.matched_item_count).toBe(2)
    expect(facts.legacy_only_item_count).toBe(0)
    expect(facts.atomic_only_item_count).toBe(0)
  })

  it('treats a field empty on both sides as a match, not as an absence on either side', () => {
    const metric = compare(presented({ risks: [] }), presented({ risks: [] }))

    expect(fieldOf(metric, 'risks').diff_class).toBe('match')
    expect(fieldOf(metric, 'risks').legacy_present).toBe(false)
    expect(fieldOf(metric, 'risks').atomic_present).toBe(false)
  })

  it('carries hashes and never raw record content', () => {
    const metric = compare(presented(), presented())
    const serialized = JSON.stringify(metric)

    expect(serialized).not.toContain('Prefers email over calls.')
    expect(serialized).not.toContain('Active correspondent.')
    expect(serialized).not.toContain(contactId)
    expect(fieldOf(metric, 'title').legacy_value_hash).toMatch(/^[a-f0-9]{64}$/)
  })

  it('reports every populated legacy field as legacy_only when the atomic side is absent', () => {
    const metric = compare(presented(), null)

    expect(metric.atomic_status).toBe('absent')
    expect(metric.atomic_reason_code).toBe('NO_CURRENT_COMPATIBILITY_PROJECTION')
    expect(fieldOf(metric, 'title').diff_class).toBe('legacy_only')
    expect(metric.legacy_only_count).toBe(5)
    expect(metric.match_count).toBe(4)
  })
})

describe('AU6 knowledge consumer shadow gate', () => {
  it('does not read a projection or record a metric at legacy_primary', async () => {
    const { dualRead, controlReader, projectionReader, metrics } = service(
      'legacy_primary',
      currentProjection(buildProjection())
    )

    const outcome = await observeContact(dualRead)

    expect(outcome).toEqual({
      shadow_executed: false,
      stage: 'legacy_primary',
      skipped_reason: 'STAGE_NOT_SHADOW',
      metric: null,
      metric_error: null,
    })
    expect(controlReader).toHaveBeenCalledTimes(1)
    expect(projectionReader).not.toHaveBeenCalled()
    expect(metrics.persist).not.toHaveBeenCalled()
  })

  it('does not run at compatibility_primary either — this slice only observes shadow', async () => {
    const { dualRead, projectionReader, metrics } = service(
      'compatibility_primary',
      currentProjection(buildProjection())
    )

    const outcome = await observeContact(dualRead)

    expect(outcome.shadow_executed).toBe(false)
    expect(outcome.skipped_reason).toBe('STAGE_NOT_SHADOW')
    expect(projectionReader).not.toHaveBeenCalled()
    expect(metrics.persist).not.toHaveBeenCalled()
  })

  it('issues no writer-control read at all for a family outside the slice', async () => {
    const { dualRead, controlReader, projectionReader, metrics } = service(
      'shadow',
      currentProjection(buildProjection())
    )

    const outcome = await dualRead.observe({
      consumer: 'knowledge.entity',
      tenant_id: tenantId,
      object_family: 'initiative',
      primary_entity_id: contactId,
      legacy_record: presented({ primary_entity_type: 'initiative' }),
    })

    expect(outcome.skipped_reason).toBe('OBJECT_FAMILY_OUT_OF_SCOPE')
    expect(controlReader).not.toHaveBeenCalled()
    expect(projectionReader).not.toHaveBeenCalled()
    expect(metrics.persist).not.toHaveBeenCalled()
  })

  it('skips when the writer control cannot be read, and does not throw', async () => {
    const { dualRead, projectionReader, metrics } = service(
      new Error('control unavailable'),
      currentProjection(buildProjection())
    )

    const outcome = await observeContact(dualRead)

    expect(outcome.skipped_reason).toBe('WRITER_CONTROL_UNAVAILABLE')
    expect(projectionReader).not.toHaveBeenCalled()
    expect(metrics.persist).not.toHaveBeenCalled()
  })

  it('compares at shadow, leaves the legacy record untouched, and reports the stage it saw', async () => {
    const { dualRead, metrics } = service('shadow', currentProjection(buildProjection()))
    const legacy = presented()
    const before = JSON.stringify(legacy)

    const outcome = await observeContact(dualRead, legacy)

    expect(outcome.shadow_executed).toBe(true)
    expect(outcome.stage).toBe('shadow')
    expect(JSON.stringify(legacy)).toBe(before)
    expect(metrics.persisted).toHaveLength(1)
    expect(metrics.persisted[0].writer_control_stage).toBe('shadow')
    expect(metrics.persisted[0].writer_control_version).toBe(4)
    expect(metrics.persisted[0].atomic_status).toBe('present')
    expect(metrics.persisted[0].atomic_record_type).toBe('contact_rollup')
  })

  it('records a comparison against nothing when no compatibility head exists', async () => {
    const { dualRead, metrics } = service('shadow', null)

    const outcome = await observeContact(dualRead)

    expect(outcome.shadow_executed).toBe(true)
    expect(metrics.persisted[0].atomic_status).toBe('absent')
    expect(metrics.persisted[0].atomic_reason_code).toBe('NO_CURRENT_COMPATIBILITY_PROJECTION')
    expect(metrics.persisted[0].legacy_only_count).toBeGreaterThan(0)
  })

  it('does not compare a head of a different record type', async () => {
    const { dualRead, metrics } = service(
      'shadow',
      currentProjection(buildProjection({ recordType: 'contact_latest_status' }))
    )

    await observeContact(dualRead)

    expect(metrics.persisted[0].atomic_status).toBe('absent')
    expect(metrics.persisted[0].atomic_reason_code).toBe('COMPATIBILITY_RECORD_TYPE_MISMATCH')
  })

  it('records a failed atomic read instead of swallowing it', async () => {
    const { dualRead, metrics } = service('shadow', new Error('projection read exploded'))

    const outcome = await observeContact(dualRead)

    expect(outcome.shadow_executed).toBe(true)
    expect(metrics.persisted[0].atomic_status).toBe('failed')
    expect(metrics.persisted[0].field_count).toBe(0)
  })

  it('reports a sink failure rather than throwing into the caller', async () => {
    const { dualRead } = service(
      'shadow',
      currentProjection(buildProjection()),
      new Error('sink is down')
    )

    const outcome = await observeContact(dualRead)

    expect(outcome.shadow_executed).toBe(true)
    expect(outcome.metric_error).toBe('sink is down')
  })

  it('flags a legacy value the compatibility projection would change', async () => {
    const { dualRead, metrics } = service(
      'shadow',
      currentProjection(buildProjection({ status: 'Dormant correspondent.' }))
    )

    await observeContact(dualRead)

    const statusText = metrics.persisted[0].fields.find((field) => field.field === 'status_text')
    expect(statusText?.diff_class).toBe('value_conflict')
  })
})

describe('AU6 knowledge consumer shadow sink', () => {
  it('emits one readable structured line under a stable event name', async () => {
    const info = vi.fn()
    const metric = compare(presented(), presented())

    await new AtomicUnitKnowledgeShadowMetricLogger({ info }).persist(metric)

    expect(info).toHaveBeenCalledTimes(1)
    const [fields, message] = info.mock.calls[0]
    expect(fields.event).toBe(ATOMIC_UNIT_KNOWLEDGE_SHADOW_METRIC_EVENT)
    expect(fields.event).toBe('atomic_unit_knowledge_shadow_diff')
    expect(fields.schema).toBe(ATOMIC_UNIT_KNOWLEDGE_SHADOW_METRIC_SCHEMA)
    expect(fields.match_count).toBe(9)
    expect(fields.writer_control_stage).toBe('shadow')
    expect(message).toBe('Atomic Unit knowledge shadow diff')
  })
})

describe('AU6 compatibility record fields stay the writer’s own fields', () => {
  it('builds the comparison side from the exact fields the writer would persist', async () => {
    const projection = buildProjection()
    const createOrReplaceCurrent = vi.fn().mockResolvedValue({ id: 'record-1' })
    await new AtomicUnitPersistedCompatibilityWriter(
      { loadCurrent: async () => currentProjection(projection) },
      { createOrReplaceCurrent }
    ).write({
      tenantId,
      objectFamily: 'contact',
      recordType: 'contact_rollup',
      primaryEntityId: contactId,
      capabilityId: 'atomic-units.compatibility.contact',
      capabilityVersion: '1.0.0',
      expectedDecisionId: decisionId,
      expectedDecisionRevision: '7',
    })
    const written = (
      createOrReplaceCurrent.mock.calls[0]?.[0] as { record: KnowledgeRecordUpsertInput }
    ).record
    const row = compatibilityProjectionRecordRow(projection)

    expect(row.record_type).toBe(written.recordType)
    expect(row.title).toBe(written.title)
    expect(row.summary_short).toBe(written.summaryShort)
    expect(row.summary_long).toBe(written.summaryLong)
    expect(row.status_text).toBe(written.statusText)
    expect(row.facts_json).toEqual(written.facts)
    expect(row.decisions_json).toEqual(written.decisions)
    expect(row.action_items_json).toEqual(written.actionItems)
    expect(row.risks_json).toEqual(written.risks)
    expect(row.opportunities_json).toEqual(written.opportunities)
  })

  it('collapses a {label, value} item exactly as the two routes present it', () => {
    const row = compatibilityProjectionRecordRow(buildProjection())
    const mapped = presentKnowledgeRecord(row as unknown as Record<string, unknown>)

    expect(mapped.facts).toEqual(['contact.fact: Prefers email over calls.'])
  })
})

describe('AU6 writer-control memo on the read path', () => {
  function memo(ttlMs = ATOMIC_UNIT_KNOWLEDGE_WRITER_CONTROL_TTL_MS) {
    let clock = 1_000
    const stage = { current: 'legacy_primary' as AtomicUnitProjectionWriterControl['stage'] }
    const getControl = vi.fn(async (_tenantId: string, _objectFamily: string) =>
      control(stage.current)
    )
    const reader = new MemoizedAtomicUnitProjectionWriterControlReader(
      { getControl },
      ttlMs,
      () => clock
    )
    return {
      reader,
      getControl,
      stage,
      advance: (ms: number) => {
        clock += ms
      },
    }
  }

  it('asks once for a burst of reads of the same tenant and family', async () => {
    const { reader, getControl } = memo()

    for (let i = 0; i < 5; i += 1) await reader.getControl(tenantId, 'contact')

    expect(getControl).toHaveBeenCalledTimes(1)
  })

  it('expires, so a stage flip is visible to the next request after the window', async () => {
    const { reader, getControl, stage, advance } = memo()

    expect((await reader.getControl(tenantId, 'contact'))?.stage).toBe('legacy_primary')
    stage.current = 'shadow'
    advance(ATOMIC_UNIT_KNOWLEDGE_WRITER_CONTROL_TTL_MS - 1)
    expect((await reader.getControl(tenantId, 'contact'))?.stage).toBe('legacy_primary')
    advance(2)
    expect((await reader.getControl(tenantId, 'contact'))?.stage).toBe('shadow')
    expect(getControl).toHaveBeenCalledTimes(2)
  })

  it('keeps the window short enough that a live stage flip cannot look like a no-op', () => {
    expect(ATOMIC_UNIT_KNOWLEDGE_WRITER_CONTROL_TTL_MS).toBeLessThanOrEqual(9_000)
  })

  it('does not let one tenant or family answer for another', async () => {
    const { reader, getControl } = memo()

    await reader.getControl(tenantId, 'contact')
    await reader.getControl(tenantId, 'initiative')
    await reader.getControl('00000000-0000-4000-8000-000000000002', 'contact')

    expect(getControl).toHaveBeenCalledTimes(3)
  })

  it('never remembers a throw — an unreadable control is retried, not cached', async () => {
    let attempts = 0
    const getControl = vi.fn(async (_tenantId: string, _objectFamily: string) => {
      attempts += 1
      if (attempts === 1) throw new Error('control unavailable')
      return control('shadow')
    })
    const reader = new MemoizedAtomicUnitProjectionWriterControlReader({ getControl }, 60_000)

    await expect(reader.getControl(tenantId, 'contact')).rejects.toThrow('control unavailable')
    expect((await reader.getControl(tenantId, 'contact'))?.stage).toBe('shadow')
  })

  it('serves the whole comparison path from one control read per window', async () => {
    const { reader, getControl } = memo()
    const projectionReader = projections(null)
    const metrics = metricStore()
    const dualRead = new AtomicUnitKnowledgeConsumerDualReadService(
      reader,
      projectionReader.provider,
      metrics.store,
      presentKnowledgeRecord
    )
    getControl.mockImplementation(async () => control('shadow'))

    await observeContact(dualRead)
    await observeContact(dualRead)
    await observeContact(dualRead)

    expect(getControl).toHaveBeenCalledTimes(1)
    expect(metrics.persisted).toHaveLength(3)
  })
})
