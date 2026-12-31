import { describe, expect, it } from 'vitest'
import {
  type CompiledQuery,
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from 'kysely'

import { atomicContextResponseSchema } from './AtomicContextService'
import type { Database } from '../../config/database'
import type { InitiativeCanonicalSnapshot } from './InitiativeVirtualUnitMapping'
import {
  INITIATIVE_WIKI_VIRTUAL_UNIT_PROVIDER_KEY,
  KyselyInitiativeCanonicalSnapshotReader,
  InitiativeWikiVirtualUnitProvider,
  uuidFromDigest,
  type InitiativeCanonicalSnapshotReader,
} from './InitiativeWikiVirtualUnitProvider'

const TENANT_ID = '00000000-0000-4000-8000-000000000001'
const INITIATIVE_ID = '34f7676a-1336-42a6-937e-8f3862c6383d'
const OBJECT_REF_ID = '93ccab3a-9cba-4497-91d6-cab665f1da4c'
const OWNER_ID = '5f1a3a2e-2b6c-4d5e-8f90-1a2b3c4d5e6f'
const GOAL_ID = '9e8d7c6b-5a4f-4e3d-8c2b-1a0f9e8d7c6b'

const objectRef = (overrides: Record<string, unknown> = {}) => ({
  id: OBJECT_REF_ID,
  object_type: 'initiative',
  object_id: INITIATIVE_ID,
  source_hash: 'c'.repeat(64),
  source_version: 1,
  visibility_scope: 'tenant',
  no_ai_usage: false,
  deleted_at: null,
  updated_at: new Date('2026-09-01T10:00:00Z'),
  ...overrides,
})

function recordingDb(responses: Array<{ rows: unknown[] }> = []) {
  const queries: CompiledQuery[] = []
  const queue = [...responses]
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        queries.push(query)
        return queue.shift() ?? { rows: [] }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('streaming is not used by the initiative snapshot read')
      },
    }) as never
  return {
    db: new Kysely<Database>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (instance) => new PostgresIntrospector(instance),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    }),
    queries,
  }
}

const SPEC_LABELS = [
  'initiative.name',
  'initiative.code',
  'initiative.definition',
  'initiative.current_status',
  'initiative.type',
  'initiative.owner',
  'initiative.lead_agent',
  'initiative.start_date',
  'initiative.target_date',
  'initiative.budget_planned',
  'initiative.risk_level',
  'initiative.priority',
  'initiative.goal',
  'initiative.deliverable',
  'initiative.stakeholder',
  'initiative.dependency',
]

function fullSnapshot(
  overrides: Partial<InitiativeCanonicalSnapshot> = {}
): InitiativeCanonicalSnapshot {
  return {
    tenant_id: TENANT_ID,
    initiative_id: INITIATIVE_ID,
    name: 'SARA Soft-Launch',
    status: 'active',
    owner: { tenant_id: TENANT_ID, object_type: 'contact', object_id: OWNER_ID },
    owner_display_name: 'Nora Sonntag',
    code: 'SL-1',
    definition: 'Bring SARA to the first two testers.',
    type: 'product',
    lead_agent: { agent_id: 'agent-1', display_name: 'SARA' },
    start_date: '2026-07-01',
    target_date: '2026-12-31',
    budget_planned: 12000,
    risk_level: 'medium',
    priority: 1,
    goals: [{ id: GOAL_ID, title: 'Two active testers', status: 'active', end_date: '2026-10-31' }],
    deliverables: [{ id: 'd-1', title: 'Onboarding guide', status: 'in_progress' }],
    stakeholders: [{ person_id: OWNER_ID, display_name: 'Nora Sonntag', role: 'sponsor' }],
    dependencies: [
      { depends_on_initiative_id: 'i-2', name: 'Billing v1', dependency_type: 'requires' },
    ],
    source_version: '1756720800000',
    source_hash: 'b'.repeat(64),
    observed_at: '2026-09-01T10:00:00.000Z',
    current: true,
    visible: true,
    deleted: false,
    no_ai_usage: false,
    ...overrides,
  }
}

function reader(snapshot: InitiativeCanonicalSnapshot | null): InitiativeCanonicalSnapshotReader {
  return { read: async () => snapshot }
}

function readInput() {
  return {
    tenantId: TENANT_ID,
    userId: OWNER_ID,
    subject: { object_type: 'initiative', object_id: INITIATIVE_ID, object_ref_id: OBJECT_REF_ID },
  }
}

const contextUnitSchema = atomicContextResponseSchema.shape.units.element

describe('InitiativeWikiVirtualUnitProvider', () => {
  it('is keyed as the registry names it', () => {
    expect(new InitiativeWikiVirtualUnitProvider(reader(null)).provider_key).toBe(
      'virtual_unit.initiative.v1'
    )
    expect(INITIATIVE_WIKI_VIRTUAL_UNIT_PROVIDER_KEY).toBe('virtual_unit.initiative.v1')
  })

  it('supplies every spec field that has a canonical source, in the AU4 context-unit shape', async () => {
    const result = await new InitiativeWikiVirtualUnitProvider(reader(fullSnapshot())).read(
      readInput()
    )
    expect(result.units.map((unit) => unit.assertion.label_key)).toEqual(SPEC_LABELS)
    // Fields the spec names but no canonical table carries are absent by name, never silent.
    expect(result.absent).toEqual([
      { field: 'strategic_theme', reason: 'no_canonical_source' },
      { field: 'milestone', reason: 'no_canonical_source' },
    ])
    expect(result.limitations).toEqual([])
    for (const unit of result.units) {
      // The same zod contract the AU4 read enforces admits every synthetic unit: the wiki's
      // admission, budget and citation path cannot tell a virtual unit from a stored one.
      const parsed = contextUnitSchema.safeParse({ head: unit.head, assertion: unit.assertion })
      expect(parsed.success, JSON.stringify(parsed.success ? null : parsed.error.issues)).toBe(true)
      expect(unit.head?.exposure_state).toBe('active')
      expect(unit.contested).toBe(false)
      expect(unit.assertion.assessment.authority_class).toBe('canonical_source')
      expect(unit.assertion.assessment.confidence_kind).toBe('deterministic')
      expect(unit.assertion.lineage.origin_kind).toBe('virtual')
      expect(unit.assertion.lineage.origin_ref.startsWith('virtual_unit.initiative.v1:')).toBe(true)
    }
  })

  it('renders people by name and cites the child record a fact came from', async () => {
    const result = await new InitiativeWikiVirtualUnitProvider(reader(fullSnapshot())).read(
      readInput()
    )
    const byLabel = new Map(result.units.map((unit) => [unit.assertion.label_key, unit]))
    expect(byLabel.get('initiative.owner')?.assertion.value).toEqual({
      type: 'string',
      value: 'Nora Sonntag',
    })
    expect(byLabel.get('initiative.lead_agent')?.assertion.value).toEqual({
      type: 'string',
      value: 'SARA',
    })
    expect(byLabel.get('initiative.goal')?.assertion.value).toEqual({
      type: 'string',
      value: 'Two active testers (active, 2026-10-31)',
    })
    const goal = byLabel.get('initiative.goal')!.assertion.lineage.sources[0]!
    expect(goal).toMatchObject({
      object_ref_id: OBJECT_REF_ID,
      object_type: 'initiative_goal',
      object_id: GOAL_ID,
      source_version: '1756720800000',
    })
    expect(byLabel.get('initiative.stakeholder')?.assertion.lineage.sources[0]).toMatchObject({
      object_type: 'contact',
      object_id: OWNER_ID,
    })
    // Multi-current labels get one head each; single-current ones share the `current` slot.
    expect(byLabel.get('initiative.goal')?.head?.cardinality_key).toMatch(/^value:/)
    expect(byLabel.get('initiative.name')?.head?.cardinality_key).toBe('current')
  })

  it('is deterministic: the same snapshot yields the same ids and fingerprints, a changed value does not', async () => {
    const first = await new InitiativeWikiVirtualUnitProvider(reader(fullSnapshot())).read(
      readInput()
    )
    const second = await new InitiativeWikiVirtualUnitProvider(reader(fullSnapshot())).read(
      readInput()
    )
    expect(second).toEqual(first)
    const ids = new Set(first.units.map((unit) => unit.assertion.unit_id))
    expect(ids.size).toBe(first.units.length)
    const changed = await new InitiativeWikiVirtualUnitProvider(
      reader(fullSnapshot({ name: 'SARA Soft-Launch v2' }))
    ).read(readInput())
    expect(changed.units[0]!.assertion.unit_id).not.toBe(first.units[0]!.assertion.unit_id)
    expect(changed.units[1]!.assertion.unit_id).toBe(first.units[1]!.assertion.unit_id)
  })

  it('names what an empty initiative could not supply instead of returning a blank page', async () => {
    const result = await new InitiativeWikiVirtualUnitProvider(
      reader(
        fullSnapshot({
          owner: undefined,
          owner_display_name: undefined,
          code: undefined,
          definition: undefined,
          type: undefined,
          lead_agent: undefined,
          start_date: undefined,
          target_date: undefined,
          budget_planned: undefined,
          risk_level: undefined,
          priority: undefined,
          goals: [],
          deliverables: [],
          stakeholders: [],
          dependencies: [],
        })
      )
    ).read(readInput())
    expect(result.units.map((unit) => unit.assertion.label_key)).toEqual([
      'initiative.name',
      'initiative.current_status',
    ])
    expect(result.absent.map((entry) => entry.field)).toEqual([
      'code',
      'definition',
      'type',
      'owner_person_id',
      'lead_agent_id',
      'strategic_theme',
      'start_date',
      'target_date',
      'budget_planned',
      'risk_level',
      'priority',
      'goals',
      'milestone',
      'deliverables',
      'stakeholders',
      'dependencies',
    ])
    expect(result.absent.filter((entry) => entry.reason === 'field_empty')).toHaveLength(14)
  })

  it('reports a missing or archived record as a limitation with zero units', async () => {
    const missing = await new InitiativeWikiVirtualUnitProvider(reader(null)).read(readInput())
    expect(missing).toEqual({ units: [], absent: [], limitations: ['INITIATIVE_RECORD_NOT_FOUND'] })
    const archived = await new InitiativeWikiVirtualUnitProvider(
      reader(fullSnapshot({ status: 'archived', current: false }))
    ).read(readInput())
    expect(archived.units).toEqual([])
    expect(archived.limitations).toEqual(['CANONICAL_SOURCE_NOT_CURRENT_OR_VISIBLE'])
  })

  it.each([
    ['no-AI source', { no_ai_usage: true }],
    ['restricted audience', { visibility_scope: 'private' }],
  ])(
    'reads the admitted object_ref before initiative data and denies a %s',
    async (_name, policy) => {
      const denied = recordingDb([{ rows: [objectRef(policy)] }])
      const result = await new InitiativeWikiVirtualUnitProvider(
        new KyselyInitiativeCanonicalSnapshotReader(denied.db)
      ).read(readInput())

      expect(result.units).toEqual([])
      expect(denied.queries).toHaveLength(1)
      expect(denied.queries[0]!.sql).toContain('"object_ref"')
      expect(denied.queries.some((query) => query.sql.includes('"initiative"'))).toBe(false)
    }
  )

  it('reads canonical fields only after the real object_ref source policy admits the user', async () => {
    const initiative = {
      id: INITIATIVE_ID,
      tenant_id: TENANT_ID,
      name: 'SARA Soft-Launch',
      code: 'SL-1',
      definition: null,
      status: 'active',
      type: 'standard',
      lead_agent_id: null,
      start_date: null,
      target_date: null,
      budget_planned: null,
      risk_level: null,
      priority: null,
      updated_at: new Date('2026-09-01T10:00:00Z'),
      archived_at: null,
      owner_first_name: null,
      owner_last_name: null,
      lead_display_name: null,
      lead_name: null,
    }
    const allowed = recordingDb([
      { rows: [objectRef()] },
      { rows: [initiative] },
      { rows: [] },
      { rows: [] },
      { rows: [] },
      { rows: [] },
      { rows: [objectRef()] },
    ])
    const result = await new InitiativeWikiVirtualUnitProvider(
      new KyselyInitiativeCanonicalSnapshotReader(allowed.db)
    ).read(readInput())

    expect(result.units.map((unit) => unit.assertion.label_key)).toEqual([
      'initiative.name',
      'initiative.code',
      'initiative.current_status',
      'initiative.type',
    ])
    expect(allowed.queries.filter((query) => query.sql.includes('"object_ref"'))).toHaveLength(2)
    expect(allowed.queries.some((query) => query.sql.includes('"initiative"'))).toBe(true)
    expect(allowed.queries[0]!.sql).toContain('"visibility_scope"')
    expect(allowed.queries[0]!.sql).toContain('"no_ai_usage"')
  })

  it('fails closed when source policy changes during the canonical read', async () => {
    const initiative = {
      id: INITIATIVE_ID,
      tenant_id: TENANT_ID,
      name: 'SARA Soft-Launch',
      code: 'SL-1',
      definition: null,
      status: 'active',
      type: 'standard',
      lead_agent_id: null,
      start_date: null,
      target_date: null,
      budget_planned: null,
      risk_level: null,
      priority: null,
      updated_at: new Date('2026-09-01T10:00:00Z'),
      archived_at: null,
      owner_first_name: null,
      owner_last_name: null,
      lead_display_name: null,
      lead_name: null,
    }
    const changed = recordingDb([
      { rows: [objectRef()] },
      { rows: [initiative] },
      { rows: [] },
      { rows: [] },
      { rows: [] },
      { rows: [] },
      { rows: [objectRef({ no_ai_usage: true, source_version: 2 })] },
    ])

    const result = await new InitiativeWikiVirtualUnitProvider(
      new KyselyInitiativeCanonicalSnapshotReader(changed.db)
    ).read(readInput())

    expect(result.units).toEqual([])
    expect(result.limitations).toEqual(['INITIATIVE_RECORD_NOT_FOUND'])
    expect(changed.queries.filter((query) => query.sql.includes('"object_ref"'))).toHaveLength(2)
  })

  it('refuses a non-initiative subject', async () => {
    await expect(
      new InitiativeWikiVirtualUnitProvider(reader(fullSnapshot())).read({
        ...readInput(),
        subject: { object_type: 'contact', object_id: OWNER_ID, object_ref_id: OBJECT_REF_ID },
      })
    ).rejects.toThrow(/cannot be read for contact/)
  })

  it('shapes ids as RFC 4122 uuids from a digest', () => {
    expect(uuidFromDigest('f'.repeat(64))).toBe('ffffffff-ffff-5fff-8fff-ffffffffffff')
  })
})
