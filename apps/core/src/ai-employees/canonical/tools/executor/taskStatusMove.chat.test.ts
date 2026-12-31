import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import type { Database } from '../../../../config/database'

const state = vi.hoisted(() => ({ update: vi.fn(), afterCommit: vi.fn(), rootCompletion: vi.fn() }))
vi.mock('../../../../coreengine', () => ({ coreEngine: { execute: vi.fn() } }))
vi.mock('../../../../coreengine/coreEngine', () => ({ coreEngine: { execute: vi.fn() } }))
vi.mock('../../../../services/TaskService', () => ({ TaskService: class {
  updateWithinTransaction = state.update
  afterTaskUpdateCommitted = state.afterCommit
} }))
vi.mock('../../../../coordination/delegation/reporting', async original => ({
  ...(await original<typeof import('../../../../coordination/delegation/reporting')>()),
  authorizeDelegatedRootTaskCompletionInTransaction: state.rootCompletion,
  authorizeAndBindDelegatedRootTaskResultInTransaction: vi.fn(),
  authorizeDelegatedRootTaskReportInTransaction: vi.fn(),
  DELEGATED_CHILD_RESULT_BINDING_METADATA_KEY: 'delegated_child_result_binding',
}))
vi.mock('../../../../services/workflow/workdayCalendar', () => {
  const unexpected = () => { throw new Error('Holiday scheduling is outside Chat status authorization.') }
  return { holidayRegions: unexpected, holidaysFor: unexpected, regionsForProfile: unexpected,
    defaultRegionsForTimeZone: unexpected, isWorkday: unexpected, firstWorkdayOfMonth: unexpected }
})

import { executeCanonicalAgentTaskTool } from './taskTools'
import type { CanonicalAgentExecutorContext } from './shared'
import { projectCanonicalWriteResult } from '../contracts/writeResult'
import { addConfirmedWriteDisplay } from '../../../../coreengine/presenter/confirmedWriteDisplay'

const TENANT = '11111111-1111-4111-8111-111111111111'
const USER = '22222222-2222-4222-8222-222222222222'
const AGENT = '33333333-3333-4333-8333-333333333333'
const TASK = '44444444-4444-4444-8444-444444444444'
const OTHER = '55555555-5555-4555-8555-555555555555'
const PROFILE = '66666666-6666-4666-8666-666666666666'
const VERSION = '2026-11-04T00:00:00.000Z'

type TaskPrincipal = { id: string; tenant_id: string; created_by_user_profile_id: string | null;
  assignee_user_profile_id: string | null; created_by_agent_id: string | null }
const task = (extra: Partial<TaskPrincipal> = {}): TaskPrincipal => ({ id: TASK, tenant_id: TENANT,
  created_by_user_profile_id: USER, assignee_user_profile_id: null, created_by_agent_id: null, ...extra })

function fixture(tasks: TaskPrincipal[] = [task()], options: {
  userId?: string | null; surface?: 'chat' | 'task'; status?: 'done' | 'todo'; ids?: string[]
} = {}) {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    queries.push(query)
    if (query.sql.includes('from "task"')) {
      const row = tasks.find(value => value.id === query.parameters[0] && value.tenant_id === query.parameters[1])
      return { rows: row ? [row] : [] }
    }
    if (query.sql.includes('from "user_profiles"')) return { rows: query.parameters.includes(PROFILE)
      ? [{ id: PROFILE, user_id: USER }] : [] }
    return { rows: [] }
  } }) as never
  const db = new Kysely<Database>({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: database => new PostgresIntrospector(database),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
  const ids = options.ids ?? [TASK]
  const payload = { task_ids: ids, status: options.status ?? 'done',
    expected_task_updated_at_by_task_id: Object.fromEntries(ids.map(id => [id, VERSION])) }
  const context = { db, parsed: { data: payload }, input: {
    tenantId: TENANT, agentId: AGENT, userId: options.userId === undefined ? USER : options.userId,
    toolName: 'task_status_move', payload,
    runtime: { readSurface: options.surface ?? 'chat', chatThreadId: 'server-chat-thread' },
  } } as CanonicalAgentExecutorContext
  return { context, queries, execute: () => executeCanonicalAgentTaskTool(context) }
}

beforeEach(() => {
  state.update.mockReset().mockImplementation(async (_trx, id, input) => ({
    task: { id, title: 'TEST 7.51', status: input.status }, previousStatus: 'todo',
  }))
  state.afterCommit.mockReset().mockResolvedValue(undefined)
  // This suite owns the ordinary-task human boundary; delegated-root policy has its own tests.
  state.rootCompletion.mockReset().mockResolvedValue(undefined)
})

describe('7.51 Chat task status uses existing non-delete task rights', () => {
  it.each(['done', 'todo'] as const)('allows the creator to move to %s, retaining the canonical writer and principal', async status => {
    const lane = fixture([task()], { status })
    const receipt = JSON.parse((await lane.execute())!)
    expect(receipt).toEqual({status:'success',task:{id:TASK,title:'TEST 7.51',status},
      display_labels:{de:{name:'TEST 7.51'},en:{name:'TEST 7.51'}}})
    const displayed = addConfirmedWriteDisplay(JSON.parse(projectCanonicalWriteResult('task_status_move',
      lane.context.parsed.data as Record<string,unknown>, JSON.stringify(receipt))))
    expect(displayed).toMatchObject({outcome:'executed',id:TASK,state_after:status,
      display_labels:{de:{name:'TEST 7.51',state:status==='done'?'abgeschlossen':'offen',references:{[`task:${TASK}`]:'TEST 7.51'}}}})
    expect(state.update).toHaveBeenCalledWith(expect.anything(), TASK,
      { status, expectedUpdatedAt: VERSION }, expect.objectContaining({
        actorType: 'ai_employee', actorId: AGENT, principalUserId: USER, tenantId: TENANT,
      }), TENANT)
    expect(state.afterCommit).toHaveBeenCalledOnce()
    const authorization = lane.queries.find(query => query.sql.includes('"created_by_user_profile_id"'))!
    expect(authorization.sql).toContain('for update')
    expect(authorization.parameters).toEqual([TASK, TENANT])
  })

  it('allows the assignee using the existing workspace profile/auth-user equivalence', async () => {
    const lane = fixture([task({ created_by_user_profile_id: OTHER, assignee_user_profile_id: PROFILE })])
    await lane.execute()
    expect(state.update).toHaveBeenCalledOnce()
    expect(lane.queries.some(query => query.sql.includes('from "user_profiles"'))).toBe(true)
  })

  it('preserves the existing non-delete rule for tasks without human principals', async () => {
    const lane = fixture([task({ created_by_user_profile_id: null, created_by_agent_id: AGENT })])
    await lane.execute()
    expect(state.update).toHaveBeenCalledOnce()
  })

  it('rejects another workspace user before invoking a writer or completion guard', async () => {
    const lane = fixture([task({ created_by_user_profile_id: OTHER })])
    await expect(lane.execute()).rejects.toThrow('task_principal_is_another_user')
    expect(state.update).not.toHaveBeenCalled()
    expect(state.afterCommit).not.toHaveBeenCalled()
    expect(state.rootCompletion).not.toHaveBeenCalled()
  })

  it('denies a foreign-tenant target using the server tenant, without a mutation', async () => {
    const lane = fixture([task({ tenant_id: OTHER })])
    await expect(lane.execute()).rejects.toThrow('Task not found in this tenant')
    expect(state.update).not.toHaveBeenCalled()
    expect(state.afterCommit).not.toHaveBeenCalled()
  })

  it('requires the authenticated Chat user before starting a transaction', async () => {
    const lane = fixture([task()], { userId: null })
    expect(JSON.parse((await lane.execute())!)).toMatchObject({ error_code: 'SCHEMA_VALIDATION_FAILED' })
    expect(lane.queries).toHaveLength(0)
    expect(state.update).not.toHaveBeenCalled()
  })

  it('authorizes the whole batch before moving any allowed prefix', async () => {
    const lane = fixture([task(), task({ id: OTHER, created_by_user_profile_id: OTHER })], { ids: [TASK, OTHER] })
    await expect(lane.execute()).rejects.toThrow('task_principal_is_another_user')
    expect(state.update).not.toHaveBeenCalled()
    expect(state.afterCommit).not.toHaveBeenCalled()
    expect(state.rootCompletion).not.toHaveBeenCalled()
    expect(lane.queries.filter(query => query.sql.includes('for update'))).toHaveLength(2)
  })

  it('retains the native batch result while single-record Chat writes carry their own name', async () => {
    const lane=fixture([task(),task({id:OTHER})],{ids:[TASK,OTHER]})
    expect(await lane.execute()).toBe('OK: moved 2 task(s) to done')
    expect(state.update).toHaveBeenCalledTimes(2)
  })

  it('preserves the existing Task-scope path even when it carries originating Chat metadata', async () => {
    const lane = fixture([task({ created_by_user_profile_id: OTHER })], { userId: null, surface: 'task' })
    expect(await lane.execute()).toBe('OK: moved 1 task(s) to done')
    expect(lane.queries.some(query => query.sql.includes('"created_by_user_profile_id"'))).toBe(false)
    expect(state.update).toHaveBeenCalledOnce()
  })
})
