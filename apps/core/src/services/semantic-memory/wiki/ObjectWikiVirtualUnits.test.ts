import { describe, expect, it } from 'vitest'

import type { AtomicContextResponse } from '../../atomic-units/AtomicContextService'
import type {
  AtomicUnitProjectionRecordPersistence,
  AtomicUnitProjectionRecordTransaction,
  ObjectProjectionRecordInput,
} from '../../atomic-units/AtomicUnitProjectionContracts'
import {
  InitiativeWikiVirtualUnitProvider,
  type InitiativeCanonicalSnapshotReader,
} from '../../atomic-units/InitiativeWikiVirtualUnitProvider'
import type { InitiativeCanonicalSnapshot } from '../../atomic-units/InitiativeVirtualUnitMapping'
import {
  buildObjectWikiInput,
  type ObjectWikiContextReadPort,
  type ObjectWikiReadInput,
} from './ObjectWikiInputAssembler'
import { initiativeWikiProjection } from './InitiativeWikiProjection'
import type { ObjectWikiSubject } from './ObjectWikiProjectionContracts'
import { KyselyObjectWikiProjectionPersistence } from './ObjectWikiProjectionPersistence'
import { renderObjectWikiContent } from './ObjectWikiRenderer'
import {
  formatCitationLabel,
  type ObjectWikiSourceCitationResolver,
} from './ObjectWikiSourceCitationResolver'
import {
  readObjectWikiContextWithVirtualUnits,
  type ObjectWikiVirtualUnitProvider,
} from './ObjectWikiVirtualUnits'

const TENANT = '00000000-0000-4000-8000-000000000001'
const USER = '10000000-0000-4000-8000-000000000002'
const INITIATIVE_ID = '34f7676a-1336-42a6-937e-8f3862c6383d'
const INITIATIVE_REF = '93ccab3a-9cba-4497-91d6-cab665f1da4c'
const CONTACT_ID = '40000000-0000-4000-8000-000000000001'
const CONTACT_REF = '50000000-0000-4000-8000-000000000001'

const initiativeSubject: ObjectWikiSubject = {
  object_type: 'initiative',
  object_id: INITIATIVE_ID,
  object_ref_id: INITIATIVE_REF,
  display_name: 'SARA Soft-Launch',
}
const initiativeInput: ObjectWikiReadInput = {
  tenantId: TENANT,
  userId: USER,
  objectType: 'initiative',
  objectId: INITIATIVE_ID,
  language: 'en',
}
const contactSubject: ObjectWikiSubject = {
  object_type: 'contact',
  object_id: CONTACT_ID,
  object_ref_id: CONTACT_REF,
  display_name: 'Nora Sonntag',
}
const contactInput: ObjectWikiReadInput = {
  ...initiativeInput,
  objectType: 'contact',
  objectId: CONTACT_ID,
}

/** An AU4 read that finds nothing stored — exactly what an initiative ref returns today. */
function emptyStoredRead(): {
  readonly contextRead: ObjectWikiContextReadPort
  readonly refs: string[]
} {
  const refs: string[] = []
  const empty = {
    schema: 'sara.atomic-context-result.v1',
    units: [],
    contradictions: [],
    limitations: [],
    coverage: { limitations: [], continuation_available: false },
    omissions: {
      policy_filtered_count: 0,
      missing_source_count: 0,
      lineage_bound_exceeded_count: 0,
      incomplete_head_count: 0,
      invalid_contradiction_count: 0,
      contract_rejected_count: 0,
    },
    continuation_ref: null,
  } as unknown as AtomicContextResponse
  return {
    refs,
    contextRead: {
      async execute(request) {
        refs.push(`${request.profile}:${request.object_ref_id}`)
        return { context: empty }
      },
    },
  }
}

function snapshot(): InitiativeCanonicalSnapshot {
  return {
    tenant_id: TENANT,
    initiative_id: INITIATIVE_ID,
    name: 'SARA Soft-Launch',
    status: 'active',
    owner_display_name: 'Nora Sonntag',
    owner: { tenant_id: TENANT, object_type: 'contact', object_id: CONTACT_ID },
    target_date: '2026-12-31',
    stakeholders: [{ person_id: CONTACT_ID, display_name: 'Nora Sonntag', role: 'sponsor' }],
    goals: [
      { id: '9e8d7c6b-5a4f-4e3d-8c2b-1a0f9e8d7c6b', title: 'Two active testers', status: 'active' },
    ],
    source_version: '1756720800000',
    source_hash: 'b'.repeat(64),
    observed_at: '2026-09-01T10:00:00.000Z',
    current: true,
    visible: true,
    deleted: false,
    no_ai_usage: false,
  }
}

function providers(
  reader: InitiativeCanonicalSnapshotReader
): ReadonlyMap<string, ObjectWikiVirtualUnitProvider> {
  const provider = new InitiativeWikiVirtualUnitProvider(reader)
  return new Map([[provider.provider_key, provider]])
}

/** Labels as the production resolver formats them when no title lookup answers. */
const citations: ObjectWikiSourceCitationResolver = {
  resolve: async ({ sources, language }) =>
    new Map(
      sources.map((source) => [
        source.source_ref,
        {
          source_ref: source.source_ref,
          object_type: source.object_type,
          label: formatCitationLabel({
            objectType: source.object_type,
            title: null,
            objectId: source.object_id,
            observedAt: source.observed_at,
            language,
          }),
          observed_at: source.observed_at,
          href: null,
        },
      ])
    ),
}

describe('readObjectWikiContextWithVirtualUnits', () => {
  it('feeds an initiative page from the provider and discloses the source', async () => {
    const { contextRead, refs } = emptyStoredRead()
    const context = await readObjectWikiContextWithVirtualUnits(
      { contextRead, virtualUnits: providers({ read: async () => snapshot() }) },
      initiativeInput,
      initiativeSubject
    )
    expect(refs).toContain(`current:${INITIATIVE_REF}`)
    expect(context.units.map((unit) => unit.assertion.label_key)).toEqual([
      'initiative.name',
      'initiative.current_status',
      'initiative.owner',
      'initiative.target_date',
      'initiative.goal',
      'initiative.stakeholder',
    ])
    expect(context.omitted).toEqual([])
    expect(context.virtual_sources).toEqual([
      {
        provider_key: 'virtual_unit.initiative.v1',
        object_type: 'initiative',
        status: 'read',
        unit_count: 6,
        absent: expect.arrayContaining([
          { field: 'code', reason: 'field_empty' },
          { field: 'strategic_theme', reason: 'no_canonical_source' },
        ]),
      },
    ])
  })

  it('leaves a contact page on the plain stored read: no provider call, no disclosure field', async () => {
    const { contextRead } = emptyStoredRead()
    let providerCalls = 0
    const context = await readObjectWikiContextWithVirtualUnits(
      {
        contextRead,
        virtualUnits: providers({
          read: async () => {
            providerCalls += 1
            return snapshot()
          },
        }),
      },
      contactInput,
      contactSubject
    )
    expect(providerCalls).toBe(0)
    expect(context.units).toEqual([])
    expect(context.virtual_sources).toBeUndefined()
    expect(context.omitted).toEqual([])
  })

  it('names a failed provider read as an omission and never fails the page', async () => {
    const { contextRead } = emptyStoredRead()
    const errors: string[] = []
    const context = await readObjectWikiContextWithVirtualUnits(
      {
        contextRead,
        virtualUnits: providers({
          read: async () => {
            throw new Error('relation "initiative" does not exist')
          },
        }),
        onVirtualUnitError: (error, providerKey) => errors.push(`${providerKey}:${String(error)}`),
      },
      initiativeInput,
      initiativeSubject
    )
    expect(context.units).toEqual([])
    expect(context.omitted).toEqual([
      {
        reason: 'virtual_units_unavailable',
        count: 1,
        thread_ids: [INITIATIVE_REF],
      },
    ])
    expect(context.virtual_sources).toEqual([
      {
        provider_key: 'virtual_unit.initiative.v1',
        object_type: 'initiative',
        status: 'unavailable',
        unit_count: 0,
        absent: [],
        reason: 'PROVIDER_READ_FAILED',
      },
    ])
    expect(errors).toEqual([
      'virtual_unit.initiative.v1:Error: relation "initiative" does not exist',
    ])
    // The page carries the omission, not the database error.
    expect(JSON.stringify(context)).not.toContain('does not exist')
  })

  it('names an enabled registration with no wired provider', async () => {
    const { contextRead } = emptyStoredRead()
    const context = await readObjectWikiContextWithVirtualUnits(
      { contextRead },
      initiativeInput,
      initiativeSubject
    )
    expect(context.omitted.map((omission) => omission.reason)).toEqual([
      'virtual_units_unavailable',
    ])
    expect(context.virtual_sources?.[0]).toMatchObject({
      status: 'unavailable',
      reason: 'PROVIDER_NOT_WIRED',
    })
  })

  it('takes the virtual units through the same admission, citation and render path as stored ones', async () => {
    const { contextRead } = emptyStoredRead()
    const context = await readObjectWikiContextWithVirtualUnits(
      { contextRead, virtualUnits: providers({ read: async () => snapshot() }) },
      initiativeInput,
      initiativeSubject
    )
    const wikiInput = await buildObjectWikiInput(
      citations,
      initiativeInput,
      initiativeSubject,
      initiativeWikiProjection,
      context
    )
    expect(wikiInput.units).toHaveLength(6)
    expect(wikiInput.virtual_sources).toEqual(context.virtual_sources)
    const goal = wikiInput.units.find((unit) => unit.label_key === 'initiative.goal')!
    expect(goal.sources.map((source) => source.object_type)).toEqual(['initiative_goal'])
    // The provider hands over the whole typed value, so the statement text is the plain value and
    // not its JSON encoding (a bare payload would render the name as "\"SARA Soft-Launch\"").
    const name = wikiInput.units.find((unit) => unit.label_key === 'initiative.name')!
    expect(name.value_text).toBe('SARA Soft-Launch')
    expect(goal.value_text).toBe('Two active testers (active)')
    const rendered = renderObjectWikiContent({
      input: wikiInput,
      validation: null,
      vocabulary: initiativeWikiProjection,
      now: new Date('2026-09-07T10:00:00.000Z'),
      fingerprint: 'ff'.repeat(32),
      generation: {
        state: 'deterministic',
        reason: 'WORKLOAD_DISABLED',
        model: null,
        prompt_version: null,
      },
    })
    expect(rendered.coverage.virtual_sources).toEqual(context.virtual_sources)
    expect(rendered.coverage.complete).toBe(true)
    expect(rendered.coverage.unit_count).toBe(6)
    expect(JSON.stringify(rendered)).not.toMatch(/virtual_unit\.initiative\.v1:/)
    expect(JSON.stringify(rendered.sections)).toContain('Two active testers')
    // Citation labels name the canonical record, never the provider key or a fingerprint.
    const labels = rendered.sections.flatMap((section) =>
      section.items.flatMap((item) => item.sources.map((citation) => citation.label))
    )
    expect(labels).toContain('Initiative goal · 9e8d7c6b · 1 Sept 2026 12:00')
    expect(labels).toContain('Contact · 40000000 · 1 Sept 2026 12:00')
    expect(labels.some((label) => /virtual_unit|[0-9a-f]{64}/.test(label))).toBe(false)
  })

  /**
   * Measured live on the first initiative run: `object_projection_unit` rejected every virtual
   * unit ("new row violates row-level security policy"), because its FK and insert policy both
   * require an `atomic_unit` row and a virtual unit never has one (Wave-1 §12.2). The page must
   * still be written; its lineage rows are of stored units only.
   */
  it('stores an initiative page without a lineage row for any virtual unit', async () => {
    const { contextRead } = emptyStoredRead()
    const context = await readObjectWikiContextWithVirtualUnits(
      { contextRead, virtualUnits: providers({ read: async () => snapshot() }) },
      initiativeInput,
      initiativeSubject
    )
    const wikiInput = await buildObjectWikiInput(
      citations,
      initiativeInput,
      initiativeSubject,
      initiativeWikiProjection,
      context
    )
    expect(wikiInput.units.every((unit) => unit.virtual === true)).toBe(true)
    const rendered = renderObjectWikiContent({
      input: wikiInput,
      validation: null,
      vocabulary: initiativeWikiProjection,
      now: new Date('2026-09-07T10:00:00.000Z'),
      fingerprint: 'ff'.repeat(32),
      generation: {
        state: 'deterministic',
        reason: 'WORKLOAD_DISABLED',
        model: null,
        prompt_version: null,
      },
    })

    const inserted: ObjectProjectionRecordInput[] = []
    const transaction = {
      async lockProjection() {},
      async lockProjectionHead() {
        return null
      },
      async findProjectionRecordByIdentity() {
        return null
      },
      async insertProjectionRecord(input: ObjectProjectionRecordInput) {
        inserted.push(input)
      },
      async commitProjectionHead() {
        return { status: 'committed' as const, headVersion: 1 }
      },
    } as unknown as AtomicUnitProjectionRecordTransaction
    const store = {
      recordTransaction: (work: (t: AtomicUnitProjectionRecordTransaction) => Promise<unknown>) =>
        work(transaction),
    } as unknown as AtomicUnitProjectionRecordPersistence

    const result = await new KyselyObjectWikiProjectionPersistence(store).commit({
      tenantId: TENANT,
      objectRefId: INITIATIVE_REF,
      language: 'en',
      headKeyHash: 'ab'.repeat(32),
      fingerprint: 'ff'.repeat(32),
      unitSetHash: wikiInput.unit_set_hash,
      decision: { id: 'decision-1', revision: 'rev-1' },
      content: { ...rendered, included_object_refs: [INITIATIVE_REF] },
      units: wikiInput.units,
      unitSections: new Map(),
      sensitivity: 'internal',
      labelRegistryVersion: '1',
    })
    expect(result.status).toBe('committed')
    expect(inserted).toHaveLength(1)
    expect(inserted[0]!.units).toEqual([])
    // The lineage JSON and the served content still carry every unit the page was written from.
    expect(inserted[0]!.sourceLineageJson).toHaveLength(6)
    expect(inserted[0]!.coverageJson).toMatchObject({ unit_count: 6 })
  })
})
