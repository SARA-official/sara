import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import type { Database } from '../../../../config/database'

const state = vi.hoisted(() => ({ execute: vi.fn(), companyDetail: vi.fn(), contactDetail: vi.fn(), admission: vi.fn() }))
vi.mock('../../../../coreengine/coreEngine', () => ({ coreEngine: { execute: state.execute } }))
// Holiday scheduling is outside task-create object linkage; fail if these focused tests invoke it.
vi.mock('../../../../services/workflow/workdayCalendar', () => {
  const unexpected = () => { throw new Error('Holiday scheduling is outside this task-link test.') }
  return { holidayRegions: unexpected, holidaysFor: unexpected, regionsForProfile: unexpected,
    defaultRegionsForTimeZone: unexpected, isWorkday: unexpected, firstWorkdayOfMonth: unexpected }
})
vi.mock('../../../../services/retrieval/CompanyReadGatewayService', () => ({
  parseCompanyRecordRef: vi.fn(),
  CompanyReadGatewayService: class { detail = state.companyDetail },
}))
vi.mock('../../../../services/retrieval/ContactReadGatewayService', () => ({
  parseContactRecordRef: vi.fn(),
  ContactReadGatewayService: class { detail = state.contactDetail },
}))
vi.mock('../../../../services/semantic-memory/admission/SemanticSourceAdmissionService', () => ({
  createSemanticSourceAdmissionService: () => ({ read: state.admission }),
}))

import { executeCanonicalAgentTaskTool } from './taskTools'
import { exposedToolSchemas } from '../schemas'
import type { CanonicalAgentExecutorContext } from './shared'

const TENANT = '11111111-1111-4111-8111-111111111111'
const USER = '22222222-2222-4222-8222-222222222222'
const AGENT = '33333333-3333-4333-8333-333333333333'
const COMPANY = '44444444-4444-4444-8444-444444444444'
const CONTACT = '55555555-5555-4555-8555-555555555555'
const TASK = '66666666-6666-4666-8666-666666666666'
const PROFILE = '77777777-7777-4777-8777-777777777777'
const REF = '88888888-8888-4888-8888-888888888888'

function context(extra: Record<string, unknown> = {}) {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({
    executeQuery: async (query: CompiledQuery) => {
      queries.push(query)
      return { rows: query.sql.includes('from "object_ref"') ? [{ id: REF }] : query.sql.includes('from "task"')
        ? [{ id: TASK, assigned_agent_id: null, assignee_user_profile_id: PROFILE, status: 'todo', board_id: null }]
        : [] }
    },
  }) as never
  const db = new Kysely<Database>({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: database => new PostgresIntrospector(database),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
  const payload = { title: 'TEST 1.74 NORPRO nachfassen', assignee_user_profile_id: PROFILE, ...extra }
  const ctx = { input: { tenantId: TENANT, agentId: AGENT, userId: USER,
    toolName: 'task_create', payload, runtime: { sessionId: 'session', runId: 'run', stepId: 'step' } },
    db, parsed: { data: payload } } as CanonicalAgentExecutorContext
  return { ctx, queries }
}

// Zeilen geprüft auf 7b8c0e6cbff2c057944ec95498f2a7bb4c7ce8c9 (Schritt 8).
describe('1.74 link task objects through tasks.create', () => {
  beforeEach(() => {
    state.companyDetail.mockReset().mockResolvedValue({ status: 'success' })
    state.contactDetail.mockReset().mockResolvedValue({ status: 'success' })
    state.admission.mockReset().mockResolvedValue({ admitted: true })
    state.execute.mockReset().mockImplementation(async (command) => ({ status: 'success',
      action_log_id: 'action', execution: { status: 'success' }, data: [{ type: 'task.create.result',
        task: { id: TASK, company_id: command.raw_intent.payload.company_id ?? null,
          contact_id: command.raw_intent.payload.contact_id ?? null } }] }))
  })

  it('1.74 link forwards a readable company and contact in the existing create command', async () => {
    const { ctx, queries } = context({ company_id: COMPANY, contact_id: CONTACT })
    const result = JSON.parse((await executeCanonicalAgentTaskTool(ctx))!)
    expect(result.task).toMatchObject({ id: TASK, company_id: COMPANY, contact_id: CONTACT })
    expect(state.execute).toHaveBeenCalledOnce()
    expect(state.execute.mock.calls[0]?.[0].raw_intent).toMatchObject({ intent: 'tasks.create',
      payload: { company_id: COMPANY, contact_id: CONTACT } })
    expect(state.companyDetail).toHaveBeenCalledWith({ tenantId: TENANT, companyId: COMPANY })
    expect(state.contactDetail).toHaveBeenCalledWith({ tenantId: TENANT, contactId: CONTACT })
    for (const query of queries.filter(query => query.sql.includes('from "object_ref"'))) {
      expect(query.parameters).toContain(TENANT)
    }
  })

  it.each(['company', 'contact'])('1.74 link refuses an unreadable or foreign %s before any task is created', async kind => {
    const reader = kind === 'company' ? state.companyDetail : state.contactDetail
    reader.mockResolvedValue({ status: 'not_found' })
    const { ctx, queries } = context({ [`${kind}_id`]: kind === 'company' ? COMPANY : CONTACT })
    const result = JSON.parse((await executeCanonicalAgentTaskTool(ctx))!)
    expect(result).toMatchObject({ error_code: 'SCHEMA_VALIDATION_FAILED' })
    expect(state.execute).not.toHaveBeenCalled()
    expect(queries.some(query => query.sql.includes('from "task"'))).toBe(false)
  })

  it('1.74 link respects no_ai_usage admission before task creation', async () => {
    state.admission.mockResolvedValue({ admitted: false, hardBlock: 'no_ai_usage' })
    const { ctx } = context({ company_id: COMPANY })
    expect(JSON.parse((await executeCanonicalAgentTaskTool(ctx))!)).toMatchObject({ error_code: 'SCHEMA_VALIDATION_FAILED' })
    expect(state.execute).not.toHaveBeenCalled()
  })

  it('1.74 link preserves task creation without object selectors', async () => {
    const { ctx } = context()
    const result = JSON.parse((await executeCanonicalAgentTaskTool(ctx))!)
    expect(result.task_create_postconditions.created).toBe(true)
    expect(state.companyDetail).not.toHaveBeenCalled()
    expect(state.contactDetail).not.toHaveBeenCalled()
    expect(state.admission).not.toHaveBeenCalled()
    const payload = state.execute.mock.calls[0]?.[0].raw_intent.payload
    expect(payload).not.toHaveProperty('company_id')
    expect(payload).not.toHaveProperty('contact_id')
  })

  it('1.74 link accepts nullable exact object selectors in the native strict tool schema', () => {
    expect(exposedToolSchemas.task_create.safeParse({ title: 'Follow up', company_id: COMPANY, contact_id: CONTACT }).success).toBe(true)
    expect(exposedToolSchemas.task_create.safeParse({ title: 'Follow up', company_id: null, contact_id: null }).success).toBe(true)
    expect(exposedToolSchemas.task_create.safeParse({ title: 'Follow up', company_id: 'foreign-name' }).success).toBe(false)
  })
})
