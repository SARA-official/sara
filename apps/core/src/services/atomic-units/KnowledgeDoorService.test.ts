import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Database } from '../../config/database'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { AtomicUnitStore, TENANT_WORKSPACE_KEY, type AtomicUnitHeadRecord, type AtomicUnitRecord, type AtomicUnitTransaction, type AtomicUnitTransitionRecord } from './AtomicUnitStore'
import { KnowledgeDoorService } from './KnowledgeDoorService'
// The store must initialize before loading the before-action reader and its gateways in Vitest.
import { recordStepTiming } from '../../ai-employees/canonical/runtime/stepTimings'
import { SARA_OWNER_TENANT_ID } from '../../config/ownerTenant'
import { readDevelopmentKnowledgeBeforeAction } from '../read-adapters/DevelopmentKnowledgeBeforeAction'
import { KnowledgeAtomicReadGateway } from '../read-adapters/KnowledgeAtomicReadGateway'

const tenantId = '10000000-0000-4000-8000-000000000001'
const userId = '20000000-0000-4000-8000-000000000001'
const unitId = '30000000-0000-4000-8000-000000000001'
const otherUnitId = '30000000-0000-4000-8000-000000000002'
const occurredAt = '2026-11-25T18:43:06.034217Z'
const now = new Date('2026-12-07T12:00:00Z')
const body = {
  schema: 'sara.knowledge-door.retract.v1', category: 'dev',
  target: { source_event: 'evt_22f7df75f507c2ad9ad888fe2a7bd1aa' },
  occurred_at: occurredAt, idempotency_key: 'ledger-withdrawal',
}
const subject = { objectRefId: unitId, objectType: 'dev_topic', objectId: unitId } as const
const head: AtomicUnitHeadRecord = {
  key: { tenantId, workspaceKey: TENANT_WORKSPACE_KEY, subject, primaryScope: subject,
    labelKey: 'dev.rule', labelMajorVersion: 1, cardinalityKey: 'test/rule', headKeyHash: 'ab'.repeat(32) },
  currentUnitId: unitId, currentAssessmentId: otherUnitId,
  exposureState: 'active', headVersion: 4, winningOperationId: otherUnitId, updatedAt: now,
}

function fixture(options: {
  unit?: string | null
  prior?: { unit_id: string; same_time: boolean }
  head?: AtomicUnitHeadRecord | null
  fenceLost?: boolean
} = {}) {
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({
    async executeQuery({ sql, parameters }: CompiledQuery) {
      if (sql.includes('WITH prior AS MATERIALIZED')) return { rows: [{ mode: null, ids: null, edges: null }] }
      if (sql.includes("set_config('app.atomic_unit_visibility_mode'")) return { rows: [] }
      if (sql.includes('named_plan:knowledge_rule_status_v1')) {
        expect(parameters).toEqual([tenantId, TENANT_WORKSPACE_KEY, ['first', 'second']])
        expect(sql).toContain('FROM public.atomic_unit u')
        expect(sql).toContain("CASE WHEN (SELECT current_user='sara_app' AND row_security_active('public.atomic_unit'::regclass))")
        expect(sql).toContain('THEN true ELSE public.atomic_unit_visible_v1(u.tenant_id,u.workspace_key,u.id) END')
        for (const alias of ['successor', 'continuing']) {
          // Under active sara_app RLS the table policy already enforces blocked refs; keep the
          // explicit visibility call only for roles whose atomic_unit access has no RLS.
          expect(sql).toContain(`CASE WHEN (SELECT current_user='sara_app' AND row_security_active('public.atomic_unit'::regclass))\n              THEN true ELSE public.atomic_unit_visible_v1(${alias}.tenant_id,${alias}.workspace_key,${alias}.id) END`)
          expect(sql).not.toContain(`and public.atomic_unit_visible_v1(${alias}.tenant_id`)
        }
        return { rows: [] }
      }
      if (sql.includes('from "user_roles"')) return { rows: [{ role: 'user' }] }
      if (sql.includes('from "atomic_unit" as "u"')) {
        expect(parameters).toEqual(expect.arrayContaining([tenantId, TENANT_WORKSPACE_KEY, 'dev.%']))
        expect(sql).toContain('public.atomic_unit_visible_v1')
        return { rows: options.unit === null ? [] : [{ id: options.unit ?? unitId }] }
      }
      if (sql.includes('pg_advisory_xact_lock')) return { rows: [] }
      if (sql.includes('as "same_time"')) {
        expect(parameters).toContain(occurredAt)
        return { rows: options.prior ? [options.prior] : [] }
      }
      if (sql.includes('from "atomic_unit_transition"')) return { rows: [{ next_state: 'inactive', transition_type: 'created' }] }
      if (sql.includes('transaction_timestamp()')) return { rows: [{ now }] }
      throw new Error(`Unexpected fixture query: ${sql}`)
    },
    streamQuery(): never { throw new Error('Unexpected streamed query') },
  } as Awaited<ReturnType<DummyDriver['acquireConnection']>>)
  const db = new Kysely<Database>({ dialect: {
    createDriver: () => driver, createAdapter: () => new PostgresAdapter(),
    createIntrospector: client => new PostgresIntrospector(client), createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
  const store = {
    nextTransitionSequence: vi.fn(async () => 6),
    listHeadsForUnit: vi.fn(async () => options.head === null ? [] : [options.head ?? head]),
    appendTransition: vi.fn(async () => 'inserted'),
    compareAndSetHead: vi.fn(async () => options.fenceLost ? undefined : head),
  }
  vi.spyOn(AtomicUnitStore.prototype, 'transaction').mockImplementation(work =>
    work(store as unknown as AtomicUnitTransaction))
  const retract = (input: unknown = body) => runWithDatabaseTenantContext({ tenantId, userId }, () =>
    new KnowledgeDoorService(db).retract(input))
  return { retract, store, db }
}

afterEach(() => vi.restoreAllMocks())

it('binds rule keys together and relies on active application RLS only for the main rule', async () => {
  const { db } = fixture()
  const result = await runWithDatabaseTenantContext({ tenantId, userId }, () =>
    new KnowledgeDoorService(db).object({ schema: 'sara.knowledge-door.rules.v1', category: 'dev', keys: ['first', 'second'] }))
  expect(result).toEqual({ records: [] })
})

describe('before-action batch transport', () => {
  const ref = 'atomic_unit:' + unitId
  const next = 'atomic_unit:' + otherUnitId
  const query = { question: 'first', objects: [] }
  const input = { schema: 'sara.knowledge-door.batch.v1', category: 'dev', role: 'planner', queries: [query] }
  function batchFixture() {
    const door = new KnowledgeDoorService({} as Kysely<Database>)
    let revision = 'original'
    let revoked = false
    const gateway = vi.spyOn(KnowledgeAtomicReadGateway.prototype, 'read').mockImplementation(async request => {
      const order = request.question === 'other' ? [next] : [ref, next]
      const after = request.developmentPage?.afterRef
      const refs = request.developmentReplayRefs ?? (after ? [next] : order.slice(0, 1))
      return {
        records: refs.filter(id => !revoked || id !== ref).map(id => ({
          ref: id, value: { value: id === ref ? 'complete wording' : 'different wording' },
          sources: [{ source_ref: 'dev_ledger_event:test', source_version: 3 }],
        })),
        revision, examinedCount: order.length, omittedCount: 0,
        participation: { considered: 0, without_units: 0, unresolved: 0 },
        developmentPage: { remaining: after ? 0 : order.length - 1, orderedRefs: order, contextRefs: order,
          nextRef: !after && order.length > 1 ? ref : undefined },
      }
    })
    const send = (body: unknown, id: string, session = 'one', interrupted = false) =>
      runWithDatabaseTenantContext({ tenantId: SARA_OWNER_TENANT_ID, userId }, () =>
        door.searchBatch(body, id, session, finish => { if (!interrupted) { finish(); finish() } }))
    return { send, gateway, revoke() { revoked = true }, change() { revision = 'changed' } }
  }

  it('joins a timed-out search, rechecks IDs and hydrates only missing text under the same revision', async () => {
    const f = batchFixture()
    const cold = await f.send({ ...input, queries: [query, query] }, 'original', 'one', true)
    expect(cold.pages).toHaveLength(2)
    const page = cold.pages[0]!
    expect(page).toMatchObject({ total_count: 2, records: [{ ref, version: '3', wording: 'complete wording' }] })
    const warm = await f.send({ ...input, known_checksums: [page.records[0]!.checksum] }, 'retry')
    expect(warm.pages[0]!.records[0]).not.toHaveProperty('wording')
    expect(warm.resumed).toEqual([{ read_id: 'original', refs: [ref], records: [] }])
    expect(f.gateway.mock.calls.filter(([request]) => !request.developmentReplayRefs)).toHaveLength(1)
    const more = { ...input, queries: [{ ...query, cursor: page.cursor }] }
    expect((await f.send(more, 'second')).pages[0]).toMatchObject({
      total_count: 2, cursor: null, revision: page.revision, records: [{ ref: next, wording: 'different wording' }],
    })
    await expect(f.send(more, 'foreign', 'two')).rejects.toMatchObject({ code: 'STALE_CURSOR' })
    f.change()
    await expect(f.send(more, 'changed')).rejects.toMatchObject({ code: 'STALE_CURSOR' })
  })

  it('keeps an unrelated read open, isolates recipients and roles and resumes a changed question only once', async () => {
    const f = batchFixture()
    await f.send(input, 'late', 'one', true)
    const follow = { ...input, queries: [{ ...query, question: 'follow-up' }] }
    expect((await f.send(follow, 'foreign', 'two')).resumed).toEqual([])
    expect((await f.send({ ...follow, role: 'dm' }, 'foreign-role')).resumed).toEqual([])
    expect((await f.send({ ...input, queries: [{ ...query, question: 'other' }] }, 'other')).resumed).toEqual([])
    expect((await f.send(follow, 'related')).resumed).toEqual([{ read_id: 'late', refs: [ref], records: [] }])
    expect((await f.send(follow, 'again')).resumed).toEqual([])
  })

  it('discards revoked late text even when the recipient knows its checksum', async () => {
    const f = batchFixture()
    const cold = await f.send(input, 'late', 'one', true)
    f.revoke()
    const known_checksums = [cold.pages[0]!.records[0]!.checksum]
    const unrelated = await f.send({ ...input, known_checksums,
      queries: [{ ...query, question: 'other' }] }, 'other')
    expect(unrelated.resumed).toEqual([])
    expect(unrelated.discarded).toEqual([])
    expect(JSON.stringify(unrelated)).not.toContain('complete wording')
    expect(f.gateway.mock.calls.some(([request]) => request.developmentReplayRefs)).toBe(false)
    const response = await f.send({ ...input, known_checksums,
      queries: [{ ...query, question: 'follow-up' }] }, 'follow-up')
    expect(f.gateway.mock.calls.at(-1)?.[0].developmentReplayRefs).toEqual([ref])
    expect(response.discarded).toEqual([{ read_id: 'late', reason: 'revoked_or_superseded', count: 1 }])
    expect(response.resumed).toEqual([])
    expect(JSON.stringify(response)).not.toContain('complete wording')
  })
})

describe('development topic search timings', () => {
  it('reports only the current search vocabulary span, distinguishing zero and missing', async () => {
    const key = 'knowledge.atomic.vocabulary_match_ms'
    vi.spyOn(KnowledgeAtomicReadGateway.prototype, 'read').mockImplementation(async ({ question }) => {
      if (question !== 'missing') recordStepTiming(key, question === 'zero' ? 0 : 7)
      recordStepTiming('knowledge.atomic.rank_ms', 42)
      await Promise.resolve()
      return { records: [], revision: 'same-snapshot', examinedCount: 3, omittedCount: 0,
        participation: { considered: 0, without_units: 0, unresolved: 0 } }
    })
    const door = new KnowledgeDoorService({} as Kysely<Database>)
    const results = await runWithDatabaseTenantContext({ tenantId: SARA_OWNER_TENANT_ID, userId }, () =>
      Promise.all(['measured', 'zero', 'missing'].map(question =>
        door.search({ schema: 'sara.knowledge-door.search.v1', category: 'dev', question }))))
    for (const [index, duration] of [7, 0, null].entries()) {
      expect(results[index]).toMatchObject({ records: [], complete: true, revision: 'same-snapshot' })
      expect(results[index]).toHaveProperty('runtime_timings', { [key]: duration })
    }
  })

  it.each([1, 40, 101])('passes %i explicit keys to one read and keeps the returned order', async count => {
    const refs = Array.from({ length: count }, (_, i) => 'atomic_unit:10000000-0000-4000-8000-' + String(i+1).padStart(12, '0'))
    const objects = refs.map(key => ({ type: 'object', key }))
    const gateway = vi.spyOn(KnowledgeAtomicReadGateway.prototype, 'read').mockResolvedValue({
      records: [...refs].reverse().map(ref => ({ ref, sources: [{ source_ref: 'dev_ledger_event:test' }] })),
      revision: 'same-page', examinedCount: count, omittedCount: 0,
      participation: { considered: 0, without_units: 0, unresolved: 0 },
    })
    const actor = { tenantId: SARA_OWNER_TENANT_ID, userId }
    const result = await runWithDatabaseTenantContext(actor, () => new KnowledgeDoorService({} as Kysely<Database>)
      .search({ schema: 'sara.knowledge-door.before-action.v1', category: 'dev', role: 'planner', question: '', objects }))
    expect(gateway).toHaveBeenCalledTimes(1)
    expect(gateway.mock.calls[0]![0].developmentRelevance).toMatchObject({ objects })
    expect(result.records.map(record => record.ref)).toEqual([...refs].reverse())
  })

  it('logs four phases for an empty-object read and preserves the ordered response', async () => {
    const request = {
      schema: 'sara.knowledge-door.before-action.v1', category: 'dev',
      role: 'lane:kern-g', question: 'Shipment status', objects: [],
    }
    const db = {} as Kysely<Database>
    const refs = ['atomic_unit:binding', 'atomic_unit:text']
    vi.spyOn(KnowledgeAtomicReadGateway.prototype, 'read').mockImplementation(async () => {
      recordStepTiming('knowledge.atomic.snapshot_ms', 21)
      recordStepTiming('knowledge.atomic.vocabulary_match_ms', 7)
      recordStepTiming('knowledge.atomic.rank_ms', 2)
      recordStepTiming('knowledge.atomic.page_build_ms', 3)
      recordStepTiming('knowledge.atomic.chat_origins_ms', 1)
      return {
        records: refs.map(ref => ({ ref, sources: [{ source_ref: 'dev_ledger_event:test' }] })),
        revision: 'same-snapshot', examinedCount: 3, omittedCount: 0,
        participation: { considered: 0, without_units: 0, unresolved: 0 },
        developmentPage: { remaining: 1, nextRef: refs[1] },
      }
    })
    const log = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    const actor = { tenantId: SARA_OWNER_TENANT_ID, userId }
    const withoutTimings = await runWithDatabaseTenantContext(actor, () =>
      readDevelopmentKnowledgeBeforeAction(db, request))
    const withTimings = await runWithDatabaseTenantContext(actor, () => new KnowledgeDoorService(db).search(request))

    expect(withoutTimings.records.map(record => record.ref)).toEqual(refs)
    expect(JSON.stringify(withTimings)).toBe(JSON.stringify(withoutTimings))
    expect(log).toHaveBeenCalledTimes(2)
    const [before, after] = log.mock.calls.map(([line]) => JSON.parse(line.slice('dev_knowledge_read '.length)))
    expect(before).not.toHaveProperty('runtime_timings')
    expect(after.runtime_timings).toEqual({
      'knowledge.atomic.admitted_set_ms': 8,
      'knowledge.atomic.vocabulary_match_ms': 7,
      'knowledge.atomic.rank_ms': 2,
      'knowledge.atomic.page_build_ms': expect.any(Number),
    })
    expect(after.runtime_timings['knowledge.atomic.page_build_ms']).toBeGreaterThanOrEqual(4)
  })
})

describe('development knowledge withdrawal', () => {
  it('records an invalidated root and clears the active head with the exact source instant', async () => {
    const { retract, store } = fixture()
    await expect(retract()).resolves.toMatchObject({ outcome: 'retracted', status: 'retracted', unit_id: unitId })
    expect(store.appendTransition).toHaveBeenNthCalledWith(1, expect.objectContaining({
      tenantId, unitId, sequence: 6, previousState: 'inactive', nextState: 'invalidated',
      transitionType: 'user_retract', reasonCode: 'USER_WITHDRAW', effectiveAt: occurredAt, createdAt: now,
    }))
    expect(store.appendTransition).toHaveBeenNthCalledWith(2, expect.objectContaining({
      sequence: 7, previousState: 'active', nextState: 'inactive', transitionType: 'user_retract',
      effectiveAt: occurredAt, expectedHeadVersion: 4, resultingHeadVersion: 5, priorHeadUnitId: unitId,
    }))
    expect(store.compareAndSetHead).toHaveBeenCalledWith({ key: head.key, expectedVersion: 4,
      next: { exposureState: 'inactive', winningOperationId: expect.any(String), updatedAt: now } })
  })

  it('withdraws a headless assertion by its unit ID', async () => {
    const { retract, store } = fixture({ head: null })
    await expect(retract({ ...body, target: { unit_id: unitId } })).resolves.toMatchObject({ outcome: 'retracted' })
    expect(store.appendTransition).toHaveBeenCalledTimes(1)
    expect(store.compareAndSetHead).not.toHaveBeenCalled()
  })

  it('returns the original result on exact replay without writing another transition', async () => {
    const { retract, store } = fixture({ prior: { unit_id: unitId, same_time: true } })
    await expect(retract()).resolves.toMatchObject({ outcome: 'exists', unit_id: unitId })
    expect(store.appendTransition).not.toHaveBeenCalled()
  })

  it.each([{ unit_id: otherUnitId, same_time: true }, { unit_id: unitId, same_time: false }])(
    'rejects the same key with a different target or event instant', async prior => {
      const { retract, store } = fixture({ prior })
      await expect(retract()).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', statusCode: 409 })
      expect(store.appendTransition).not.toHaveBeenCalled()
    })

  it('rejects a target outside the visible development population', async () => {
    const { retract, store } = fixture({ unit: null })
    await expect(retract()).rejects.toMatchObject({ code: 'RETRACT_TARGET_NOT_FOUND' })
    expect(store.appendTransition).not.toHaveBeenCalled()
  })

  it('fails the transaction when a current head fence is lost', async () => {
    const { retract } = fixture({ fenceLost: true })
    await expect(retract()).rejects.toMatchObject({ code: 'RETRACT_HEAD_CONFLICT', statusCode: 409 })
  })
})

function fixReplacementFixture(options: { matchingIssue?: boolean; lostFence?: boolean } = {}) {
  const fixSubject = { ...subject, objectRefId: otherUnitId, objectId: otherUnitId }
  const issueId = 'issue-182'
  const eventId = 'evt_07cef84770a344f985a835a3283b9f7f'
  const fixHead: AtomicUnitHeadRecord = { ...head, currentUnitId: otherUnitId,
    key: { ...head.key, subject: fixSubject, primaryScope: fixSubject, labelKey: 'dev.issue',
      cardinalityKey: issueId, headKeyHash: 'cd'.repeat(32) } }
  const issueHead: AtomicUnitHeadRecord = { ...head,
    key: { ...head.key, labelKey: 'dev.issue', cardinalityKey: issueId } }
  const issue = {
    id: unitId, tenantId, workspaceKey: TENANT_WORKSPACE_KEY, labelKey: 'dev.issue',
    subject, primaryScope: subject, observedAt: new Date('2026-11-24T18:43:06Z'),
    qualifiers: { fields: { kind: 'issue', issue_id: options.matchingIssue === false ? 'different-issue' : issueId } },
  } as AtomicUnitRecord
  const fix = {
    ...issue, id: otherUnitId, subject: fixSubject, primaryScope: fixSubject, observedAt: new Date(occurredAt),
    qualifiers: { fields: { kind: 'fix', issue_id: issueId, occurred_at: occurredAt, event_id: eventId } },
  } as AtomicUnitRecord
  const transitions: AtomicUnitTransitionRecord[] = []
  const heads = new Map([[unitId, issueHead], [otherUnitId, fixHead]])
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({
    async executeQuery({ sql, parameters }: CompiledQuery) {
      if (sql.includes('from "atomic_unit_head"')) {
        expect(sql).toContain('for update')
        expect(parameters).toEqual(expect.arrayContaining([tenantId, unitId, otherUnitId]))
        return { rows: [] }
      }
      if (sql.includes('pg_advisory_xact_lock') || sql.includes('insert into "object_ref"')) return { rows: [] }
      if (sql.includes('from "atomic_unit_assessment"')) return { rows: [{ resolved_authority_class: 'source_explicit' }] }
      if (sql.includes('from "object_ref"')) return { rows: [{ id: userId, object_id: userId }] }
      if (sql.includes('transaction_timestamp()')) return { rows: [{ now }] }
      if (sql.includes('from "atomic_unit_transition"')) {
        const previous = transitions.find(transition => transition.supersedingUnitId === otherUnitId)
        return { rows: previous ? [{ reason_text: previous.reasonText }] : [] }
      }
      throw new Error(`Unexpected fixture query: ${sql}`)
    },
    streamQuery(): never { throw new Error('Unexpected streamed query') },
  } as Awaited<ReturnType<DummyDriver['acquireConnection']>>)
  const db = new Kysely<Database>({ dialect: {
    createDriver: () => driver, createAdapter: () => new PostgresAdapter(),
    createIntrospector: client => new PostgresIntrospector(client), createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
  const store = {
    getUnit: vi.fn(async () => issue),
    getLatestTransition: vi.fn(async () => transitions.at(-1) ?? { nextState: 'active' }),
    nextTransitionSequence: vi.fn(async () => 6 + transitions.length),
    listHeadsForUnit: vi.fn(async (id: string) => {
      const current = heads.get(id)
      return current ? [current] : []
    }),
    appendTransition: vi.fn(async (transition: AtomicUnitTransitionRecord) => { transitions.push(transition) }),
    compareAndSetHead: vi.fn(async () => {
      if (options.lostFence) return undefined
      heads.delete(unitId)
      return { ...issueHead, exposureState: 'inactive' }
    }),
  }
  vi.spyOn(AtomicUnitStore.prototype, 'transaction').mockImplementation(work =>
    work(store as unknown as AtomicUnitTransaction))
  const service = new KnowledgeDoorService(db)
  const link = (reason = 'ERLEDIGT') => db.transaction().execute(trx =>
    service['linkExistingSuccessor'](trx, new AtomicUnitStore({} as never), tenantId, userId, fix, fixSubject, {
      schema: 'sara.knowledge-door.supersede.v1', category: 'dev', label: 'dev.issue', unit_type: 'open_question',
      subject: { object_type: 'dev_topic', key: 'other' }, links: [], value: 'TEST fix',
      qualifiers: { kind: 'fix', issue_id: issueId, event_id: eventId, occurred_at: occurredAt, author: 'tester', author_kind: 'agent' },
      source: { object_type: 'dev_ledger_event', key: eventId }, observed_at: occurredAt, idempotency_key: eventId,
    }, [{ id: unitId }], reason))
  return { link, heads, issueHead, fixHead, store }
}

describe('development Issue replacement across active heads', () => {
  it('clears only the Issue head, records the Fix as its successor, and replays without another write', async () => {
    const { link, heads, issueHead, fixHead, store } = fixReplacementFixture()
    await expect(link()).resolves.toMatchObject({ outcome: 'exists', unit_id: otherUnitId,
      superseded: [{ unit_id: unitId, transition_type: 'source_update', reason_code: 'KNOWLEDGE_NEWER_SOURCE_UPDATE' }] })
    expect(store.appendTransition).toHaveBeenNthCalledWith(1, expect.objectContaining({
      unitId, nextState: 'inactive', headKey: issueHead.key, priorHeadUnitId: unitId,
      priorHeadExposureState: 'active', nextHeadExposureState: 'inactive', expectedHeadVersion: 4, resultingHeadVersion: 5,
    }))
    expect(store.appendTransition).toHaveBeenNthCalledWith(2, expect.objectContaining({
      unitId, previousState: 'active', nextState: 'superseded', supersedingUnitId: otherUnitId,
      reasonText: 'ERLEDIGT', effectiveAt: occurredAt,
    }))
    expect(store.compareAndSetHead).toHaveBeenCalledOnce()
    expect(heads.get(otherUnitId)).toEqual(fixHead)
    expect(heads.has(unitId)).toBe(false)
    await expect(link()).resolves.toMatchObject({ outcome: 'exists', unit_id: otherUnitId, superseded: [] })
    await expect(link('changed reason')).rejects.toMatchObject({ code: 'SUPERSEDE_TARGET_CONFLICT' })
    expect(store.appendTransition).toHaveBeenCalledTimes(2)
  })

  it('rejects a differently identified Issue before changing either head', async () => {
    const { link, store } = fixReplacementFixture({ matchingIssue: false })
    await expect(link()).rejects.toMatchObject({ code: 'SUPERSEDE_TARGET_CONFLICT' })
    expect(store.appendTransition).not.toHaveBeenCalled()
  })

  it('does not append a supersession after a lost Issue head fence', async () => {
    const { link, store } = fixReplacementFixture({ lostFence: true })
    await expect(link()).rejects.toMatchObject({ code: 'SUPERSEDE_HEAD_CONFLICT' })
    expect(store.appendTransition).toHaveBeenCalledOnce()
  })
})
