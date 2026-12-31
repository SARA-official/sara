import {
  DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler,
  type CompiledQuery, type DatabaseConnection, type Driver,
} from 'kysely'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CanonicalAgentExecutorInput } from '../../ai-employees/canonical/tools/executor/shared'
import type { Database } from '../../config/database'
import { createRecordingKysely } from '../../tests/recording-kysely'
import { OperationError } from '../../utils/errors'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { ChatUserApprovalService } from './ChatUserApprovalService'

const mocks = vi.hoisted(() => ({ decideDeletion: vi.fn(), thread: vi.fn(), ownerStatement: vi.fn() }))
vi.mock('../workflow/RoutineService', () => ({
  ROUTINE_TRASH_RESTORATION: { reversible: true, restore_window_days: null },
  routineService: { decideDeletion: mocks.decideDeletion },
}))
vi.mock('../ChatService', () => ({ ChatService: class { getThreadById = mocks.thread } }))
vi.mock('../../ai-employees/canonical/runtime/dataChangeOwnerStatement', () => ({
  readCurrentOwnerStatement: mocks.ownerStatement,
}))
vi.mock('../ProactivePolicy', () => ({ readProactiveOperationBindings: async () => [] }))

const scope = { tenantId: 'owner-tenant', userId: 'owner-id', threadId: 'thread-id' }
const approvalId = 'approval-id'
const routineA = {
  routine_id: '11111111-1111-4111-8111-111111111111', request_id: 'request-a', name: 'Routine A', reason: 'Reason A',
  cadence: { kind: 'daily', time: '09:00' },
}
const routineB = {
  routine_id: '22222222-2222-4222-8222-222222222222', request_id: 'request-b', name: 'Routine B', reason: 'Reason B',
  cadence: { kind: 'hourly' },
}
const effects = [routineB, routineA]
const pendingRow = ({ routine_id, request_id, name, reason, cadence }: typeof routineA | typeof routineB) => ({
  id: routine_id, name, cadence, request: { id: request_id, reason },
})
const pending = { id: approvalId, effect_kind: 'routine_delete', effects, state: 'pending', result: null,
  decided_by: null, decided_at: null }
const acceptAll = { decision: 'accept', routine_ids: effects.map(effect => effect.routine_id) } as const
const decline = { decision: 'decline' } as const
const operation = { ...scope, agentId: 'agent-id', sessionId: 'session-id', runId: 'run-id', turnId: 'turn-id',
  leaseOwner: 'worker-id', leaseGeneration: 1 }
const input: CanonicalAgentExecutorInput = {
  tenantId: scope.tenantId, userId: scope.userId, agentId: operation.agentId,
  toolName: 'request_user_approval', payload: {},
  runtime: {
    readSurface: 'chat', chatThreadId: scope.threadId, chatTurnId: operation.turnId, sourceMessageId: 'message-id',
    sessionId: operation.sessionId, runId: operation.runId, stepId: 'step-id', toolCallId: 'call-id',
    runLeaseOwner: operation.leaseOwner, runLeaseGeneration: operation.leaseGeneration,
  },
}
const create = (service: ChatUserApprovalService, ids: string[], toolCallId = input.runtime!.toolCallId) =>
  runWithDatabaseTenantContext(
    { tenantId: scope.tenantId, userId: scope.userId, canonicalAgentOperation: operation },
    () => service.create({ ...input, runtime: { ...input.runtime!, toolCallId } },
      { kind: 'routine_delete', routine_refs: ids.map(id => `routine:${id}`) }),
  )
const ownerRun = [{ tool_scope_snapshot_json: {} }]
const runningStep = [{ status: 'running' }]

beforeEach(() => {
  vi.resetAllMocks()
  mocks.thread.mockResolvedValue({ id: scope.threadId })
  mocks.ownerStatement.mockResolvedValue({ id: 'message-id', message_params: { sender: { class: 'owner' } } })
})

/** Exercise the real compiled lock/update statements and let the next connection see the commit. */
function decisionDatabase(initial: Record<string, unknown> = pending) {
  let committed = { ...initial }
  let locked: Promise<void> = Promise.resolve()
  const finish = new WeakMap<DatabaseConnection, (commit: boolean) => void>()
  const driver: Driver = new DummyDriver()
  driver.acquireConnection = async () => {
    let candidate = committed
    let unlock: (() => void) | undefined
    const connection: DatabaseConnection = {
      async executeQuery<R>({ sql, parameters }: CompiledQuery) {
        expect(parameters.slice(-4)).toEqual([scope.tenantId, scope.userId, scope.threadId, approvalId])
        if (sql.startsWith('select')) {
          expect(sql).toContain('for no key update')
          const previous = locked
          locked = new Promise(resolve => { unlock = resolve })
          await previous
          candidate = committed
        } else {
          expect(sql).toMatch(/^update "chat_user_approval"/)
          candidate = { ...committed, state: parameters[0], decided_by: parameters[1], decided_at: parameters[2],
            result: JSON.parse(parameters[3] as string) }
        }
        return { rows: [candidate as unknown as R] }
      },
      async *streamQuery() { throw new Error('Unexpected stream') },
    }
    finish.set(connection, commit => {
      if (commit) committed = candidate
      unlock?.()
    })
    return connection
  }
  driver.commitTransaction = async connection => { finish.get(connection)?.(true) }
  driver.rollbackTransaction = async connection => { finish.get(connection)?.(false) }

  return new Kysely<Database>({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
}

describe('ChatUserApprovalService', () => {
  it('creates_an_immutable_pending_list', async () => {
    const { db, queries } = createRecordingKysely(index => [
      ownerRun, runningStep, [], [], [], [], [pendingRow(routineA), pendingRow(routineB)], [{ id: approvalId }],
      ownerRun, runningStep, [], [], [{ id: approvalId, effects }],
    ][index] ?? [])
    const service = new ChatUserApprovalService(db)

    const receipt = { approval_id: approvalId, count: 2, state: 'pending' }
    await expect(create(service, [routineB.routine_id, routineA.routine_id, routineB.routine_id])).resolves.toEqual(receipt)
    await expect(create(service, [routineA.routine_id])).resolves.toEqual(receipt)
    const inserts = queries.filter(query => query.sql.startsWith('insert into "chat_user_approval"'))
    expect(inserts).toHaveLength(1)
    expect(inserts[0]?.parameters).toContain(JSON.stringify(effects))
    expect(queries[6]?.parameters).toContainEqual([routineB.routine_id, routineA.routine_id])
    expect(mocks.decideDeletion).not.toHaveBeenCalled()
  })

  it('groups_every_current_pending_request', async () => {
    const { db, queries } = createRecordingKysely(index => [
      ownerRun, runningStep, [], [], [], [pendingRow(routineA), pendingRow(routineB)], [], [{ id: approvalId }],
    ][index] ?? [])
    const group = (database: typeof db) => runWithDatabaseTenantContext(
      { tenantId: scope.tenantId, userId: scope.userId, canonicalAgentOperation: operation },
      () => new ChatUserApprovalService(database).create(input, { kind: 'routine_delete', selection: 'all_pending' }),
    )

    await expect(group(db)).resolves.toEqual({ approval_id: approvalId, count: 2, state: 'pending' })
    expect(queries[5]?.sql).toContain('from "automation"')
    expect(queries[5]?.sql).toMatch(/order by "id"$/)
    expect(queries[7]?.parameters).toContain(JSON.stringify([routineA, routineB]))
    expect(queries.filter(query => query.sql.includes('from "automation"'))).toHaveLength(1)

    const overlapping = createRecordingKysely(index => [
      ownerRun, runningStep, [], [], [], [pendingRow(routineA), pendingRow(routineB)],
      [{ id: approvalId, effects: [routineA] }], [{ id: 'new-box' }], [],
    ][index] ?? [])
    await expect(group(overlapping.db)).resolves.toEqual({
      approval_id: 'new-box', approval_ids: ['new-box', approvalId], count: 2, state: 'pending',
    })
    expect(overlapping.queries[7]?.parameters).toContain(JSON.stringify([routineB]))

    const empty = createRecordingKysely(index => [
      ownerRun, runningStep, [], [], [], [], [],
      ownerRun, [{ status: 'running', checkpoint_json: { routine_approval_empty: true } }], [], [], [],
    ][index] ?? [])
    await expect(group(empty.db)).resolves.toEqual({ count: 0 })
    await expect(group(empty.db)).resolves.toEqual({ count: 0 })
    expect(empty.queries.filter(query => query.sql.includes('from "automation"'))).toHaveLength(1)
    expect(empty.queries.some(query => query.sql.startsWith('insert into "chat_user_approval"'))).toBe(false)
  })

  it('delivers_decision_to_next_turn_once_with_replay', async () => {
    const nextTurn = { ...scope, turnId: 'next-turn-id', sourceMessageId: 'next-message-id', sessionId: operation.sessionId }
    const result = { count: 2, decision: 'accept', outcome: 'mixed', entries: [
      { routine_id: routineB.routine_id, request_id: routineB.request_id, state: 'accepted' },
      { routine_id: routineA.routine_id, request_id: routineA.request_id, state: 'declined' },
    ] }
    const decidedAt = new Date('2026-12-03T22:17:00.000Z')
    const saved = { ...pending, state: 'accepted', result, decided_by: scope.userId, decided_at: decidedAt }
    const { db, queries } = createRecordingKysely(index => [
      [{ id: approvalId }], [{ id: nextTurn.turnId }], [{ id: 'prompt', receipts_read: false }], [], [], [saved],
      [{ id: approvalId }], [{ id: nextTurn.turnId }], [{ id: 'prompt', receipts_read: true }], [saved],
    ][index] ?? [])
    const service = new ChatUserApprovalService(db)
    const receipt = {
      approval_id: approvalId, kind: 'routine_delete', decision: 'accept', result,
      effects: effects.map((effect, index) => ({ ...effect, state: result.entries[index]?.state,
        decided_by: scope.userId, decided_at: decidedAt.toISOString() })),
      decided_by: scope.userId, decided_at: decidedAt.toISOString(),
    }

    await expect(service.bindDecisionReceipts(nextTurn)).resolves.toEqual([receipt])
    await expect(service.bindDecisionReceipts(nextTurn)).resolves.toEqual([receipt])
    const bindings = queries.filter(query => query.sql.startsWith('update "chat_user_approval"'))
    expect(bindings).toHaveLength(1)
    expect(bindings[0]?.parameters).toEqual(expect.arrayContaining([nextTurn.turnId, scope.tenantId, scope.userId, scope.threadId,
      'pending', 'failed', 'cancelled']))
    expect(bindings[0]?.sql).toContain('"previous"."final_message_id" is null')
    expect(queries[4]?.sql).toContain('chat_approval_receipts_read')
  })

  it('preserves_decision_scope_across_threads', async () => {
    const { db, queries } = createRecordingKysely(() => [])
    const service = new ChatUserApprovalService(db)
    const nextTurn = { ...scope, turnId: 'other-turn', sourceMessageId: 'other-message', sessionId: 'other-session' }
    await expect(service.bindDecisionReceipts({ ...nextTurn, threadId: 'other-thread' })).resolves.toEqual([])
    await expect(service.bindDecisionReceipts({ ...nextTurn, userId: 'other-user' })).resolves.toEqual([])
    expect(queries).toHaveLength(2)
    expect(queries[0]?.parameters).toEqual(expect.arrayContaining([scope.tenantId, scope.userId, 'other-thread']))
    expect(queries[1]?.parameters).toEqual(expect.arrayContaining([scope.tenantId, 'other-user', scope.threadId]))
  })

  it('reads_all_admitted_owner_states_without_inferring_decline', async () => {
    const nextTurn = { ...scope, turnId: 'next-turn-id', sourceMessageId: 'next-message-id', sessionId: operation.sessionId }
    const createdAt = '2026-12-03T22:17:00.000Z'
    const open = { ...pending, thread_id: 'earlier-thread', created_at: createdAt }
    const withdrawn = {
      ...open, id: 'withdrawn-id', state: 'withdrawn', decided_by: operation.agentId, decided_at: createdAt,
      result: { count: 2, decision: 'withdraw', outcome: 'withdrawn', entries: effects.map(effect => ({
        routine_id: effect.routine_id, request_id: effect.request_id, state: 'withdrawn',
      })) },
    }
    const { db, queries } = createRecordingKysely(index => [
      [{ approvals: [open, withdrawn] }], [{ approvals: [] }], [],
    ][index] ?? [])
    const service = new ChatUserApprovalService(db)

    await expect(service.readOwnerApprovalStates(nextTurn)).resolves.toMatchObject([
      { approval_id: approvalId, state: 'pending', thread_id: 'earlier-thread', created_at: createdAt,
        effects: effects.map(() => ({ state: 'pending', decided_by: null, decided_at: null })) },
      { approval_id: 'withdrawn-id', state: 'withdrawn', decided_by: operation.agentId,
        effects: effects.map(() => ({ state: 'withdrawn', decided_by: operation.agentId, decided_at: createdAt })) },
    ])
    await expect(service.readOwnerApprovalStates(nextTurn)).resolves.toEqual([])
    await expect(service.readOwnerApprovalStates({ ...nextTurn, userId: 'other-user' })).resolves.toBeNull()
    expect(queries[0]?.sql).toContain('source_thread.owner_user_id = chat_user_approval.user_id')
    expect(queries[0]?.sql).toContain('ref.no_ai_usage')
    expect(queries[0]?.sql).not.toContain('limit')
    expect(queries[2]?.parameters).toContain('other-user')
  })

  it('accepts_exact_snapshot_once', async () => {
    const service = new ChatUserApprovalService(decisionDatabase())
    const first = await service.decide(scope, approvalId, acceptAll)
    expect(first).toMatchObject({
      id: approvalId, kind: 'routine_delete', effects: effects.map(effect => ({ ...effect, state: 'accepted' })),
      state: 'accepted', decided_by: scope.userId, result: { count: 2, outcome: 'trashed' },
    })
    await expect(service.decide(scope, approvalId, acceptAll)).resolves.toEqual(first)
    expect(mocks.decideDeletion).toHaveBeenCalledTimes(2)
    expect(mocks.decideDeletion).toHaveBeenNthCalledWith(1, {
      tenantId: scope.tenantId, userId: scope.userId, routineId: routineA.routine_id,
      requestId: routineA.request_id, decision: 'accept',
    }, expect.objectContaining({ isTransaction: true }), { pendingOnly: true })
    expect(mocks.decideDeletion).toHaveBeenNthCalledWith(2, expect.objectContaining({
      routineId: routineB.routine_id, requestId: routineB.request_id, decision: 'accept',
    }), mocks.decideDeletion.mock.calls[0]?.[1], { pendingOnly: true })
  })

  it('declines_and_keeps_routines_paused', async () => {
    const service = new ChatUserApprovalService(decisionDatabase())
    await expect(service.decide(scope, approvalId, decline)).resolves.toMatchObject({
      state: 'declined', result: { count: 2, outcome: 'paused' },
    })
    expect(mocks.decideDeletion.mock.calls.map(([args]) => args.decision)).toEqual(['reject', 'reject'])
  })

  it('accepts_only_checked_entries_and_records_each_outcome', async () => {
    const service = new ChatUserApprovalService(decisionDatabase())
    const partial = { decision: 'accept', routine_ids: [routineA.routine_id] } as const
    const receipt = await service.decide(scope, approvalId, partial)
    expect(receipt).toMatchObject({
      state: 'accepted', decided_by: scope.userId,
      effects: [{ request_id: routineB.request_id, state: 'declined' }, { request_id: routineA.request_id, state: 'accepted' }],
      result: { count: 2, decision: 'accept', outcome: 'mixed',
        entries: [{ request_id: routineB.request_id, state: 'declined' }, { request_id: routineA.request_id, state: 'accepted' }] },
    })
    expect(receipt.decided_at).toEqual(expect.any(String))
    expect(mocks.decideDeletion.mock.calls.map(([args]) => [args.requestId, args.decision]))
      .toEqual([[routineA.request_id, 'accept'], [routineB.request_id, 'reject']])
    await expect(service.decide(scope, approvalId, partial)).resolves.toEqual(receipt)
    await expect(service.decide(scope, approvalId, acceptAll)).rejects.toMatchObject({
      statusCode: 409, params: { state: 'accepted' },
    })
    expect(mocks.decideDeletion).toHaveBeenCalledTimes(2)
  })

  it('declines_all_entries_when_accepted_with_nothing_checked', async () => {
    const service = new ChatUserApprovalService(decisionDatabase())
    await expect(service.decide(scope, approvalId, { decision: 'accept', routine_ids: [] })).resolves.toMatchObject({
      state: 'declined', result: { decision: 'accept', outcome: 'paused' },
    })
    expect(mocks.decideDeletion.mock.calls.map(([args]) => args.decision)).toEqual(['reject', 'reject'])
  })

  it('rejects_a_selection_outside_the_saved_list_before_any_write', async () => {
    const service = new ChatUserApprovalService(decisionDatabase())
    await expect(service.decide(scope, approvalId, { decision: 'accept', routine_ids: [approvalId] })).rejects.toMatchObject({
      code: 'CHAT_APPROVAL_INVALID_SELECTION', statusCode: 400,
    })
    expect(mocks.decideDeletion).not.toHaveBeenCalled()
  })

  it('reuses_the_open_box_for_the_same_objects_and_effect', async () => {
    const receipt = { approval_id: approvalId, count: 2, state: 'pending' }
    const { db, queries } = createRecordingKysely(index => [
      ownerRun, runningStep, [], [], [], [{ id: approvalId, effects }],
      [], ownerRun, runningStep, [], [{ receipt }],
    ][index] ?? [])
    const service = new ChatUserApprovalService(db)
    await expect(create(service, [routineA.routine_id, routineB.routine_id], 'repeat-call')).resolves.toEqual(receipt)
    await expect(create(service, [routineB.routine_id], 'repeat-call')).resolves.toEqual(receipt)
    expect(queries[2]?.sql).toContain('pg_advisory_xact_lock')
    expect(queries[5]?.sql).toContain('for no key update')
    expect(queries[5]?.sql).not.toContain('"thread_id"')
    expect(queries.some(query => query.sql.startsWith('insert into'))).toBe(false)
  })

  it('only_creates_a_box_for_uncovered_routines_on_overlap', async () => {
    const receipt = { approval_id: 'new-box', approval_ids: ['new-box', approvalId], count: 2, state: 'pending' }
    const { db, queries } = createRecordingKysely(index => [
      ownerRun, runningStep, [], [], [], [{ id: approvalId, effects: [routineA] }],
      [pendingRow(routineB)], [{ id: 'new-box' }], [],
      ownerRun, runningStep, [], [{ receipt }],
    ][index] ?? [])
    const service = new ChatUserApprovalService(db)
    await expect(create(service, [routineA.routine_id, routineB.routine_id], 'overlap')).resolves.toEqual(receipt)
    await expect(create(service, [routineA.routine_id, routineB.routine_id], 'overlap')).resolves.toEqual(receipt)
    const inserts = queries.filter(query => query.sql.startsWith('insert into'))
    expect(inserts).toHaveLength(1)
    expect(inserts[0]?.parameters).toContain(JSON.stringify([routineB]))
  })

  it('withdraws_its_own_open_box_without_changing_routines', async () => {
    const receipt = { approval_id: approvalId, count: 2, state: 'withdrawn' }
    const { db, queries } = createRecordingKysely(index => [
      ownerRun, runningStep, [], [], [], [{ state: 'pending', effects }], [], [],
      ownerRun, runningStep, [], [{ receipt }],
    ][index] ?? [])
    const service = new ChatUserApprovalService(db)
    const withdraw = () => runWithDatabaseTenantContext(
      { tenantId: scope.tenantId, userId: scope.userId, canonicalAgentOperation: operation },
      () => service.create(input, { kind: 'routine_delete', withdraw_approval_id: approvalId }),
    )
    await expect(withdraw()).resolves.toEqual(receipt)
    await expect(withdraw()).resolves.toEqual(receipt)
    expect(queries[5]?.parameters).toEqual([scope.tenantId, scope.userId, approvalId, operation.agentId])
    expect(queries[6]?.parameters.slice(0, 2)).toEqual(['withdrawn', operation.agentId])
    expect(JSON.parse(queries[6]?.parameters[3] as string)).toMatchObject({
      decision: 'withdraw', outcome: 'withdrawn', entries: [{ state: 'withdrawn' }, { state: 'withdrawn' }],
    })
    expect(mocks.decideDeletion).not.toHaveBeenCalled()
  })

  it('rejects_a_click_after_withdrawal', async () => {
    const service = new ChatUserApprovalService(decisionDatabase({ ...pending, state: 'withdrawn' }))
    await expect(service.decide(scope, approvalId, acceptAll)).rejects.toMatchObject({
      statusCode: 409, params: { state: 'withdrawn' },
    })
    expect(mocks.decideDeletion).not.toHaveBeenCalled()
  })

  it('keeps_an_unanswered_box_open_without_expiry', async () => {
    const { db, queries } = createRecordingKysely(() => [{
      ...pending, final_message_id: 'final-message', created_at: new Date('2000-01-01T00:00:00Z'),
    }])
    const service = new ChatUserApprovalService(db)
    expect((await service.projectForMessages(scope, ['final-message'])).get('final-message')).toMatchObject([
      { state: 'pending', result: null, decided_by: null, decided_at: null, effects: [
        { state: 'pending', cadence: routineB.cadence }, { state: 'pending', cadence: routineA.cadence },
      ] },
    ])
    expect(queries[0]?.sql).not.toMatch(/(created_at"\s*[<>]|now\(\)|interval)/i)
  })

  it('rolls_back_on_stale_request', async () => {
    mocks.decideDeletion.mockResolvedValueOnce(null).mockRejectedValueOnce(
      new OperationError('This routine deletion request has changed.', 'ROUTINE_DELETE_REQUEST_STALE', 409),
    )
    const service = new ChatUserApprovalService(decisionDatabase())
    await expect(service.decide(scope, approvalId, acceptAll)).rejects.toMatchObject({
      code: 'CHAT_APPROVAL_STALE_REQUEST', statusCode: 409,
      params: { state: 'pending', routine_id: routineB.routine_id, reason_code: 'ROUTINE_DELETE_REQUEST_STALE' },
    })
    // The failed decision did not settle the stored proposal.
    await expect(service.decide(scope, approvalId, decline)).resolves.toMatchObject({ state: 'declined' })
    expect(mocks.decideDeletion.mock.calls.map(([args]) => args.decision)).toEqual(['accept', 'accept', 'reject', 'reject'])
  })

  it('serializes_conflicting_clicks', async () => {
    let started!: () => void
    let release!: () => void
    const firstWrite = new Promise<void>(resolve => { started = resolve })
    const pausedWrite = new Promise<void>(resolve => { release = resolve })
    mocks.decideDeletion.mockImplementationOnce(async () => { started(); await pausedWrite })
    const service = new ChatUserApprovalService(decisionDatabase())
    const first = service.decide(scope, approvalId, acceptAll)
    await firstWrite
    const competing = expect(service.decide(scope, approvalId, decline)).rejects.toMatchObject({
      code: 'CHAT_APPROVAL_ALREADY_DECIDED', statusCode: 409, params: { state: 'accepted' },
    })
    release()
    await expect(first).resolves.toMatchObject({ state: 'accepted' })
    await competing
    expect(mocks.decideDeletion.mock.calls.map(([args]) => args.decision)).toEqual(['accept', 'accept'])
  })
})
