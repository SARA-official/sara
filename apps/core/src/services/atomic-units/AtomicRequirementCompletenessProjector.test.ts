import { describe, expect, it } from 'vitest'
import {
  AtomicRequirementCompletenessProjector,
  createAtomicRequirementCompletenessProjector,
  projectCompleteness,
  type CompletenessInputs,
  type CompletenessRequirementRecord,
} from './AtomicRequirementCompletenessProjector'
import { createRecordingKysely } from '../../tests/recording-kysely'
import { timeStepAwait, withStepTimings } from '../../ai-employees/canonical/runtime/stepTimings'

const HASH = 'a'.repeat(64)
const OTHER_HASH = 'b'.repeat(64)

function record(
  overrides: Partial<CompletenessRequirementRecord> = {}
): CompletenessRequirementRecord {
  return {
    requirementKey: 'atomic_units',
    state: 'satisfied',
    freshnessStatus: 'current',
    readinessStatus: 'ready',
    policyStatus: 'allowed',
    retryStatus: 'not_applicable',
    failureRetryable: null,
    sourceHash: HASH,
    sourceVersion: 3,
    ...overrides,
  }
}

function inputs(overrides: Partial<CompletenessInputs> = {}): CompletenessInputs {
  const records = [
    record({ requirementKey: 'text' }),
    record({ requirementKey: 'chunks' }),
    record({ requirementKey: 'embeddings' }),
    record({ requirementKey: 'atomic_units' }),
  ]
  return {
    currentSourceHash: HASH,
    requirements: { records, totalCount: records.length },
    candidateStatusCounts: { accepted: 2 },
    heads: { activeWithoutCurrentUnit: 0 },
    pendingOutboxEvents: 0,
    retrievalIndex: { status: 'ready', sourceHashMatches: true },
    retryableJobCount: 0,
    ...overrides,
  }
}

describe('projectCompleteness truth table', () => {
  it('answers complete only when all six conditions hold on a versioned, unbounded read', () => {
    const verdict = projectCompleteness(inputs())
    expect(verdict).toEqual({
      state: 'complete',
      conditions: {
        planned_segments_terminal: true,
        proposals_reconciled: true,
        current_head_publication_complete: true,
        representations_current: true,
        embedding_index_revision_match: true,
        no_retryable_required_work: true,
      },
      bounded: false,
      limitations: [],
    })
  })

  it('allows complete with zero valid proposals', () => {
    const verdict = projectCompleteness(inputs({ candidateStatusCounts: {} }))
    expect(verdict.state).toBe('complete')
    expect(verdict.conditions.proposals_reconciled).toBe(true)
  })

  it('allows complete without a retrieval index row (none required yet)', () => {
    const verdict = projectCompleteness(inputs({ retrievalIndex: null }))
    expect(verdict.state).toBe('complete')
  })

  it('never answers complete from a truncated requirement page', () => {
    const base = inputs()
    const verdict = projectCompleteness({
      ...base,
      requirements: { records: base.requirements.records, totalCount: 500 },
    })
    expect(verdict.bounded).toBe(true)
    expect(verdict.state).toBe('partial')
    expect(verdict.limitations).toContain('COMPLETENESS_READ_BOUNDED')
  })

  it('forces partial for legacy_unversioned rows even when every condition holds', () => {
    const base = inputs()
    const verdict = projectCompleteness({
      ...base,
      requirements: {
        records: [...base.requirements.records, record({ sourceVersion: null })],
        totalCount: base.requirements.records.length + 1,
      },
    })
    expect(verdict.state).toBe('partial')
    expect(verdict.limitations).toContain('LEGACY_UNVERSIONED_LINEAGE')
  })

  it('never answers complete when the current source identity is unknown', () => {
    const verdict = projectCompleteness(inputs({ currentSourceHash: null }))
    expect(verdict.state).toBe('partial')
    expect(verdict.limitations).toContain('SOURCE_IDENTITY_UNKNOWN')
  })

  it('reports unreconciled proposals as partial with the exact condition false', () => {
    const verdict = projectCompleteness(
      inputs({ candidateStatusCounts: { accepted: 1, pending: 1 } })
    )
    expect(verdict.state).toBe('partial')
    expect(verdict.conditions.proposals_reconciled).toBe(false)
    expect(verdict.limitations).toContain('PROPOSALS_UNRECONCILED')
  })

  it('reports incomplete head publication as partial', () => {
    expect(
      projectCompleteness(inputs({ heads: { activeWithoutCurrentUnit: 1 } })).limitations
    ).toContain('HEAD_PUBLICATION_INCOMPLETE')
    const verdict = projectCompleteness(inputs({ pendingOutboxEvents: 3 }))
    expect(verdict.state).toBe('partial')
    expect(verdict.conditions.current_head_publication_complete).toBe(false)
  })

  it('reports an index revision mismatch as partial', () => {
    const verdict = projectCompleteness(
      inputs({ retrievalIndex: { status: 'ready', sourceHashMatches: false } })
    )
    expect(verdict.state).toBe('partial')
    expect(verdict.conditions.embedding_index_revision_match).toBe(false)
    expect(verdict.limitations).toContain('EMBEDDING_INDEX_REVISION_MISMATCH')
  })

  it('classifies retryable work as retrying', () => {
    const verdict = projectCompleteness(inputs({ retryableJobCount: 2 }))
    expect(verdict.state).toBe('retrying')
    expect(verdict.conditions.no_retryable_required_work).toBe(false)
    expect(verdict.limitations).toContain('RETRYABLE_WORK_REMAINING')

    const base = inputs()
    const scheduled = projectCompleteness({
      ...base,
      requirements: {
        records: [
          ...base.requirements.records,
          record({ state: 'retry_scheduled', retryStatus: 'scheduled' }),
        ],
        totalCount: base.requirements.records.length + 1,
      },
    })
    expect(scheduled.state).toBe('retrying')
  })

  it('classifies a diverged or stale source as stale', () => {
    const base = inputs()
    const verdict = projectCompleteness({
      ...base,
      requirements: {
        records: [record({ requirementKey: 'chunks', sourceHash: OTHER_HASH })],
        totalCount: 1,
      },
    })
    expect(verdict.state).toBe('stale')
    expect(verdict.limitations).toContain('SOURCE_HASH_DIVERGED')
  })

  it('classifies policy and readiness blocks as blocked', () => {
    const base = inputs()
    const verdict = projectCompleteness({
      ...base,
      requirements: {
        records: [record({ state: 'blocked_policy', policyStatus: 'blocked_no_ai_usage' })],
        totalCount: 1,
      },
    })
    expect(verdict.state).toBe('blocked')
  })

  it('classifies a non-retryable permanent error as failed, beating every other signal', () => {
    const base = inputs()
    const verdict = projectCompleteness({
      ...base,
      retryableJobCount: 1,
      requirements: {
        records: [
          record({ state: 'permanent_error', failureRetryable: false }),
          record({ state: 'blocked_policy', policyStatus: 'blocked_policy' }),
        ],
        totalCount: 2,
      },
    })
    expect(verdict.state).toBe('failed')
  })

  it('classifies an all-cancelled requirement set as cancelled', () => {
    const base = inputs()
    const verdict = projectCompleteness({
      ...base,
      requirements: {
        records: [record({ state: 'cancelled' }), record({ state: 'tombstoned' })],
        totalCount: 2,
      },
    })
    expect(verdict.state).toBe('cancelled')
  })

  it('treats a retryable permanent error as remaining retryable work', () => {
    const base = inputs()
    const verdict = projectCompleteness({
      ...base,
      requirements: {
        records: [record({ state: 'permanent_error', failureRetryable: true })],
        totalCount: 1,
      },
    })
    expect(verdict.state).toBe('retrying')
    expect(verdict.conditions.no_retryable_required_work).toBe(false)
  })
})

describe('AtomicRequirementCompletenessProjector', () => {
  it('counts requirements in the page query and records all five reads under their caller', async () => {
    const rows = [[], [], [{ active_without_current_unit: '0' }], [], [{ count: '0' }]]
    const baseline = createRecordingKysely(index => rows[index] ?? [])
    const timed = createRecordingKysely(index => rows[index] ?? [])
    const input = { tenantId: 'tenant', objectRefId: 'subject', currentSourceHash: HASH }
    const expected = await createAtomicRequirementCompletenessProjector(baseline.db).projectObject(input)
    const metrics: Record<string, number> = {}
    const actual = await withStepTimings(metrics, () =>
      timeStepAwait('context.memory.preferences.atomic_context.completeness', () =>
        createAtomicRequirementCompletenessProjector(timed.db).projectObject(input)))
    expect(actual).toEqual(expected)
    expect(timed.queries).toEqual(baseline.queries)
    expect(timed.queries).toHaveLength(5)
    const pages = timed.queries.filter(q => q.sql.includes('prepared_object_requirement'))
    expect(pages).toHaveLength(1)
    expect(pages[0]!.sql).toContain('count(*) over ()')
    for (const stage of ['requirements', 'candidates', 'heads', 'retrieval_index', 'retryable_jobs']) {
      expect(metrics[`context.memory.preferences.atomic_context.completeness.${stage}_calls`]).toBe(1)
    }
    await baseline.db.destroy()
    await timed.db.destroy()
  })

  it('fails closed to unavailable when the repository read throws', async () => {
    const projector = new AtomicRequirementCompletenessProjector({
      readInputs: async () => {
        throw new Error('connection lost')
      },
    })
    const verdict = await projector.projectObject({
      tenantId: 'tenant',
      objectRefId: 'object',
      currentSourceHash: HASH,
    })
    expect(verdict.state).toBe('unavailable')
    expect(verdict.limitations).toEqual(['COMPLETENESS_UNAVAILABLE'])
    expect(Object.values(verdict.conditions).every((value) => value === false)).toBe(true)
  })

  it('delegates a successful read to the pure projection', async () => {
    const projector = new AtomicRequirementCompletenessProjector({
      readInputs: async () => inputs(),
    })
    await expect(
      projector.projectObject({ tenantId: 't', objectRefId: 'o', currentSourceHash: HASH })
    ).resolves.toMatchObject({ state: 'complete' })
  })
})

describe('caller-scoped candidate count batches', () => {
  const subjects = ['a', 'b', 'zero']
  function fixture(candidateRows: () => readonly {subject_object_ref_id:string;status:string;count:string}[]) {
    let recording: ReturnType<typeof createRecordingKysely>
    recording = createRecordingKysely(index => {
      const query = recording.queries[index]!
      if (query.sql.includes('public.atomic_unit_candidate')) {
        const ids = query.parameters[1] as string[]
        return candidateRows().filter(row => ids.includes(row.subject_object_ref_id))
      }
      if (query.sql.includes('active_without_current_unit')) return [{ active_without_current_unit: '0' }]
      if (query.sql.includes('prepared_object_requirement')) return []
      if (query.sql.includes('count(')) return [{count:'0'}]
      return []
    })
    return recording
  }
  const countQueries = (recording: ReturnType<typeof fixture>) => recording.queries.filter(q => q.sql.includes('public.atomic_unit_candidate'))
  const request = (objectRefId:string,tenantId='tenant') => ({tenantId,objectRefId,currentSourceHash:HASH})

  it('uses one tenant/array query for concurrent subjects and maps all statuses and zero counts exactly like individual reads', async () => {
    const rows = () => [{subject_object_ref_id:'a',status:'accepted',count:'2'},
      {subject_object_ref_id:'a',status:'pending',count:'1'},
      {subject_object_ref_id:'b',status:'needs_review',count:'3'}]
    const individual=fixture(rows), batched=fixture(rows)
    const before=createAtomicRequirementCompletenessProjector(individual.db)
    const after=createAtomicRequirementCompletenessProjector(batched.db)
    const expected=await Promise.all(subjects.map(id=>before.projectObject(request(id))))
    const scope={tenantId:'tenant',objectRefIds:[...subjects,'a']}
    const actual=await Promise.all(subjects.map(id=>after.projectObject(request(id),scope)))
    expect(actual).toEqual(expected)
    expect(actual.map(v=>v.conditions.proposals_reconciled)).toEqual([false,false,true])
    expect(countQueries(individual)).toHaveLength(3)
    expect(countQueries(batched)).toHaveLength(1)
    expect(countQueries(batched)[0]!.parameters).toEqual(['tenant',subjects])
    expect(countQueries(batched)[0]!.sql).toContain('subject_object_ref_id = ANY(')
    expect(countQueries(batched)[0]!.sql).toContain('GROUP BY subject_object_ref_id, status')
    await after.projectObject(request('zero'),scope)
    expect(countQueries(batched)).toHaveLength(1)
    await individual.db.destroy();await batched.db.destroy()
  })

  it('chunks all 1001 unique subjects into 500/500/1 without losing the last subject',async()=>{
    const ids=Array.from({length:1001},(_,i)=>`subject-${i}`)
    const recording=fixture(()=>[{subject_object_ref_id:ids[1000]!,status:'pending',count:'1'}])
    const projector=createAtomicRequirementCompletenessProjector(recording.db)
    const scope={tenantId:'tenant',objectRefIds:ids}
    await projector.projectObject(request(ids[0]!),scope)
    expect((await projector.projectObject(request(ids[1000]!),scope)).conditions.proposals_reconciled).toBe(false)
    const queries=countQueries(recording)
    expect(queries).toHaveLength(3)
    expect(queries.map(q=>(q.parameters[1] as string[]).length)).toEqual([500,500,1])
    expect(queries.flatMap(q=>q.parameters[1] as string[])).toEqual(ids)
    await recording.db.destroy()
  })

  it('never shares counts across tenants or fresh confirmation snapshots',async()=>{
    let pending=false
    const recording=fixture(()=>pending?[{subject_object_ref_id:'a',status:'pending',count:'1'}]:[])
    const projector=createAtomicRequirementCompletenessProjector(recording.db)
    const first={tenantId:'tenant',objectRefIds:['a']}
    expect((await projector.projectObject(request('a'),first)).conditions.proposals_reconciled).toBe(true)
    pending=true
    expect((await projector.projectObject(request('a'),{...first})).conditions.proposals_reconciled).toBe(false)
    await projector.projectObject(request('a','other-tenant'),first)
    expect(countQueries(recording).map(q=>q.parameters[0])).toEqual(['tenant','tenant','other-tenant'])
    await recording.db.destroy()
  })

  it('fails every subject closed when a batch query fails, and only a fresh batch retries',async()=>{
    let fail=true
    const recording=fixture(()=>{if(fail)throw new Error('read failed');return []})
    const projector=createAtomicRequirementCompletenessProjector(recording.db)
    const scope={tenantId:'tenant',objectRefIds:subjects}
    for(const id of subjects) expect((await projector.projectObject(request(id),scope)).state).toBe('unavailable')
    expect(countQueries(recording)).toHaveLength(1)
    fail=false
    expect((await projector.projectObject(request('a'),{...scope})).state).toBe('complete')
    expect(countQueries(recording)).toHaveLength(2)
    await recording.db.destroy()
  })
})
