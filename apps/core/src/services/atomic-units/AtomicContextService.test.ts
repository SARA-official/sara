import { createKyselySemanticSourceAdmissionReadRepository } from '../semantic-memory/admission/KyselySemanticSourceAdmissionReadRepository'
import { withRegisteredReadSnapshot } from './snapshotReadOnce'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { describe, expect, it, vi } from 'vitest'
import { timeStepAwait, withStepTimings } from '../../ai-employees/canonical/runtime/stepTimings'
import {
  AtomicContextService,
  EMAIL_UNITS_NO_ACTIVE_MAILBOX,
  EMAIL_UNITS_OUTSIDE_ACTOR_MAILBOXES,
  KyselyAtomicContextRepository,
  emailSourceKey,
  type AtomicContextEmailSourceAccess,
  type AtomicContextEmailSourceRef,
  type AtomicContextRepository,
  type AtomicContextSubjectRecord,
  type AtomicContextViewReader,
} from './AtomicContextService'
import { createRecordingKysely } from '../../tests/recording-kysely'
import {
  AtomicUnitStore,
  TENANT_WORKSPACE_KEY,
  type AtomicUnitPersistenceAdapter,
  type CurrentContextQuery,
  type CurrentContextRow,
  type HistoricalContextPageEntry,
  stableHash,
  type AtomicObjectRef,
  type AtomicUnitHydratedAssertion,
} from './AtomicUnitStore'
import {
  AtomicUnitViewService,
  type AtomicUnitCurrentContextResult,
  type AtomicUnitHistoricalContextResult,
} from './AtomicUnitViewService'
import { AtomicUnitSemanticResolutionFacade } from './AtomicUnitSemanticResolutionFacade'
import { atomicSemanticResolutionRequestSchema } from './AtomicUnitSemanticResolutionContracts'
import type { SemanticSourceCoverageSnapshot } from '../semantic-memory/admission/SemanticSourceCoverageService'
import type {
  AtomicCompletenessVerdict,
  AtomicRequirementCompletenessReader,
} from './AtomicRequirementCompletenessProjector'
import type {
  SemanticUnitRelationEntry,
  SemanticUnitRelationResult,
  SemanticUnitRelationView,
} from './SemanticUnitRelationView'

const tenantId = '10000000-0000-4000-8000-000000000001'
const userId = '10000000-0000-4000-8000-000000000002'
const subject: AtomicObjectRef = {
  objectRefId: '10000000-0000-4000-8000-000000000003',
  objectType: 'initiative',
  objectId: 'initiative-1',
}
const hash = (value: number) => value.toString(16).padStart(2, '0').repeat(32)

function assertion(id: number, value: unknown = '2026-08-01'): AtomicUnitHydratedAssertion {
  const suffix = String(id).padStart(12, '0')
  const source = {
    object: {
      objectRefId: `20000000-0000-4000-8000-${suffix}`,
      objectType: 'email_message' as const,
      objectId: `message-${id}`,
    },
    sourceVersion: '1',
    sourceHash: hash(10 + id),
    addressHash: hash(20 + id),
    role: 'origin',
    policyVersion: 1,
    sensitivity: 'internal',
    observedAt: new Date('2026-07-12T10:00:00.000Z'),
    policySnapshot: { policy_version: 1, body: 'must not be exposed' },
    noAiUsage: false,
  }
  return {
    unit: {
      id: `30000000-0000-4000-8000-${suffix}`,
      tenantId,
      workspaceKey: TENANT_WORKSPACE_KEY,
      schemaVersion: 1,
      semanticFingerprint: hash(30 + id),
      canonicalMeaningHash: hash(40 + id),
      subject,
      primaryScope: subject,
      unitType: 'observation',
      labelKey: 'initiative.observed_target_date',
      labelSchemaVersion: 1,
      valueType: 'date',
      value,
      qualifierSchemaVersion: 1,
      qualifiers: { source: 'email' },
      fingerprintContractVersion: 1,
      originKind: 'candidate',
      originRef: `candidate-${id}`,
      creationOperationId: `40000000-0000-4000-8000-${suffix}`,
      sensitivity: 'internal',
      retentionClass: 'object_bound',
      observedAt: new Date('2026-07-12T10:00:00.000Z'),
      createdAt: new Date('2026-07-12T12:00:00.000Z'),
    },
    assessment: {
      id: `50000000-0000-4000-8000-${suffix}`,
      unitId: `30000000-0000-4000-8000-${suffix}`,
      tenantId,
      workspaceKey: TENANT_WORKSPACE_KEY,
      supportState: 'supported',
      confirmationState: 'system_confirmed',
      authorityClass: 'source_explicit',
      confidenceKind: 'deterministic',
      calibratedScore: 0.98,
      limitations: [],
      sourceSetHash: hash(50 + id),
      evidenceSetHash: hash(60 + id),
      authorityPolicyVersion: 'authority-v1',
      labelPolicyVersion: 'label-v1',
      assessorKind: 'deterministic_runtime',
      assessorVersion: 'v1',
      operationId: `60000000-0000-4000-8000-${suffix}`,
      createdAt: new Date('2026-07-12T12:01:00.000Z'),
    },
    sources: [source],
    evidence: [
      {
        ...source,
        object: {
          objectRefId: `70000000-0000-4000-8000-${suffix}`,
          objectType: 'document',
          objectId: `document-${id}`,
        },
        addressHash: hash(70 + id),
        role: 'supporting',
        locatorType: 'text_span',
        locator: { raw_payload: 'must not be exposed', start: 1, end: 2 },
        visibilityScope: 'tenant',
        trustTier: 'source_explicit',
      },
    ],
  }
}

function head(id: number, exposureState: 'active' | 'contested') {
  return {
    key: {
      tenantId,
      workspaceKey: TENANT_WORKSPACE_KEY,
      subject,
      primaryScope: subject,
      labelKey: 'initiative.observed_target_date',
      labelMajorVersion: 1,
      cardinalityKey: `singleton-${id}`,
      headKeyHash: hash(id),
    },
    exposureState,
    headVersion: id,
    winningOperationId: `80000000-0000-4000-8000-${String(id).padStart(12, '0')}`,
    updatedAt: new Date('2026-07-12T13:00:00.000Z'),
  } as const
}

function viewResult(value: unknown = '2026-08-01'): AtomicUnitCurrentContextResult {
  const active = assertion(1, value)
  const left = assertion(2, '2026-09-01')
  const right = assertion(3, '2026-10-01')
  return {
    schema: 'sara.atomic-unit-view-result.v1',
    units: [
      {
        head: {
          ...head(1, 'active'),
          currentUnitId: active.unit.id,
          currentAssessmentId: active.assessment.id,
        },
        unit: active.unit,
        assessment: active.assessment,
        sources: active.sources,
        evidence: active.evidence,
        contestedAssertions: [],
        contestedUnits: [],
        contestedOmittedCount: 0,
      },
      {
        head: {
          ...head(2, 'contested'),
          contradictionGroupId: '90000000-0000-4000-8000-000000000002',
        },
        sources: [],
        evidence: [],
        contestedAssertions: [left, right],
        contestedUnits: [left.unit, right.unit],
        contestedOmittedCount: 1,
      },
    ],
    omittedCount: 1,
    continuationRef: hash(2),
    unitSetHash: stableHash('test-view', [active.unit.id, left.unit.id, right.unit.id]),
    coverage: {
      state: 'partial',
      scannedHeadCount: 3,
      returnedHeadCount: 2,
      omittedHeadCount: 0,
      contestedAssertionOmittedCount: 1,
      sourcePolicyFilteredCount: 0,
      missingSourceCount: 0,
      lineageBoundExceededCount: 0,
      incompleteHeadCount: 0,
      invalidContradictionCount: 0,
      scanBoundReached: false,
    },
    freshness: {
      state: 'current',
      basis: 'current_source_policy_and_version',
      latestHeadUpdatedAt: new Date('2026-07-12T13:00:00.000Z'),
      oldestSourceObservedAt: new Date('2026-07-12T10:00:00.000Z'),
    },
    missingSourceState: 'none',
    limitations: ['CONTRADICTION_ASSERTIONS_OMITTED'],
  }
}

function activeEntry(input: {
  id: number
  labelKey: string
  unitType: string
  updatedAt: string
  evidence?: boolean
}) {
  const hydrated = assertion(input.id, `value-${input.id}`)
  hydrated.unit.labelKey = input.labelKey
  hydrated.unit.unitType = input.unitType
  if (input.evidence === false) hydrated.evidence = []
  return {
    head: {
      ...head(input.id, 'active'),
      key: { ...head(input.id, 'active').key, labelKey: input.labelKey },
      currentUnitId: hydrated.unit.id,
      currentAssessmentId: hydrated.assessment.id,
      updatedAt: new Date(input.updatedAt),
    },
    unit: hydrated.unit,
    assessment: hydrated.assessment,
    sources: hydrated.sources,
    evidence: hydrated.evidence,
    contestedAssertions: [],
    contestedUnits: [],
    contestedOmittedCount: 0,
  }
}

function profileFixture(): AtomicUnitCurrentContextResult {
  const base = viewResult()
  const contested = { ...base.units[1], contestedOmittedCount: 0 }
  return {
    ...base,
    units: [
      activeEntry({
        id: 4,
        labelKey: 'initiative.decision',
        unitType: 'decision',
        updatedAt: '2026-07-13T12:00:00.000Z',
      }),
      activeEntry({
        id: 5,
        labelKey: 'initiative.next_action',
        unitType: 'next_action',
        updatedAt: '2026-07-12T12:00:00.000Z',
        evidence: false,
      }),
      activeEntry({
        id: 6,
        labelKey: 'initiative.relationship',
        unitType: 'relationship',
        updatedAt: '2026-07-11T12:00:00.000Z',
      }),
      activeEntry({
        id: 7,
        labelKey: 'chat.user_correction',
        unitType: 'correction',
        updatedAt: '2026-05-01T12:00:00.000Z',
      }),
      contested,
    ],
    omittedCount: 0,
    continuationRef: undefined,
    coverage: {
      ...base.coverage,
      state: 'complete',
      scannedHeadCount: 5,
      returnedHeadCount: 5,
      contestedAssertionOmittedCount: 0,
    },
    limitations: [],
  }
}

const completenessVerdict: AtomicCompletenessVerdict = {
  state: 'retrying',
  conditions: {
    planned_segments_terminal: true,
    proposals_reconciled: true,
    current_head_publication_complete: true,
    representations_current: true,
    embedding_index_revision_match: true,
    no_retryable_required_work: false,
  },
  bounded: false,
  limitations: ['RETRYABLE_WORK_REMAINING'],
}

function relationEntry(overrides: Partial<SemanticUnitRelationEntry> = {}) {
  return {
    relationClass: 'derived_from' as const,
    owner: 'derivation_source' as const,
    unitId: '30000000-0000-4000-8000-000000000001',
    relatedUnitId: null,
    relatedObjectRefId: '20000000-0000-4000-8000-000000000001',
    reasonCode: 'origin',
    observedAt: new Date('2026-07-12T10:00:00.000Z'),
    ...overrides,
  }
}

function relationResult(
  entries: readonly SemanticUnitRelationEntry[],
  overrides: Partial<SemanticUnitRelationResult> = {}
): SemanticUnitRelationResult {
  return {
    schema: 'sara.semantic-unit-relation-view-result.v1',
    entries,
    coverage: {
      state: 'complete',
      scannedCount: entries.length,
      returnedCount: entries.length,
      omittedCount: 0,
    },
    limitations: [],
    ...overrides,
  }
}

function createService(options: {
  result?: AtomicUnitCurrentContextResult
  historical?: AtomicUnitHistoricalContextResult
  subjectFound?: boolean
  prepared?: boolean
  preparedFailure?: { failureCode?: string; blockerCode?: string; ready?: boolean }
  clock?: () => Date
  sourceCoverage?: SemanticSourceCoverageSnapshot
  completeness?: AtomicCompletenessVerdict
  relations?: SemanticUnitRelationResult
  subjectRef?: AtomicObjectRef
  /** Which mail the acting user owns; default: every requested ref, in one active mailbox. */
  emailAccess?: (refs: readonly AtomicContextEmailSourceRef[]) => AtomicContextEmailSourceAccess
}) {
  const view: AtomicContextViewReader = {
    currentContext: vi.fn().mockResolvedValue(options.result ?? viewResult()),
    historicalEvents: vi.fn().mockResolvedValue(
      options.historical ?? {
        schema: 'sara.atomic-unit-historical-context-result.v1',
        events: [],
        omittedCount: 0,
        coverage: {
          state: 'complete',
          scannedEventCount: 0,
          returnedEventCount: 0,
          omittedEventCount: 0,
          scanBoundReached: false,
        },
        freshness: { state: 'unknown' },
        limitations: [],
      }
    ),
  }
  const repository: AtomicContextRepository = {
    resolveReadableSubject: vi.fn().mockResolvedValue(
      options.subjectFound === false
        ? undefined
        : {
            ref: options.subjectRef ?? subject,
            sourceHash: hash(90),
            sourceVersion: '1',
            updatedAt: new Date('2026-07-12T13:00:00.000Z'),
          }
    ),
    readActorEmailSourceAccess: vi.fn(
      async (input: { refs: readonly AtomicContextEmailSourceRef[] }) =>
        options.emailAccess?.(input.refs) ?? {
          activeMailboxCount: 1,
          readable: new Set(input.refs.map((ref) => emailSourceKey(ref))),
        }
    ),
    readPreparedRequirements: vi.fn().mockResolvedValue(
      options.prepared === false
        ? { records: [], totalCount: 0 }
        : {
            records: [
              {
                profileKey: 'initiative-shadow.v1',
                laneId: 'prepared.atomic_unit',
                laneVariant: 'default',
                laneVersion: 'v1',
                generationNumber: 3,
                state: 'satisfied',
                freshnessStatus: 'current',
                readinessStatus: 'ready',
                policyStatus: 'allowed',
                sourceHash: hash(90),
                outputFingerprint: hash(91),
                evaluatedAt: new Date('2026-07-12T12:59:00.000Z'),
                satisfiedAt: new Date('2026-07-12T13:00:00.000Z'),
                ...(options.preparedFailure
                  ? {
                      readinessStatus: options.preparedFailure.ready ? 'ready' : 'error',
                      failureCode: options.preparedFailure.failureCode,
                      blockerCode: options.preparedFailure.blockerCode,
                    }
                  : {}),
              },
            ],
            totalCount: 1,
          }
    ),
  }
  const completeness: AtomicRequirementCompletenessReader | undefined = options.completeness
    ? { projectObject: vi.fn().mockResolvedValue(options.completeness) }
    : undefined
  const relations = options.relations
    ? ({
        relations: vi.fn().mockResolvedValue(options.relations),
      } as unknown as SemanticUnitRelationView)
    : undefined
  return {
    service: new AtomicContextService(
      view,
      repository,
      options.clock,
      options.sourceCoverage
        ? { readTenant: vi.fn().mockResolvedValue(options.sourceCoverage) }
        : undefined,
      completeness,
      relations
    ),
    view,
    repository,
    completeness,
    relations,
  }
}

const readInput = {
  tenant_id: tenantId,
  user_id: userId,
  object_ref_id: subject.objectRefId,
  limit: 20,
}

describe('AtomicContextService', () => {
  it('shares object rows between subject and admission reads only in the registered snapshot authority', async () => {
    const row = { id: subject.objectRefId, object_type: 'initiative', object_id: subject.objectId,
      source_hash: hash(90), source_version: 1, visibility_scope: 'tenant', no_ai_usage: false,
      deleted_at: null, updated_at: new Date('2026-07-12T13:00:00.000Z'), ai_context_enabled: null }
    const { db, queries } = createRecordingKysely(() => [row])
    const admission = createKyselySemanticSourceAdmissionReadRepository(db)
    const repository = new KyselyAtomicContextRepository(db)
    const actor = { tenantId, userId }
    const lookup = { ...actor, objectRefId: subject.objectRefId }
    try {
      await runWithDatabaseTenantContext(actor, () => withRegisteredReadSnapshot(db, async () => {
        const [decision, readable] = await Promise.all([
          admission.readObject(lookup), repository.resolveReadableSubject(lookup),
        ])
        expect(decision?.objectRefId).toBe(subject.objectRefId)
        expect(readable?.ref.objectRefId).toBe(subject.objectRefId)
        expect(queries).toHaveLength(1)
        await runWithDatabaseTenantContext({ ...actor, userId: 'another-actor' }, () => admission.readObject(lookup))
        expect(queries).toHaveLength(2)
      }))
      await admission.readObject(lookup)
      await repository.resolveReadableSubject(lookup)
      expect(queries).toHaveLength(4)
      expect(queries.every(query => query.parameters.includes(tenantId))).toBe(true)
    } finally { await db.destroy() }
  })

  it('uses the same subject policy for the whole tenant-scoped lookup', async () => {
    const refId = (id: number) => `10000000-0000-4000-8000-${String(id).padStart(12, '0')}`
    const base = {
      object_type: 'initiative',
      object_id: subject.objectId,
      source_hash: hash(90),
      source_version: 1,
      visibility_scope: 'tenant',
      no_ai_usage: false,
      deleted_at: null,
      updated_at: new Date('2026-07-12T13:00:00.000Z'),
    }
    const rows = [
      { ...base, id: refId(10) },
      { ...base, id: refId(11), object_id: 'initiative-2', no_ai_usage: true },
      { ...base, id: refId(12), object_id: 'initiative-3', visibility_scope: 'private' },
      { ...base, id: refId(13), object_id: 'initiative-4', deleted_at: base.updated_at },
      { ...base, id: refId(14), object_type: 'user', object_id: refId(15) },
      { ...base, id: refId(16), object_type: 'user', object_id: userId },
    ]
    const objectRefIds = rows.map(row => row.id)
    const { db, queries } = createRecordingKysely(() => rows)
    try {
      const readable = await new KyselyAtomicContextRepository(db)
        .resolveReadableSubjects({ tenantId, userId, objectRefIds })
      expect([...readable.keys()]).toEqual([refId(10), refId(16)])
      expect(queries).toHaveLength(1)
      expect(queries[0]!.sql).toContain('"tenant_id" =')
      expect(queries[0]!.sql).toContain('"id" in (')
      expect(queries[0]!.parameters).toEqual([tenantId, ...objectRefIds])
    } finally {
      await db.destroy()
    }
  })

  it.each([false, true])('retains global completeness but avoids unused decoration for an empty exact receipt=%s', async exact => {
    const empty = { ...viewResult(), units: [] }
    const fixture = createService({ result: empty, completeness: completenessVerdict, relations: relationResult([]) })
    await fixture.service.readV2({ ...readInput, profile: 'timeline' },
      exact ? { tenantId, userId, exactUnitIds: [assertion(1).unit.id] } : undefined)
    expect(fixture.completeness!.projectObject).toHaveBeenCalledTimes(exact ? 0 : 1)
    expect(fixture.relations!.relations).toHaveBeenCalledTimes(exact ? 0 : 1)
  })

  it('passes an exact receipt selector through both canonical views without bypassing subject admission', async () => {
    const unitId = assertion(1).unit.id
    const scope = { tenantId, userId, exactUnitIds: [unitId], receiptMode: 'owner-decision' } as const
    const fixture = createService({ result: { ...viewResult(), continuationRef: hash(2) } })
    await fixture.service.readV2({ ...readInput, profile: 'timeline' }, scope)
    expect(fixture.view.currentContext).toHaveBeenCalledWith(expect.objectContaining({ exactUnitIds: [unitId] }))
    expect(fixture.view.historicalEvents).toHaveBeenCalledWith(expect.objectContaining({ exactUnitIds: [unitId] }))
    expect(fixture.repository.resolveReadableSubject).toHaveBeenCalledWith({ tenantId, userId, objectRefId: subject.objectRefId })
    const denied = createService({ subjectFound: false })
    await expect(denied.service.readV2({ ...readInput, profile: 'timeline' }, scope)).resolves.toBeUndefined()
    expect(denied.view.currentContext).not.toHaveBeenCalled()
    expect(denied.view.historicalEvents).not.toHaveBeenCalled()

    const current = await fixture.service.readV2(readInput, scope)
    const exact = current?.current.units.find(unit => unit.assertion.unit_id === unitId)
    expect(exact?.assertion.lineage.evidence_refs).toHaveLength(1)
    expect(current?.continuation_ref).toBe(hash(2))
  })

  it('requires exact units for the owner-decision receipt mode and rejects a mismatched actor scope', async () => {
    const fixture = createService({ completeness: completenessVerdict, relations: relationResult([relationEntry()]) })
    const scope = { tenantId, userId, receiptMode: 'owner-decision' } as const
    const regular = await fixture.service.readV2(readInput)
    await expect(fixture.service.readV2(readInput, scope)).resolves.toEqual(regular)
    for (const actor of [
      { tenantId: '10000000-0000-4000-8000-000000000009' },
      { userId: '10000000-0000-4000-8000-000000000009' },
    ]) {
      await expect(fixture.service.readV2(readInput, {
        ...scope, ...actor, exactUnitIds: [assertion(1).unit.id],
      })).rejects.toThrow('Atomic Context coverage scope does not match this read.')
    }
    expect(fixture.completeness!.projectObject).toHaveBeenCalledTimes(2)
    expect(fixture.relations!.relations).toHaveBeenCalledTimes(2)
  })

  it('records reader-attributed stages while keeping the three current reads concurrent and their result intact', async () => {
    const clock = () => new Date('2026-07-13T00:00:00.000Z')
    const expected = await createService({ clock }).service.read(readInput)
    const { view, repository } = createService({ clock })
    const prepared = await repository.readPreparedRequirements({ tenantId, objectRefId: subject.objectRefId, limit: 100 })
    vi.mocked(repository.readPreparedRequirements).mockClear()
    let release!: () => void
    let startedAll!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const allStarted = new Promise<void>(resolve => { startedAll = resolve })
    const started: string[] = []
    const enter = async (name: string) => {
      started.push(name)
      if (started.length === 3) startedAll()
      await gate
    }
    vi.mocked(view.currentContext).mockImplementation(async () => { await enter('view'); return viewResult() })
    vi.mocked(repository.readPreparedRequirements).mockImplementation(async () => { await enter('prepared'); return prepared })
    const service = new AtomicContextService(view, repository, clock, {
      readTenant: async () => { await enter('coverage'); return { forcePartial: false, stale: false, limitations: [] } },
    })
    const metrics: Record<string, number> = {}
    const reading = withStepTimings(metrics, () => timeStepAwait('context.memory.preferences', () => service.read(readInput)))
    await allStarted
    expect(started.sort()).toEqual(['coverage', 'prepared', 'view'])
    release()
    await expect(reading).resolves.toEqual(expected)
    for (const stage of ['subject', 'current_view', 'prepared_requirements', 'source_coverage',
      'lineage_mailbox_access', 'subject_recheck']) {
      expect(metrics[`context.memory.preferences.atomic_context.${stage}_calls`]).toBe(1)
      expect(metrics[`context.memory.preferences.atomic_context.${stage}`]).toBeGreaterThanOrEqual(0)
    }
    expect(view.currentContext).toHaveBeenCalledTimes(1)
    expect(repository.readPreparedRequirements).toHaveBeenCalledTimes(1)
  })

  it('keeps a current-view rejection unchanged while recording the failed stage', async () => {
    const { service, view } = createService({})
    const failure = new Error('current view unavailable')
    vi.mocked(view.currentContext).mockRejectedValueOnce(failure)
    const metrics: Record<string, number> = {}
    await expect(withStepTimings(metrics, () =>
      timeStepAwait('context.memory.working_notes', () => service.read(readInput)))).rejects.toBe(failure)
    expect(metrics['context.memory.working_notes.atomic_context.current_view_calls']).toBe(1)
    expect(metrics['context.memory.working_notes.atomic_context.current_view']).toBeGreaterThanOrEqual(0)
  })

  it.each([true,false])('1.74 link current personal knowledge own actor=%s retains immutable user authority', async ownActor => {
    const original=viewResult(), entry=original.units[0]!
    const personal:AtomicObjectRef={objectRefId:'90000000-0000-4000-8000-000000000001',
      objectType:'user',objectId:ownActor?userId:'90000000-0000-4000-8000-000000000099'}
    const {service}=createService({result:{...original,units:[{...entry,
      head:{...entry.head,key:{...entry.head.key,subject:personal}},unit:{...entry.unit!,subject:personal},
    }]}})
    const result=await service.readV2(readInput)
    expect(result?.current.units).toHaveLength(ownActor?1:0)
    if(!ownActor){
      expect(result?.omissions.policy_filtered_count).toBeGreaterThan(0)
      expect(result?.limitations).toContain('SOURCE_POLICY_FILTERED')
      expect(JSON.stringify(result)).not.toContain('2026-08-01')
    }
  })
  it.each([true,false])('1.74 link historical personal knowledge own actor=%s retains immutable user authority', async ownActor => {
    const event=assertion(8,'Synthetic personal statement')
    event.unit.subject={objectRefId:'90000000-0000-4000-8000-000000000001',objectType:'user',
      objectId:ownActor?userId:'90000000-0000-4000-8000-000000000099'}
    const {service}=createService({historical:{schema:'sara.atomic-unit-historical-context-result.v1',
      events:[{eventId:event.unit.id,observedAt:event.unit.observedAt,assertion:event}],omittedCount:0,
      coverage:{state:'complete',scannedEventCount:1,returnedEventCount:1,omittedEventCount:0,scanBoundReached:false},
      freshness:{state:'current'},limitations:[],
    }})
    const result=await service.readV2({...readInput,profile:'timeline'})
    expect(result?.events).toHaveLength(ownActor?1:0)
    if(!ownActor){
      expect(result?.limitations).toContain('SOURCE_POLICY_FILTERED')
      expect(JSON.stringify(result)).not.toContain('Synthetic personal statement')
    }
  })
  it('returns exact totals for an empty result and a count-only page in one query each', async () => {
    const { db, queries } = createRecordingKysely(index => index === 0 ? [] : [{ count: '7' }])
    try {
      const repository = new KyselyAtomicContextRepository(db)
      const input = { tenantId, objectRefId: subject.objectRefId }
      await expect(repository.readPreparedRequirements({ ...input, limit: 20 }))
        .resolves.toEqual({ records: [], totalCount: 0 })
      await expect(repository.readPreparedRequirements({ ...input, limit: 0 }))
        .resolves.toEqual({ records: [], totalCount: 7 })
      expect(queries).toHaveLength(2)
      expect(queries[1]!.sql).not.toContain('"failure_code"')
    } finally {
      await db.destroy()
    }
  })

  it('reads canonical safe failure columns with tenant scope without selecting arbitrary details', async () => {
    const secret = 'provider password=private-token'
    const base = {
      profile_key: 'email-message-materialization.v1',
      lane_id: 'prepared.atomic_unit',
      lane_variant: 'email-message-materialization.v1',
      lane_version: 'v1',
      generation_number: 1,
      state: 'permanent_error',
      freshness_status: 'unknown',
      readiness_status: 'error',
      policy_status: 'allowed',
      source_hash: hash(90),
      output_fingerprint: null,
      evaluated_at: new Date('2026-09-09T12:00:00Z'),
      satisfied_at: null,
    }
    const rows = [
      { ...base, failure_code: 'EMAIL_EXTRACTION_UNSUPPORTED_STATEMENT', blocker_code: secret },
      { ...base, failure_code: secret, blocker_code: 'EMAIL_PREPARED_SOURCE_UNAVAILABLE' },
      { ...base, failure_code: secret, blocker_code: secret },
    ]
    const { db, queries } = createRecordingKysely(() => rows.map(row => ({ ...row, total_count: '23' })))
    try {
      const page = await new KyselyAtomicContextRepository(db).readPreparedRequirements({
        tenantId,
        objectRefId: subject.objectRefId,
        limit: 20,
      })
      expect(page.records.map((record) => record.failureCode)).toEqual([
        'EMAIL_EXTRACTION_UNSUPPORTED_STATEMENT',
        'EMAIL_PREPARED_SOURCE_UNAVAILABLE',
        null,
      ])
      expect(JSON.stringify(page)).not.toContain(secret)
      expect(page.totalCount).toBe(23)
      expect(queries).toHaveLength(1)
      expect(queries[0]!.sql).toContain('count(*) over ()')
      expect(queries[0]!.sql).toContain('"failure_code"')
      expect(queries[0]!.sql).toContain('"blocker_code"')
      for (const query of queries) {
        expect(query.sql).not.toContain('state_details_json')
        expect(query.sql).toContain('"tenant_id" =')
        expect(query.sql).toContain('"object_ref_id" =')
        expect(query.sql).toContain('"is_current" =')
        expect(query.parameters).toEqual(
          expect.arrayContaining([tenantId, subject.objectRefId, 'atomic_units', true])
        )
      }
    } finally {
      await db.destroy()
    }
  })

  it.each([
    'EMAIL_EXTRACTION_UNSUPPORTED_STATEMENT',
    'EMAIL_EXTRACTION_SOURCE_SPAN_UNSUPPORTED',
    'EMAIL_EXTRACTION_FACT_UNREPRESENTED',
    'EMAIL_PREPARED_SOURCE_UNAVAILABLE',
  ])('preserves safe preparation cause %s and binds it into the snapshot', async (failureCode) => {
    const { service } = createService({ preparedFailure: { failureCode } })
    const result = await service.readV2(readInput)
    expect(result?.prepared_generation.requirements[0]?.failure_reason).toBe(failureCode)
    expect(result?.prepared_generation.state).toBe('error')
    expect(result?.status).toBe('partial')
    expect(result?.limitations.join(' ')).toContain('tell the user this limitation')
    const other = await createService({
      preparedFailure: { failureCode: 'UNKNOWN_FAILURE' },
    }).service.readV2(readInput)
    expect(other?.prepared_generation.generation_ref).not.toBe(
      result?.prepared_generation.generation_ref
    )
  })

  it('never exposes arbitrary preparation errors and ignores stale codes on ready work', async () => {
    const secret = 'provider failed with password=private-token'
    const unknown = await createService({
      preparedFailure: { failureCode: secret, blockerCode: secret },
    }).service.readV2(readInput)
    expect(JSON.stringify(unknown)).not.toContain(secret)
    expect(unknown?.prepared_generation.requirements[0]).not.toHaveProperty('failure_reason')
    expect(unknown?.limitations).toContain('PREPARED_GENERATION_NOT_CURRENT')
    const fallback = await createService({
      preparedFailure: { failureCode: secret, blockerCode: 'EMAIL_PREPARED_SOURCE_UNAVAILABLE' },
    }).service.readV2(readInput)
    expect(JSON.stringify(fallback)).not.toContain(secret)
    expect(fallback?.prepared_generation.requirements[0]?.failure_reason).toBe(
      'EMAIL_PREPARED_SOURCE_UNAVAILABLE'
    )
    const ready = await createService({
      preparedFailure: { ready: true, failureCode: 'EMAIL_EXTRACTION_UNSUPPORTED_STATEMENT' },
    }).service.readV2(readInput)
    expect(ready?.prepared_generation.state).toBe('current')
    expect(ready?.prepared_generation.requirements[0]).not.toHaveProperty('failure_reason')
    expect(ready?.limitations.join(' ')).not.toContain('tell the user this limitation')
  })

  it('returns bounded current units, contradictions, lineage, and prepared generation', async () => {
    const { service } = createService({})
    const result = await service.read(readInput)

    expect(result).toMatchObject({
      schema: 'sara.atomic-context-result.v1',
      status: 'partial',
      subject_refs: [{ object_ref_id: subject.objectRefId }],
      coverage: {
        status: 'partial',
        current_unit_count: 1,
        contradiction_count: 1,
        evidence_ref_count: 3,
        continuation_available: true,
        prepared_requirements: [{ profile_key: 'initiative-shadow.v1' }],
        missing_sources: [],
      },
      prepared_generation: {
        state: 'current',
        latest_generation_number: 3,
        omitted_count: 0,
      },
    })
    expect(result?.contradictions[0].assertions).toHaveLength(2)
    expect(result?.units).toHaveLength(1)
    expect(result?.omitted_count).toBe(1)
    expect(result?.continuation_ref).toBe(hash(2))
    const serialized = JSON.stringify(result)
    expect(serialized).not.toContain('raw_payload')
    expect(serialized).not.toContain('must not be exposed')
    expect(serialized).not.toContain('policy_snapshot')
    expect(serialized).not.toContain('locator":')
  })

  it('fails closed for inaccessible subjects without querying context', async () => {
    const { service, view, repository } = createService({ subjectFound: false })
    await expect(service.read(readInput)).resolves.toBeUndefined()
    expect(view.currentContext).not.toHaveBeenCalled()
    expect(repository.readPreparedRequirements).not.toHaveBeenCalled()
  })

  it('fails closed when object visibility is revoked during the read', async () => {
    const { service, view, repository } = createService({})
    vi.mocked(repository.resolveReadableSubject)
      .mockResolvedValueOnce({
        ref: subject,
        sourceHash: hash(90),
        sourceVersion: '1',
        updatedAt: new Date('2026-07-12T13:00:00.000Z'),
      })
      .mockResolvedValueOnce(undefined)

    await expect(service.read(readInput)).resolves.toBeUndefined()
    expect(view.currentContext).toHaveBeenCalledOnce()
    expect(repository.readPreparedRequirements).toHaveBeenCalledOnce()
  })

  it('marks the snapshot partial and stale when the source version changes during the read', async () => {
    const { service, repository } = createService({})
    vi.mocked(repository.resolveReadableSubject)
      .mockResolvedValueOnce({
        ref: subject,
        sourceHash: hash(90),
        sourceVersion: '1',
        updatedAt: new Date('2026-07-12T13:00:00.000Z'),
      })
      .mockResolvedValueOnce({
        ref: subject,
        sourceHash: hash(99),
        sourceVersion: '2',
        updatedAt: new Date('2026-07-12T13:01:00.000Z'),
      })

    const result = await service.read(readInput)

    expect(result).toMatchObject({
      status: 'partial',
      freshness: { state: 'stale' },
      prepared_generation: { state: 'stale' },
    })
    expect(result?.limitations).toContain('SOURCE_CHANGED_DURING_READ')
  })

  it('preserves large Unicode JSON, deep values, and every assessment caveat', async () => {
    const value = {
      body: '🧠 complete source '.repeat(2_000),
      entries: Array.from({ length: 130 }, (_, index) => ({ index })),
      fields: Object.fromEntries(
        Array.from({ length: 130 }, (_, index) => [`field${index}`, index])
      ),
      nested: { a: { b: { c: { d: { e: { f: { g: { h: { i: 'retained' } } } } } } } } },
    }
    const full = viewResult(value)
    const active = full.units[0]!
    const limitations = Array.from(
      { length: 70 },
      (_, index) => `${index}: ${'caveat '.repeat(100)}`
    )
    active.assessment!.limitations = limitations
    active.authorizationSnapshotHash = hash(90)
    active.sources = Array.from({ length: 130 }, (_, index) => ({
      ...active.sources[0]!,
      addressHash: index.toString(16).padStart(64, '0'),
    }))
    active.evidence = Array.from({ length: 130 }, (_, index) => ({
      ...active.evidence[0]!,
      addressHash: index.toString(16).padStart(64, '0'),
    }))
    const { service } = createService({ result: full })

    const result = await service.read(readInput)

    expect(result?.units[0]?.assertion.value).toEqual(value)
    expect(result?.units[0]?.assertion.authorization_snapshot_hash).toBe(hash(90))
    expect(result?.units[0]?.assertion.assessment.limitations).toEqual(limitations)
    expect(result?.units[0]?.assertion.lineage.sources).toHaveLength(130)
    expect(result?.units[0]?.assertion.lineage.evidence_refs).toHaveLength(130)
    expect(result?.omissions.contract_rejected_count).toBe(0)
  })

  it('omits non-JSON values and reports the contract rejection', async () => {
    const { service } = createService({
      result: viewResult({ body: Number.NaN }),
    })
    const result = await service.read(readInput)

    expect(result?.units).toEqual([])
    expect(result?.contradictions).toHaveLength(1)
    expect(result).toMatchObject({
      status: 'partial',
      omissions: {
        contract_rejected_count: 1,
        contract_rejected_head_count: 1,
        contract_rejected_assertion_count: 0,
        total_count: 2,
      },
    })
    expect(result?.limitations).toContain('CONTRACT_VALUE_REJECTED')
  })

  it('counts one rejected contested assertion exactly once', async () => {
    const result = viewResult()
    const contested = result.units[1]
    const rejected = assertion(4, { body: Number.POSITIVE_INFINITY })
    if (!contested) throw new Error('Contested fixture is missing.')
    contested.contestedAssertions = [...contested.contestedAssertions, rejected]
    contested.contestedUnits = [...contested.contestedUnits, rejected.unit]
    const { service } = createService({ result })

    const context = await service.read(readInput)

    expect(context?.contradictions).toHaveLength(1)
    expect(context).toMatchObject({
      omissions: {
        contract_rejected_count: 1,
        contract_rejected_head_count: 0,
        contract_rejected_assertion_count: 1,
      },
    })
  })

  it('reports unknown coverage when preparation is missing and no units are available', async () => {
    const empty: AtomicUnitCurrentContextResult = {
      ...viewResult(),
      units: [],
      omittedCount: 0,
      continuationRef: undefined,
      coverage: {
        ...viewResult().coverage,
        state: 'complete',
        scannedHeadCount: 0,
        returnedHeadCount: 0,
        contestedAssertionOmittedCount: 0,
      },
      freshness: {
        state: 'unknown',
        basis: 'current_source_policy_and_version',
      },
      limitations: [],
    }
    const { service } = createService({ result: empty, prepared: false })
    const result = await service.read(readInput)

    expect(result).toMatchObject({
      status: 'unknown',
      coverage: {
        status: 'unavailable',
        prepared_requirements: [],
        missing_sources: [],
      },
      freshness: { state: 'unknown' },
      prepared_generation: { state: 'missing', requirements: [] },
    })
    expect(result?.limitations).toContain('PREPARED_GENERATION_MISSING')
  })

  it('returns success only for complete current coverage', async () => {
    const complete = viewResult()
    complete.units = complete.units.map((entry) => ({ ...entry, contestedOmittedCount: 0 }))
    complete.omittedCount = 0
    complete.continuationRef = undefined
    complete.coverage = {
      ...complete.coverage,
      state: 'complete',
      scannedHeadCount: 2,
      returnedHeadCount: 2,
      contestedAssertionOmittedCount: 0,
    }
    complete.limitations = []
    const { service } = createService({ result: complete })

    const result = await service.read(readInput)

    expect(result).toMatchObject({
      status: 'success',
      coverage: { status: 'complete', limitations: [] },
      omitted_count: 0,
    })
  })

  it('keeps eligible knowledge while reporting expanding source coverage', async () => {
    const complete = viewResult()
    complete.units = complete.units.map((entry) => ({ ...entry, contestedOmittedCount: 0 }))
    complete.omittedCount = 0
    complete.continuationRef = undefined
    complete.coverage = {
      ...complete.coverage,
      state: 'complete',
      scannedHeadCount: 2,
      returnedHeadCount: 2,
      contestedAssertionOmittedCount: 0,
    }
    complete.limitations = []
    const { service } = createService({
      result: complete,
      sourceCoverage: {
        forcePartial: true,
        stale: false,
        limitations: ['SOURCE_COVERAGE_EXPANDING'],
      },
    })

    const result = await service.read(readInput)

    expect(result).toMatchObject({
      status: 'partial',
      coverage: {
        status: 'partial',
        limitations: ['SOURCE_COVERAGE_EXPANDING'],
      },
      freshness: { state: 'current' },
    })
    expect(result?.units).not.toHaveLength(0)
  })

  it('marks current eligible knowledge stale when policy reprocessing is required', async () => {
    const { service } = createService({
      sourceCoverage: {
        forcePartial: true,
        stale: true,
        limitations: ['SOURCE_REPROCESS_REQUIRED'],
      },
    })

    const result = await service.read(readInput)

    expect(result).toMatchObject({
      status: 'partial',
      freshness: { state: 'stale' },
      limitations: expect.arrayContaining(['SOURCE_REPROCESS_REQUIRED']),
    })
  })

  it('reports missing-source coverage as bounded reason counts without source payloads', async () => {
    const partial = viewResult()
    partial.omittedCount = 6
    partial.coverage = {
      ...partial.coverage,
      sourcePolicyFilteredCount: 2,
      missingSourceCount: 1,
      lineageBoundExceededCount: 3,
    }
    partial.missingSourceState = 'detected'
    partial.limitations = ['SOURCE_POLICY_FILTERED', 'MISSING_SOURCE', 'LINEAGE_BOUND_EXCEEDED']
    const { service } = createService({ result: partial })

    const result = await service.read(readInput)

    expect(result?.coverage.missing_sources).toEqual([
      { reason_code: 'SOURCE_POLICY_FILTERED', count: 2 },
      { reason_code: 'MISSING_LINEAGE', count: 1 },
      { reason_code: 'LINEAGE_BOUND_EXCEEDED', count: 3 },
    ])
    expect(result?.coverage.limitations).toEqual(
      expect.arrayContaining(['SOURCE_POLICY_FILTERED', 'MISSING_SOURCE', 'LINEAGE_BOUND_EXCEEDED'])
    )
  })

  it('applies distinct bounded selects and results for canonical profiles', async () => {
    const { service, view } = createService({
      result: profileFixture(),
      clock: () => new Date('2026-07-14T00:00:00.000Z'),
    })

    const decisions = await service.read({ ...readInput, profile: 'decisions' })
    const openLoops = await service.read({ ...readInput, profile: 'open_loops' })
    const relationships = await service.read({ ...readInput, profile: 'relationships' })
    const timeline = await service.read({ ...readInput, profile: 'timeline' })
    const evidence = await service.read({ ...readInput, profile: 'evidence' })
    const recent = await service.read({ ...readInput, profile: 'recent_changes' })
    const contradictions = await service.read({ ...readInput, profile: 'contradictions' })

    expect(decisions?.units.map((entry) => entry.assertion.label_key)).toEqual([
      'initiative.decision',
    ])
    expect(openLoops?.units.map((entry) => entry.assertion.label_key)).toEqual([
      'initiative.next_action',
    ])
    expect(relationships?.units.map((entry) => entry.assertion.label_key)).toEqual([
      'initiative.relationship',
    ])
    expect(timeline?.units.map((entry) => entry.assertion.label_key)).toEqual([
      'initiative.decision',
      'chat.user_correction',
    ])
    expect(evidence?.units.map((entry) => entry.assertion.label_key)).not.toContain(
      'initiative.next_action'
    )
    expect(recent?.units.map((entry) => entry.assertion.label_key)).not.toContain(
      'chat.user_correction'
    )
    expect(contradictions?.units).toEqual([])
    expect(contradictions?.contradictions).toHaveLength(1)

    const calls = vi.mocked(view.currentContext).mock.calls.map(([input]) => input)
    expect(calls[0]?.labelKeys).toContain('initiative.decision')
    expect(calls[1]?.labelKeys).toContain('initiative.next_action')
    expect(calls[2]?.labelKeys).toContain('initiative.relationship')
    expect(calls[3]?.labelKeys).toContain('chat.user_correction')
    expect(calls[4]?.profileSelection).toMatchObject({
      profile: 'evidence',
      requiresEvidence: true,
    })
    expect(calls[5]?.profileSelection.updatedSince?.toISOString()).toBe('2026-06-14T00:00:00.000Z')
    expect(calls[6]?.profileSelection.exposureStates).toEqual(['contested'])
  })

  it('rejects model-invented profiles before any repository or view read', async () => {
    const { service, view, repository } = createService({})

    await expect(
      service.read({ ...readInput, profile: 'model_invented' as never })
    ).rejects.toMatchObject({ name: 'ZodError' })
    expect(view.currentContext).not.toHaveBeenCalled()
    expect(repository.resolveReadableSubject).not.toHaveBeenCalled()
  })

  it('returns headless historical events in v2 and keeps the v1 adapter loss-aware', async () => {
    const event = assertion(8, 'The user corrected the target.')
    const result = profileFixture()
    const { service, view, completeness, relations } = createService({
      result: { ...result, continuationRef: hash(2) },
      completeness: completenessVerdict,
      relations: relationResult([relationEntry()]),
      historical: {
        schema: 'sara.atomic-unit-historical-context-result.v1',
        events: [
          {
            eventId: event.unit.id,
            observedAt: event.unit.observedAt,
            assertion: event,
          },
        ],
        omittedCount: 0,
        continuationRef: '2026-07-12T10:00:00.000Z|30000000-0000-4000-8000-000000000008',
        coverage: {
          state: 'complete',
          scannedEventCount: 1,
          returnedEventCount: 1,
          omittedEventCount: 0,
          scanBoundReached: false,
        },
        freshness: {
          state: 'current',
          latestEventObservedAt: event.unit.observedAt,
          oldestEventObservedAt: event.unit.observedAt,
        },
        limitations: [],
      },
    })

    const input = { ...readInput, profile: 'timeline' } as const
    const scope = { tenantId, userId, exactUnitIds: [assertion(4).unit.id, event.unit.id] }
    const v2 = await service.readV2(input, scope)
    expect(v2).toMatchObject({
      schema: 'sara.atomic-context-result.v2',
      events: [
        {
          event_id: event.unit.id,
          event_type: 'historical_assertion',
          assertion: { unit_id: event.unit.id },
        },
      ],
      events_continuation_ref: '2026-07-12T10:00:00.000Z|30000000-0000-4000-8000-000000000008',
    })
    expect(v2?.events[0]).not.toHaveProperty('head')
    expect(view.historicalEvents).toHaveBeenCalledOnce()

    const receipt = await service.readV2(input, { ...scope, receiptMode: 'owner-decision' })
    expect(receipt).toEqual({
      ...v2,
      completeness: undefined,
      relations: undefined,
      limitations: v2?.limitations.filter(code => code !== 'RETRYABLE_WORK_REMAINING'),
    })
    expect(receipt?.events[0]?.assertion.lineage.evidence_refs).toHaveLength(1)
    expect(receipt?.events_continuation_ref).toBe(v2?.events_continuation_ref)
    expect(completeness!.projectObject).toHaveBeenCalledOnce()
    expect(relations!.relations).toHaveBeenCalledOnce()

    const v1 = await service.read({ ...readInput, profile: 'timeline' })
    expect(v1?.schema).toBe('sara.atomic-context-result.v1')
    expect(v1?.limitations).toContain('HISTORICAL_EVENTS_NOT_INCLUDED_IN_V1')
  })

  it('omits the completeness and relations sections entirely without their collaborators', async () => {
    const { service } = createService({})

    const v2 = await service.readV2(readInput)

    expect(v2).not.toHaveProperty('completeness')
    expect(v2).not.toHaveProperty('relations')
    expect(Object.keys(v2 ?? {})).not.toContain('completeness')
    expect(v2?.limitations).toEqual(['CONTRADICTION_ASSERTIONS_OMITTED'])
  })

  it('carries the completeness verdict and derived relations additively on v2', async () => {
    const { service, completeness, relations } = createService({
      completeness: completenessVerdict,
      relations: relationResult([
        relationEntry(),
        relationEntry({
          relationClass: 'superseded_by',
          owner: 'transition',
          relatedUnitId: '30000000-0000-4000-8000-000000000009',
          relatedObjectRefId: null,
          reasonCode: 'contradiction_resolved',
        }),
      ]),
    })

    const v2 = await service.readV2(readInput)

    expect(v2?.schema).toBe('sara.atomic-context-result.v2')
    expect(v2?.completeness).toEqual({
      state: 'retrying',
      conditions: completenessVerdict.conditions,
      bounded: false,
      limitations: ['RETRYABLE_WORK_REMAINING'],
    })
    expect(v2?.relations).toMatchObject({
      schema: 'sara.semantic-unit-relation-view-result.v1',
      coverage: { state: 'complete', returned_count: 2, omitted_count: 0 },
      limitations: [],
    })
    expect(v2?.relations?.entries[0]).toEqual({
      relation_class: 'derived_from',
      owner: 'derivation_source',
      unit_id: '30000000-0000-4000-8000-000000000001',
      related_unit_id: null,
      related_object_ref_id: '20000000-0000-4000-8000-000000000001',
      reason_code: 'origin',
      observed_at: '2026-07-12T10:00:00.000Z',
    })
    // Verdict limitations join the top-level list instead of forming a second vocabulary.
    expect(v2?.limitations).toEqual(
      expect.arrayContaining(['CONTRADICTION_ASSERTIONS_OMITTED', 'RETRYABLE_WORK_REMAINING'])
    )
    expect(completeness?.projectObject).toHaveBeenCalledWith({
      tenantId,
      objectRefId: subject.objectRefId,
      currentSourceHash: hash(90),
    }, undefined)
    expect(relations?.relations).toHaveBeenCalledWith({
      tenantId,
      unitIds: ['30000000-0000-4000-8000-000000000001',
        '30000000-0000-4000-8000-000000000002', '30000000-0000-4000-8000-000000000003'],
      objectRefId: subject.objectRefId,
    })
  })

  it('keeps a failed completeness or relation read from failing the context read', async () => {
    const { service } = createService({
      completeness: {
        state: 'unavailable',
        conditions: {
          planned_segments_terminal: false,
          proposals_reconciled: false,
          current_head_publication_complete: false,
          representations_current: false,
          embedding_index_revision_match: false,
          no_retryable_required_work: false,
        },
        bounded: false,
        limitations: ['COMPLETENESS_UNAVAILABLE'],
      },
      relations: relationResult([], {
        coverage: { state: 'unknown', scannedCount: 0, returnedCount: 0, omittedCount: 0 },
        limitations: ['RELATION_VIEW_UNAVAILABLE'],
      }),
    })

    const v2 = await service.readV2(readInput)

    expect(v2?.completeness?.state).toBe('unavailable')
    expect(v2?.relations?.coverage.state).toBe('unknown')
    expect(v2?.limitations).toEqual(
      expect.arrayContaining(['COMPLETENESS_UNAVAILABLE', 'RELATION_VIEW_UNAVAILABLE'])
    )
    expect(v2?.current.units).toHaveLength(1)
  })

  it('returns every valid relation entry without silently truncating the section', async () => {
    const oversized = Array.from({ length: 130 }, (_, index) =>
      relationEntry({ reasonCode: `origin-${index}` })
    )
    const { service } = createService({ relations: relationResult(oversized) })

    const v2 = await service.readV2(readInput)

    expect(v2?.relations?.entries).toHaveLength(130)
    expect(v2?.relations?.coverage).toMatchObject({ omitted_count: 0, state: 'complete' })
    expect(v2?.relations?.limitations).toEqual([])
  })

  it('drops relation entries the wire contract rejects instead of failing the read', async () => {
    const { service } = createService({
      relations: relationResult([
        relationEntry(),
        relationEntry({ relatedObjectRefId: 'not-a-uuid' }),
        relationEntry({ observedAt: new Date('not-a-date') }),
      ]),
    })

    const v2 = await service.readV2(readInput)

    expect(v2?.relations?.entries).toHaveLength(1)
    expect(v2?.relations?.coverage).toMatchObject({ omitted_count: 2, state: 'partial' })
    expect(v2?.relations?.limitations).toContain('RELATIONS_CONTRACT_REJECTED')
  })

  it('drops relations in v1 and says so only when relations were actually returned', async () => {
    const { service: withRelations } = createService({
      relations: relationResult([relationEntry()]),
    })
    const v1 = await withRelations.read(readInput)

    expect(v1?.schema).toBe('sara.atomic-context-result.v1')
    expect(v1).not.toHaveProperty('relations')
    expect(v1).not.toHaveProperty('completeness')
    expect(v1?.limitations).toContain('RELATIONS_NOT_INCLUDED_IN_V1')

    const { service: withoutEntries } = createService({ relations: relationResult([]) })
    const empty = await withoutEntries.read(readInput)

    expect(empty?.limitations).not.toContain('RELATIONS_NOT_INCLUDED_IN_V1')
  })

  it('passes every visible current unit to the relation view', async () => {
    const many = viewResult()
    many.units = Array.from({ length: 60 }, (_, index) => {
      const hydrated = assertion(index + 100, `value-${index}`)
      return {
        head: {
          ...head(index + 1, 'active'),
          currentUnitId: hydrated.unit.id,
          currentAssessmentId: hydrated.assessment.id,
        },
        unit: hydrated.unit,
        assessment: hydrated.assessment,
        sources: hydrated.sources,
        evidence: hydrated.evidence,
        contestedAssertions: [],
        contestedUnits: [],
        contestedOmittedCount: 0,
      }
    })
    const { service, relations } = createService({ result: many, relations: relationResult([]) })

    await service.readV2({ ...readInput, limit: 100 })

    expect(relations?.relations).toHaveBeenCalledWith(
      expect.objectContaining({ unitIds: expect.any(Array) })
    )
    const call = vi.mocked(relations?.relations as SemanticUnitRelationView['relations']).mock
      .calls[0]?.[0]
    expect(call?.unitIds).toHaveLength(60)
  })
})

describe('historical lookahead through the canonical view and semantic consumer', () => {
  it.each([false, true])(
    'recovers the visible tail while retaining denied-row gaps: denied=%s',
    async (denied) => {
      const assertions = [1, 2].map((id) => ({
        ...assertion(id),
        authorizationSnapshotHash: hash(90),
      }))
      const entries: HistoricalContextPageEntry[] = [
        ...(denied
          ? [{ cursor: 'denied', omissionReason: 'SOURCE_POLICY_FILTERED' as const }]
          : []),
        ...assertions.map((value, index) => ({
          cursor: `event-${index}`,
          row: { assertion: value },
        })),
      ]
      const adapter: AtomicUnitPersistenceAdapter = {
        transaction: vi.fn(),
        readCurrentContext: async () => [],
        readCurrentContextPage: async () => ({ entries: [], exhausted: true }),
        listDependentUnitIds: vi.fn(),
        readSourcePolicy: vi.fn(),
        readHistoricalContextPage: vi.fn(async ({ after, limit }) => {
          const start = after ? entries.findIndex((entry) => entry.cursor === after) + 1 : 0
          return {
            entries: entries.slice(start, start + limit),
            exhausted: start + limit >= entries.length,
          }
        }),
      }
      const view = new AtomicUnitViewService(new AtomicUnitStore(adapter))
      const viewInput = {
        tenantId,
        workspaceKey: TENANT_WORKSPACE_KEY,
        subjects: [subject],
        limit: 1,
      }
      const firstView = await view.historicalEvents(viewInput)
      expect(firstView.events.map((event) => event.eventId)).toEqual([assertions[0]!.unit.id])
      expect(firstView.coverage).toMatchObject({
        state: 'partial',
        scannedEventCount: 2,
        returnedEventCount: 1,
        omittedEventCount: denied ? 1 : 0,
      })
      expect(firstView.continuationRef).toBe('event-0')
      expect(firstView.limitations).toContain('HISTORICAL_EVENT_LIMIT_REACHED')
      const lastView = await view.historicalEvents({
        ...viewInput,
        after: firstView.continuationRef,
      })
      expect(lastView.events.map((event) => event.eventId)).toEqual([assertions[1]!.unit.id])
      expect(lastView.coverage).toMatchObject({
        state: 'complete',
        returnedEventCount: 1,
        omittedEventCount: 0,
      })
      expect(lastView.continuationRef).toBeUndefined()

      const { repository } = createService({})
      const service = new AtomicContextService(view, repository)
      const facade = new AtomicUnitSemanticResolutionFacade(
        service,
        undefined,
        async () => 'atomic-context-isolated-test-secret-32bytes'
      )
      const request = atomicSemanticResolutionRequestSchema.parse({
        schema: 'sara.atomic-semantic-resolution-request.v1',
        server_owned: true,
        actor: {
          tenant_id: tenantId,
          user_id: userId,
          workspace_key: TENANT_WORKSPACE_KEY,
          visibility_policy_revision: 'visibility-v1',
          source_policy_revision: 'source-v1',
          allowed_visibility_scopes: ['tenant'],
          deletion_enforced: true,
          no_ai_usage_enforced: true,
          memory_firewall_enforced: true,
        },
        route: {
          consumer_key: 'chat-context',
          profile_key: 'timeline',
          capability_id: 'atomic-context.read.profile.timeline',
          capability_version: '1.0.0',
          cohort: 'control',
          route_revision: 'route-v1',
        },
        query: { text: 'history', normalized_hash: hash(88) },
        current_refs: [{ object_ref_id: subject.objectRefId, selection_reason: 'active_thread' }],
        working_context: {
          schema: 'sara.working-context.v1',
          items: [],
          omissions: { total_count: 0, reason_codes: [] },
        },
        effective_selectors: { exact: true, relationships: false, vector: false, evidence: 'none' },
        bounds: { max_claims: 1, max_chars: 20000, deadline_ms: 5000 },
      })
      const first = await facade.resolve(request, { profile: 'timeline' })
      expect(first.result.semantic_claims).toHaveLength(1)
      expect(first.result.continuations.historical).toBeTruthy()
      const last = await facade.resolve(
        { ...request, continuations: first.result.continuations },
        { profile: 'timeline' }
      )
      expect(last.result.semantic_claims).toHaveLength(1)
      expect(
        new Set(
          [...first.result.semantic_claims, ...last.result.semantic_claims].map(
            (claim) => claim.claim_id
          )
        )
      ).toEqual(new Set(assertions.map((value) => value.unit.id)))
      expect(last.result.continuations).toEqual({})
      expect(last.result.coverage.historical.status).toBe(denied ? 'partial' : 'complete')
      expect(last.result.status).toBe(denied ? 'partial' : 'complete')
      if (denied)
        expect(last.result.coverage.historical.limitations).toContain('HISTORICAL_EVENTS_OMITTED')
      else expect(last.result.omissions).toEqual([])
      expect(adapter.readHistoricalContextPage).toHaveBeenCalledWith(
        expect.objectContaining({ after: 'event-0' })
      )
    }
  )
})

describe('AtomicContextService mailbox owner scope', () => {
  const ownedMessage = '21000000-0000-4000-8000-000000000001'
  const foreignMessage = '21000000-0000-4000-8000-000000000002'
  const ownedAccount = '22000000-0000-4000-8000-000000000001'

  function onlyReadable(...objectIds: string[]) {
    return (refs: readonly AtomicContextEmailSourceRef[]): AtomicContextEmailSourceAccess => ({
      activeMailboxCount: 1,
      readable: new Set(
        refs.filter((ref) => objectIds.includes(ref.objectId)).map((ref) => emailSourceKey(ref))
      ),
    })
  }

  function withoutMail(result: AtomicUnitCurrentContextResult): AtomicUnitCurrentContextResult {
    const document = <T extends { object: AtomicObjectRef }>(address: T): T => ({
      ...address,
      object: { ...address.object, objectType: 'document' },
    })
    const scrub = (hydrated: AtomicUnitHydratedAssertion): AtomicUnitHydratedAssertion => ({
      ...hydrated,
      sources: hydrated.sources.map(document),
      evidence: hydrated.evidence.map(document),
    })
    return {
      ...result,
      units: result.units.map((entry) => ({
        ...entry,
        sources: entry.sources.map(document),
        evidence: entry.evidence.map(document),
        contestedAssertions: entry.contestedAssertions.map(scrub),
      })),
    }
  }

  async function groupedCurrentFixture() {
    const owner: AtomicObjectRef = {
      objectRefId: '10000000-0000-4000-8000-000000000004',
      objectType: 'user',
      objectId: userId,
    }
    const foreignUser: AtomicObjectRef = {
      objectRefId: '10000000-0000-4000-8000-000000000005',
      objectType: 'user',
      objectId: '10000000-0000-4000-8000-000000000006',
    }
    const foreignMail: AtomicObjectRef = {
      objectRefId: '10000000-0000-4000-8000-000000000007',
      objectType: 'email_message',
      objectId: foreignMessage,
    }
    const noAiObjectId = '10000000-0000-4000-8000-000000000008'
    function currentRow(id: number, ref: AtomicObjectRef, mailId: string): CurrentContextRow {
      const hydrated = assertion(id)
      const currentHead = head(id, 'active')
      return {
        ...hydrated,
        unit: { ...hydrated.unit, subject: ref },
        sources: hydrated.sources.map(source => ({
          ...source,
          object: { ...source.object, objectId: mailId },
        })),
        head: {
          ...currentHead,
          key: { ...currentHead.key, subject: ref },
          currentUnitId: hydrated.unit.id,
          currentAssessmentId: hydrated.assessment.id,
        },
        lineagePolicyState: 'current',
      }
    }
    const shared = currentRow(3, owner, ownedMessage)
    const headsBySubject = new Map([
      [owner.objectRefId, [currentRow(1, owner, ownedMessage), shared]],
      [subject.objectRefId, [
        currentRow(2, subject, foreignMessage),
        shared,
        currentRow(4, foreignUser, ownedMessage),
        currentRow(5, subject, ownedMessage),
      ]],
    ])
    function page({ subjects, after, limit, exactUnitIds }: CurrentContextQuery) {
      const heads = (headsBySubject.get(subjects[0]!.objectRefId) ?? [])
        .filter(row => !after || row.head.key.headKeyHash > after)
        .filter(row => !exactUnitIds || exactUnitIds.includes(row.unit!.id))
      return {
        entries: heads.slice(0, limit).map(row => ({ cursor: row.head.key.headKeyHash, row })),
        exhausted: heads.length < limit,
      }
    }
    const readCurrentContextPages = vi.fn(async (queries: readonly CurrentContextQuery[]) => queries.map(page))
    const adapter = {
      transaction: vi.fn(),
      readCurrentContext: vi.fn(),
      readCurrentContextPage: vi.fn(async (query: CurrentContextQuery) => page(query)),
      readCurrentContextPages,
      listDependentUnitIds: vi.fn(),
      readSourcePolicy: vi.fn(),
    } satisfies AtomicUnitPersistenceAdapter
    const view = new AtomicUnitViewService(new AtomicUnitStore(adapter))
    const readableById = new Map<string, AtomicContextSubjectRecord>(
      [owner, subject, foreignMail].map(ref => [ref.objectRefId, {
        ref,
        sourceHash: hash(90),
        sourceVersion: '1',
        updatedAt: new Date('2026-07-12T13:00:00.000Z'),
      }])
    )
    const { repository } = createService({ emailAccess: onlyReadable(ownedMessage) })
    const resolveReadableSubjects = vi.fn(async ({ objectRefIds }: { objectRefIds: readonly string[] }) =>
      new Map([...readableById].filter(([id]) => objectRefIds.includes(id))))
    const prepared = await repository.readPreparedRequirements({ tenantId, objectRefId: subject.objectRefId, limit: 20 })
    const readPreparedRequirementsForSubjects = vi.fn(async ({ objectRefIds }: { objectRefIds: readonly string[] }) =>
      new Map(objectRefIds.map(id => [id, prepared])))
    const readTenant = vi.fn(async () => ({ forcePartial: false, stale: false, limitations: [] }))
    const service = new AtomicContextService(view, {
      ...repository,
      resolveReadableSubject: async ({ objectRefId }) => readableById.get(objectRefId),
      resolveReadableSubjects,
      readPreparedRequirementsForSubjects,
    }, undefined, { readTenant })
    const input = {
      tenant_id: tenantId,
      user_id: userId,
      limit: 1,
      label_keys: ['initiative.observed_target_date'],
    }
    const subjects = [owner.objectRefId, subject.objectRefId, foreignMail.objectRefId, noAiObjectId]
      .map(object_ref_id => ({ object_ref_id }))
    const coverageScope = { tenantId, userId }
    return { service, input, subjects, coverageScope, owner, foreignMail, noAiObjectId, resolveReadableSubjects,
      readCurrentContextPages, adapter, readPreparedRequirementsForSubjects, repository, readTenant, shared,
      headsBySubject, currentRow, readableById }
  }

  it('matches exact single reads through continuation and rechecks access with each new read', async () => {
    const { service, input, subjects, coverageScope, owner, readCurrentContextPages, readableById } =
      await groupedCurrentFixture()
    const exact = new Map([
      [owner.objectRefId, [assertion(1).unit.id, assertion(3).unit.id]],
      [subject.objectRefId, [assertion(2).unit.id, assertion(4).unit.id, assertion(5).unit.id]],
    ])
    const read = (refs: { object_ref_id: string; after?: string }[]) =>
      service.readV2ExactSubjects({ ...input, subjects: refs }, coverageScope, exact)
    const first = await read(subjects)
    expect(readCurrentContextPages).toHaveBeenCalledOnce()
    expect(readCurrentContextPages.mock.calls[0]![0].map(query => query.exactUnitIds)).toEqual([...exact.values()])
    expect(first.get(owner.objectRefId)?.continuation_ref).toBe(hash(1))
    expect(first.get(subject.objectRefId)?.current.units.map(row => row.assertion.unit_id)).toEqual([assertion(5).unit.id])
    for (const ref of subjects) {
      expect(first.get(ref.object_ref_id)).toEqual(await service.readV2({ ...input, ...ref },
        { ...coverageScope, exactUnitIds: exact.get(ref.object_ref_id) ?? [] }))
    }
    const next = { object_ref_id: owner.objectRefId, after: first.get(owner.objectRefId)!.continuation_ref! }
    expect((await read([next])).get(owner.objectRefId)).toEqual(await service.readV2({ ...input, ...next },
      { ...coverageScope, exactUnitIds: exact.get(owner.objectRefId) }))
    readableById.delete(owner.objectRefId)
    expect((await read(subjects)).get(owner.objectRefId)).toBeUndefined()
    expect((await read(subjects)).get(subject.objectRefId)).toEqual(first.get(subject.objectRefId))
  })

  it('batches current pages and mailbox checks while preserving each subject read and its cursor', async () => {
    const { service, input, subjects, coverageScope, owner, foreignMail, noAiObjectId, resolveReadableSubjects,
      readCurrentContextPages, adapter, readPreparedRequirementsForSubjects, repository, readTenant, shared,
      headsBySubject, currentRow } = await groupedCurrentFixture()
    const first = await service.readV2Subjects({ ...input, subjects }, coverageScope)
    expect(resolveReadableSubjects.mock.calls.map(([lookup]) => lookup.objectRefIds)).toEqual([
      subjects.map(ref => ref.object_ref_id),
      [owner.objectRefId, subject.objectRefId],
    ])
    expect(readCurrentContextPages).toHaveBeenCalledOnce()
    expect(readCurrentContextPages.mock.calls[0]?.[0].map(query => query.subjects[0]?.objectRefId))
      .toEqual([owner.objectRefId, subject.objectRefId])
    expect(adapter.readCurrentContextPage).not.toHaveBeenCalled()
    expect(readPreparedRequirementsForSubjects).toHaveBeenCalledOnce()
    expect(readPreparedRequirementsForSubjects).toHaveBeenCalledWith({
      tenantId,
      objectRefIds: [owner.objectRefId, subject.objectRefId],
      limit: 20,
    })
    expect(repository.readActorEmailSourceAccess).toHaveBeenCalledTimes(2)
    expect(repository.readActorEmailSourceAccess).toHaveBeenLastCalledWith({
      tenantId,
      userId,
      refs: expect.arrayContaining([
        { objectType: 'email_message', objectId: ownedMessage },
        { objectType: 'email_message', objectId: foreignMessage },
      ]),
    })
    expect(first.get(owner.objectRefId)?.continuation_ref).toBe(hash(1))
    expect(first.get(subject.objectRefId)?.continuation_ref).toBe(hash(4))
    expect(first.get(subject.objectRefId)?.status).toBe('partial')
    expect(first.get(foreignMail.objectRefId)).toBeUndefined()
    expect(first.get(noAiObjectId)).toBeUndefined()

    const continuations = subjects.flatMap(ref => {
      const after = first.get(ref.object_ref_id)?.continuation_ref
      return after ? [{ ...ref, after }] : []
    })
    const last = await service.readV2Subjects({ ...input, subjects: continuations }, coverageScope)
    expect(readTenant).toHaveBeenCalledOnce()
    expect(last.get(owner.objectRefId)?.units.map(({ assertion }) => assertion.unit_id)).toEqual([shared.unit!.id])
    expect(last.get(subject.objectRefId)?.units.map(({ assertion: unit }) => unit.unit_id)).toEqual([assertion(5).unit.id])
    for (const [result, refs] of [[first, subjects], [last, continuations]] as const) {
      for (const ref of refs) {
        const single = await service.readV2({ ...input, ...ref })
        if (!single) {
          expect(result.get(ref.object_ref_id)).toBeUndefined()
          continue
        }
        expect(result.get(ref.object_ref_id)).toMatchObject({
          status: single.status,
          units: single.current.units,
          continuation_ref: single.continuation_ref,
          coverage: { continuation_available: single.coverage.continuation_available },
        })
      }
    }

    // This is the Demo shape: initial mailbox omissions leave fewer than 101 readable heads.
    // A single grouped fetch should still fill the 100-unit page and find its lookahead.
    headsBySubject.set(subject.objectRefId, Array.from({ length: 120 }, (_, index) =>
      currentRow(index + 1, subject, index < 19 ? foreignMessage : ownedMessage)))
    readCurrentContextPages.mockClear()
    const large = { ...input, limit: 100 }
    const ref = { object_ref_id: subject.objectRefId }
    const groupedPage = (await service.readV2Subjects({ ...large, subjects: [ref] })).get(ref.object_ref_id)
    expect(readCurrentContextPages).toHaveBeenCalledOnce()
    expect(groupedPage?.units).toHaveLength(100)
    expect(groupedPage?.continuation_ref).toBe(hash(119))
    const singlePage = await service.readV2({ ...large, ...ref })
    expect(groupedPage?.units).toEqual(singlePage?.current.units)
    expect(groupedPage?.status).toBe(singlePage?.status)
    expect(groupedPage?.continuation_ref).toBe(singlePage?.continuation_ref)
  })

  it('withholds a current unit whose lineage reads another member mailbox and says so', async () => {
    const { service, repository } = createService({
      emailAccess: onlyReadable('message-2', 'message-3'),
    })

    const context = await service.read(readInput)

    expect(repository.readActorEmailSourceAccess).toHaveBeenCalledOnce()
    expect(repository.readActorEmailSourceAccess).toHaveBeenCalledWith({
      tenantId,
      userId,
      refs: expect.arrayContaining([
        { objectType: 'email_message', objectId: 'message-1' },
        { objectType: 'email_message', objectId: 'message-2' },
        { objectType: 'email_message', objectId: 'message-3' },
      ]),
    })
    expect(context?.units).toEqual([])
    expect(context?.contradictions).toHaveLength(1)
    expect(context?.status).toBe('partial')
    expect(context?.omissions.policy_filtered_count).toBe(1)
    expect(context?.coverage.missing_sources).toContainEqual({
      reason_code: 'SOURCE_POLICY_FILTERED',
      count: 1,
    })
    expect(context?.limitations).toContain(EMAIL_UNITS_OUTSIDE_ACTOR_MAILBOXES)
    expect(JSON.stringify(context)).not.toContain('message-1')
    expect(JSON.stringify(context)).not.toContain('30000000-0000-4000-8000-000000000001')
  })

  it('withholds a contested head whole once fewer than two readable assertions remain', async () => {
    const { service } = createService({ emailAccess: onlyReadable('message-1', 'message-2') })

    const context = await service.read(readInput)

    expect(context?.units).toHaveLength(1)
    expect(context?.contradictions).toEqual([])
    expect(JSON.stringify(context)).not.toContain('message-3')
    expect(context?.limitations).toContain(EMAIL_UNITS_OUTSIDE_ACTOR_MAILBOXES)
  })

  it('reads no email-derived unit for a user without an active mailbox and never answers as empty success', async () => {
    const { service } = createService({
      emailAccess: () => ({ activeMailboxCount: 0, readable: new Set() }),
    })

    const context = await service.read(readInput)

    expect(context?.units).toEqual([])
    expect(context?.contradictions).toEqual([])
    expect(context?.status).toBe('partial')
    expect(context?.limitations).toContain(EMAIL_UNITS_NO_ACTIVE_MAILBOX)
    expect(context?.limitations).not.toContain(EMAIL_UNITS_OUTSIDE_ACTOR_MAILBOXES)
  })

  it('leaves units without mail lineage untouched and asks nothing about mailboxes', async () => {
    const { service, repository } = createService({
      result: withoutMail(viewResult()),
      emailAccess: () => {
        throw new Error('a read without mail lineage must not look up mailboxes')
      },
    })
    const { service: baseline } = createService({ result: withoutMail(viewResult()) })

    const context = await service.read(readInput)

    expect(repository.readActorEmailSourceAccess).not.toHaveBeenCalled()
    expect(context).toEqual(await baseline.read(readInput))
    expect(context?.units).toHaveLength(1)
    expect(context?.contradictions).toHaveLength(1)
    expect(context?.limitations).not.toContain(EMAIL_UNITS_OUTSIDE_ACTOR_MAILBOXES)
  })

  it('answers a mail subject in another member mailbox exactly like a missing one', async () => {
    const mailSubject: AtomicObjectRef = {
      objectRefId: subject.objectRefId,
      objectType: 'email_message',
      objectId: foreignMessage,
    }
    const { service, view, repository } = createService({
      subjectRef: mailSubject,
      emailAccess: onlyReadable(ownedMessage),
    })

    await expect(service.readV2(readInput)).resolves.toBeUndefined()
    expect(repository.readActorEmailSourceAccess).toHaveBeenCalledWith({
      tenantId,
      userId,
      refs: [{ objectType: 'email_message', objectId: foreignMessage }],
    })
    expect(view.currentContext).not.toHaveBeenCalled()
    expect(repository.readPreparedRequirements).not.toHaveBeenCalled()
  })

  it('reads a mail subject in the acting user own mailbox', async () => {
    const { service, view } = createService({
      subjectRef: {
        objectRefId: subject.objectRefId,
        objectType: 'email_message',
        objectId: ownedMessage,
      },
      emailAccess: onlyReadable(ownedMessage, 'message-1', 'message-2', 'message-3'),
    })

    const context = await service.read(readInput)

    expect(view.currentContext).toHaveBeenCalledOnce()
    expect(context?.subject_refs[0]).toMatchObject({ object_id: ownedMessage })
    expect(context?.units).toHaveLength(1)
  })

  it('refuses a read without an acting user before any repository statement', async () => {
    const { service, view, repository } = createService({})

    await expect(
      service.read({ ...readInput, user_id: undefined as unknown as string })
    ).rejects.toMatchObject({ name: 'ZodError' })
    expect(repository.resolveReadableSubject).not.toHaveBeenCalled()
    expect(repository.readActorEmailSourceAccess).not.toHaveBeenCalled()
    expect(view.currentContext).not.toHaveBeenCalled()
  })

  it.each([false, true])('withholds a historical event from another member mailbox, exact receipt=%s', async exact => {
    const event = assertion(8, 'Foreign mailbox value.')
    const { service } = createService({
      result: withoutMail(profileFixture()),
      emailAccess: onlyReadable(),
      historical: {
        schema: 'sara.atomic-unit-historical-context-result.v1',
        events: [{ eventId: event.unit.id, observedAt: event.unit.observedAt, assertion: event }],
        omittedCount: 0,
        coverage: {
          state: 'complete',
          scannedEventCount: 1,
          returnedEventCount: 1,
          omittedEventCount: 0,
          scanBoundReached: false,
        },
        freshness: { state: 'current' },
        limitations: [],
      },
    })

    const v2 = await service.readV2({ ...readInput, profile: 'timeline' }, exact ? {
      tenantId, userId, exactUnitIds: [event.unit.id], receiptMode: 'owner-decision',
    } : undefined)

    expect(v2?.events).toEqual([])
    expect(v2?.coverage.omitted_event_count).toBe(1)
    expect(v2?.status).toBe('partial')
    expect(v2?.limitations).toContain(EMAIL_UNITS_OUTSIDE_ACTOR_MAILBOXES)
    expect(JSON.stringify(v2)).not.toContain('Foreign mailbox value.')
  })

  it('looks up the acting user active mailboxes and scopes every mail lookup to them', async () => {
    const attachment = '23000000-0000-4000-8000-000000000001'
    const { db, queries } = createRecordingKysely((index) =>
      index === 0
        ? [{ id: ownedAccount }]
        : [{ object_type: 'email_message', object_id: ownedMessage }]
    )
    try {
      const access = await new KyselyAtomicContextRepository(db).readActorEmailSourceAccess({
        tenantId,
        userId,
        refs: [
          { objectType: 'email_message', objectId: ownedMessage },
          { objectType: 'email_message', objectId: foreignMessage },
          { objectType: 'email_attachment', objectId: attachment },
          { objectType: 'email_thread', objectId: 'not-a-row-id' },
        ],
      })

      expect(queries).toHaveLength(2)
      expect(queries[0]!.sql).toContain('FROM public.integration_account ia')
      expect(queries[0]!.sql).toContain('ia.user_id =')
      expect(queries[0]!.sql).toContain("ia.status = 'active'")
      expect(queries[0]!.parameters).toEqual([tenantId, userId])
      expect(queries[1]!.sql).toContain('"public"."email_message"')
      expect(queries[1]!.sql).toContain('"public"."email_attachment"')
      expect(queries[1]!.sql).not.toContain('email_thread')
      expect(queries[1]!.sql).toContain('UNION ALL')
      expect(queries[1]!.sql.match(/mail\.user_id = \$\d+::uuid/g)).toHaveLength(2)
      expect(queries[1]!.sql.match(/mail\.source_account_id = ANY\(ARRAY\[/g)).toHaveLength(2)
      expect(queries[1]!.parameters).toEqual(
        expect.arrayContaining([tenantId, userId, ownedAccount, ownedMessage, foreignMessage])
      )
      expect(queries[1]!.parameters).not.toContain('not-a-row-id')
      expect(access).toEqual({
        activeMailboxCount: 1,
        readable: new Set([`email_message:${ownedMessage}`]),
      })
    } finally {
      await db.destroy()
    }
  })

  it('issues no mail statement when the acting user has no active mailbox', async () => {
    const { db, queries } = createRecordingKysely(() => [])
    try {
      const access = await new KyselyAtomicContextRepository(db).readActorEmailSourceAccess({
        tenantId,
        userId,
        refs: [{ objectType: 'email_message', objectId: ownedMessage }],
      })

      expect(access).toEqual({ activeMailboxCount: 0, readable: new Set() })
      expect(queries).toHaveLength(1)
      expect(queries[0]!.sql).toContain('integration_account')
      expect(queries[0]!.sql).not.toContain('email_message')
    } finally {
      await db.destroy()
    }
  })

  it('reads no mail for a malformed acting user and issues no statement for mail-only refs', async () => {
    const { db, queries } = createRecordingKysely(() => [])
    try {
      const access = await new KyselyAtomicContextRepository(db).readActorEmailSourceAccess({
        tenantId,
        userId: 'not-a-user',
        refs: [{ objectType: 'email_message', objectId: ownedMessage }],
      })

      expect(access).toEqual({ activeMailboxCount: 0, readable: new Set() })
      expect(queries).toHaveLength(0)
    } finally {
      await db.destroy()
    }
  })

  describe('mail-attachment assets', () => {
    const workspaceAsset = '24000000-0000-4000-8000-000000000001'
    const foreignAttachmentVersion = '24000000-0000-4000-8000-000000000002'

    function assetLineage(result: AtomicUnitCurrentContextResult, objectId: string) {
      const asset = <T extends { object: AtomicObjectRef }>(address: T): T => ({
        ...address,
        object: { ...address.object, objectType: 'asset_version', objectId },
      })
      return {
        ...result,
        units: result.units.map((entry) => ({
          ...entry,
          sources: entry.sources.map(asset),
          evidence: entry.evidence.map(asset),
          contestedAssertions: entry.contestedAssertions.map((hydrated) => ({
            ...hydrated,
            sources: hydrated.sources.map(asset),
            evidence: hydrated.evidence.map(asset),
          })),
        })),
      }
    }

    it("withholds DAM units derived from another member's mail attachment", async () => {
      const { service, repository } = createService({
        result: assetLineage(viewResult(), foreignAttachmentVersion),
        emailAccess: onlyReadable(workspaceAsset),
      })

      const context = await service.read(readInput)

      expect(repository.readActorEmailSourceAccess).toHaveBeenCalledWith({
        tenantId,
        userId,
        refs: [{ objectType: 'asset_version', objectId: foreignAttachmentVersion }],
      })
      expect(context?.units).toEqual([])
      expect(context?.contradictions).toEqual([])
      expect(context?.status).toBe('partial')
      expect(context?.limitations).toContain(EMAIL_UNITS_OUTSIDE_ACTOR_MAILBOXES)
    })

    it('keeps DAM units of a workspace document, even for a reader without any mailbox', async () => {
      const result = assetLineage(viewResult(), workspaceAsset)
      const { service } = createService({
        result,
        emailAccess: (refs) => ({
          activeMailboxCount: 0,
          readable: new Set(refs.map((ref) => emailSourceKey(ref))),
        }),
      })
      const { service: baseline } = createService({ result })

      const context = await service.read(readInput)

      expect(context?.units).toHaveLength(1)
      expect(context?.contradictions).toHaveLength(1)
      expect(context?.limitations).not.toContain(EMAIL_UNITS_NO_ACTIVE_MAILBOX)
      expect(context).toEqual(await baseline.read(readInput))
    })

    it("answers another member's attachment version subject exactly like a missing one", async () => {
      const { service, view } = createService({
        subjectRef: {
          objectRefId: subject.objectRefId,
          objectType: 'asset_version',
          objectId: foreignAttachmentVersion,
        },
        emailAccess: onlyReadable(),
      })

      await expect(service.readV2(readInput)).resolves.toBeUndefined()
      expect(view.currentContext).not.toHaveBeenCalled()
    })

    it('resolves asset refs without a mailbox: workspace documents only, no ownership arm', async () => {
      const { db, queries } = createRecordingKysely((index) =>
        index === 0 ? [] : [{ object_type: 'asset', object_id: workspaceAsset }]
      )
      try {
        const access = await new KyselyAtomicContextRepository(db).readActorEmailSourceAccess({
          tenantId,
          userId,
          refs: [
            { objectType: 'asset', objectId: workspaceAsset },
            { objectType: 'asset_version', objectId: foreignAttachmentVersion },
            { objectType: 'email_message', objectId: ownedMessage },
          ],
        })

        expect(queries).toHaveLength(2)
        expect(queries[0]!.sql).toContain('integration_account')
        const assets = queries[1]!
        expect(assets.sql).not.toContain('FROM "public"."email_message" mail')
        expect(assets.sql).toContain('FROM public.email_attachment mail_attachment')
        expect(assets.sql).toContain('mail_attachment.tenant_id = $')
        // Correlated per asset, never a tenant-wide list of attachment assets.
        expect(assets.sql).toContain('mail_attachment.asset_id = "scoped_asset"."id"')
        expect(assets.sql).toContain('mail_asset_source.asset_id = "scoped_asset"."id"')
        expect(assets.sql).not.toContain('asset_id IS NOT NULL')
        expect(assets.sql).not.toMatch(/"id" IN \(/)
        expect(assets.sql).toContain("source_parent_type IN ('email_message', 'email_attachment')")
        expect(assets.sql).toContain('scoped_asset.tenant_id = $')
        expect(assets.sql).toContain('FROM public.asset_versions scoped_version')
        expect(assets.sql).toContain('COALESCE(NOT')
        expect(assets.sql).not.toContain('owned_message')
        expect(assets.parameters).toEqual(
          expect.arrayContaining([tenantId, workspaceAsset, foreignAttachmentVersion])
        )
        expect(assets.parameters).not.toContain(ownedMessage)
        expect(access).toEqual({
          activeMailboxCount: 0,
          readable: new Set([`asset:${workspaceAsset}`]),
        })
      } finally {
        await db.destroy()
      }
    })

    it("resolves asset refs for an owner through the parent email's mailbox", async () => {
      const { db, queries } = createRecordingKysely((index) =>
        index === 0 ? [{ id: ownedAccount }] : []
      )
      try {
        await new KyselyAtomicContextRepository(db).readActorEmailSourceAccess({
          tenantId,
          userId,
          refs: [{ objectType: 'asset_version', objectId: foreignAttachmentVersion }],
        })

        expect(queries).toHaveLength(2)
        const assets = queries[1]!.sql
        expect(assets).toContain('owned_message.user_id = $')
        expect(assets).toContain('owned_attachment.asset_id = "scoped_asset"."id"')
        expect(assets).toContain('ON owned_message.id = owned_attachment.email_message_id')
        expect(assets).toContain('ON owned_message.id = owned_source.source_parent_id')
        expect(assets.match(/owned_source\.asset_id = "scoped_asset"\."id"/g)).toHaveLength(2)
        expect(assets).not.toContain('asset_id IS NOT NULL')
        expect(assets).toMatch(/owned_message\.source_account_id = ANY\(ARRAY\[\$\d+\]::uuid\[\]\)/)
        expect(assets).toContain("owned_source.source_parent_type = 'email_message'")
        expect(assets).toContain("owned_source.source_parent_type = 'email_attachment'")
        expect(queries[1]!.parameters).toEqual(
          expect.arrayContaining([tenantId, userId, ownedAccount, foreignAttachmentVersion])
        )
      } finally {
        await db.destroy()
      }
    })

    it('resolves asset refs even without a usable acting user', async () => {
      const { db, queries } = createRecordingKysely(() => [])
      try {
        const access = await new KyselyAtomicContextRepository(db).readActorEmailSourceAccess({
          tenantId,
          userId: 'not-a-user',
          refs: [{ objectType: 'asset', objectId: workspaceAsset }],
        })

        expect(queries).toHaveLength(1)
        expect(queries[0]!.sql).not.toContain('integration_account')
        expect(queries[0]!.sql).not.toContain('owned_message')
        expect(access.activeMailboxCount).toBe(0)
      } finally {
        await db.destroy()
      }
    })
  })
})
