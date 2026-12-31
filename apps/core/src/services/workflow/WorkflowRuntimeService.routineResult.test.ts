import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createRecordingKysely } from '../../tests/recording-kysely'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'

const mocks = vi.hoisted(() => ({ db: undefined as any, enqueue: vi.fn(), ready: vi.fn(), failed: vi.fn() }))
vi.mock('../../config/database', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), getDatabase: () => mocks.db }))
vi.mock('../../ai-employees/agentTrigger', () => ({ enqueueAiEmployeeRun: mocks.enqueue }))
vi.mock('../../ai-employees/registry', () => ({ resolveRunnableAgentLoopVersionId: () => 'test' }))
vi.mock('../../coreengine', () => ({ coreEngine: {} }))
vi.mock('../../queues', () => ({ getWorkflowRunQueue: vi.fn() }))
vi.mock('../AutomationService', () => ({ automationService: {} }))
vi.mock('../ProposalService', () => ({ proposalService: {} }))
vi.mock('../../ai-runtime/profiles/RuntimeProfileResolver', () => ({ RuntimeProfileResolver: class {} }))
vi.mock('../NotificationService', () => ({
  NotificationService: class { notifyResultReady = mocks.ready; notifyRoutineRunFailed = mocks.failed },
}))

import { WorkflowRuntimeService } from './WorkflowRuntimeService'
import { proactiveUnavailableSourceNotice } from '../ProactiveWakeText'

const scope = { tenantId: '00000000-0000-4000-8000-000000000001', userId: '00000000-0000-4000-8000-000000000002' }
const runId = '00000000-0000-4000-8000-000000000003'
const automationId = '00000000-0000-4000-8000-000000000004'
const resultId = '00000000-0000-4000-8000-000000000005'
const statementId = '00000000-0000-4000-8000-000000000006'
const title = 'TEST 9.22 Kurzbericht'
const firstParagraph = 'TEST Ergebnis: Die Prüfung ist erledigt.\nAlle Testwerte sind vorhanden.'
const resultText = `${firstParagraph}\n \nTEST Zweiter Absatz bleibt vollständig erhalten.`

function setup(runKind = 'main', failStorage = false, signer = scope.userId) {
  let running = true
  let stored = false
  const receipt = { id: resultId, created_at: '2026-11-16T09:00:00Z', state: 'neu' }
  const recording = createRecordingKysely(index => {
    const { sql, parameters } = recording.queries[index]!
    if (sql.startsWith('update "automation_run"')) {
      expect(sql).toContain('"status" =')
      expect(parameters).toEqual(expect.arrayContaining([scope.tenantId, runId, 'running']))
      if (!running) return []
      running = false
      return [{ id: runId, tenant_id: scope.tenantId, automation_id: automationId, run_kind: runKind }]
    }
    if (sql.includes('from "automation"')) {
      expect(parameters).toEqual([scope.tenantId, automationId])
      return [{ name: title, created_by: scope.userId, signoff_user_id: signer, origin: 'lane_test' }]
    }
    if (sql.includes('INSERT INTO public.b_result (')) {
      if (failStorage) throw new Error('TEST storage unavailable')
      if (stored) return [] // Simulate the existing ledger's unique identity conflict.
      stored = true
      return [receipt]
    }
    if (sql.includes('SELECT result.id,result.created_at,result.state')) return [receipt]
    if (sql.includes('INSERT INTO public.b_result_statement')) return [{ id: statementId }]
    if (sql.startsWith('insert into "automation_run_item"') ||
        sql.startsWith('insert into "workflow_result_artifact"') ||
        sql.includes('INSERT INTO public.b_result_evidence') ||
        sql.includes('INSERT INTO public.audit_activity')) return []
    throw new Error(`Unexpected SQL: ${sql}`)
  })
  mocks.db = recording.db
  const service = new WorkflowRuntimeService()
  // Snapshot projection is unchanged; exercise settlement, artifacts, real envelope SQL and bell.
  const snapshot = vi.spyOn(service as any, 'persistRunResultSnapshot').mockResolvedValue(undefined)
  const complete = (agentStatus = 'completed', text: string | null = resultText) =>
    runWithDatabaseTenantContext(scope, () => service.completeAgentRun({
      tenantId: scope.tenantId, runId, agentStatus, resultText: text,
    }))
  return { ...recording, service, snapshot, complete }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.ready.mockResolvedValue({ id: 'TEST notice' })
  mocks.failed.mockResolvedValue(undefined)
})

describe('Routine result storage', () => {
  it('runs as the creator, checks the run person, and delivers the result to the named signer', async () => {
    const signer = '00000000-0000-4000-8000-000000000007'
    const row = { created_by: scope.userId, signoff_user_id: signer, user_id: scope.userId, holder_agent_id: 'agent' }
    mocks.db = createRecordingKysely(() => [row]).db
    const runtime = new WorkflowRuntimeService()
    vi.spyOn(runtime as any, 'emitTrace').mockResolvedValue(undefined)
    const start = () => (runtime as any).startAgentRunNode({
      tenantId: scope.tenantId, runId, traceId: 'trace', nodeId: 'n', nodeConfig: { text: 'TEST' },
    })
    await expect(start()).resolves.toBeNull()
    expect(mocks.enqueue).toHaveBeenCalledWith(expect.objectContaining({ requestedByUserId: scope.userId }))
    row.user_id = signer
    await expect(start()).resolves.toMatchObject({ code: 'WORKFLOW_RUN_USER_REQUIRED' })
    expect(mocks.enqueue).toHaveBeenCalledOnce()

    const { complete, queries } = setup('main', false, signer)
    await complete()
    const result = queries.find(q => q.sql.includes('INSERT INTO public.b_result ('))
    expect(result?.parameters).toContain(JSON.stringify({ actor: 'routine', requested_by_user_id: scope.userId }))
    expect(result?.parameters).not.toContain(signer)
    expect(mocks.ready).toHaveBeenCalledWith(expect.objectContaining({ userId: signer, entityId: runId, body: resultText }))
    expect(mocks.ready.mock.calls[0]![0]).not.toHaveProperty('metadata.b_result_id')
  })

  it('stores a successful main result with one statement/evidence and settles only once', async () => {
    const { complete, queries, snapshot } = setup()
    await complete()
    await complete()
    const results = queries.filter(q => q.sql.includes('INSERT INTO public.b_result ('))
    expect(results).toHaveLength(1)
    expect(results[0]!.parameters).toEqual(expect.arrayContaining([
      scope.tenantId, scope.userId, `automation_run:${runId}`, title,
      resultText, 'normal', false, 'routine', 'routine_result', '{}', '[]',
      JSON.stringify({ actor: 'routine', requested_by_user_id: scope.userId }),
    ]))
    const statements = queries.filter(q => q.sql.includes('INSERT INTO public.b_result_statement'))
    const evidence = queries.filter(q => q.sql.includes('INSERT INTO public.b_result_evidence'))
    expect(statements).toHaveLength(1)
    expect(statements[0]!.parameters).toEqual([scope.tenantId, scope.userId, resultId, 0, firstParagraph])
    expect(evidence).toHaveLength(1)
    expect(evidence[0]!.parameters).toEqual([
      scope.tenantId, scope.userId, resultId, statementId, 0, `automation_run:${runId}`, firstParagraph,
    ])
    expect(queries.filter(q => q.sql.startsWith('insert into "workflow_result_artifact"'))).toHaveLength(1)
    expect(snapshot).toHaveBeenCalledOnce()
    expect(mocks.ready).toHaveBeenCalledOnce()
    expect(mocks.ready).toHaveBeenCalledWith(expect.objectContaining({
      userId: scope.userId, entityId: runId, title, body: resultText, origin: 'lane_test',
    }))
    expect(snapshot.mock.invocationCallOrder[0]).toBeLessThan(mocks.ready.mock.invocationCallOrder[0]!)
  })

  it('replaying the envelope uses the same ledger identity and adds no statement or evidence', async () => {
    const { complete, service, queries } = setup()
    await complete()
    await runWithDatabaseTenantContext(scope, () => (service as any).storeRoutineResult({
      tenantId: scope.tenantId, run: { id: runId, automation_id: automationId }, resultText,
    }))
    const results = queries.filter(q => q.sql.includes('INSERT INTO public.b_result ('))
    expect(results).toHaveLength(2)
    expect(results[0]!.parameters).toEqual(results[1]!.parameters)
    expect(results.every(q => q.sql.includes('ON CONFLICT DO NOTHING'))).toBe(true)
    expect(queries.filter(q => q.sql.includes('INSERT INTO public.b_result_statement'))).toHaveLength(1)
    expect(queries.filter(q => q.sql.includes('INSERT INTO public.b_result_evidence'))).toHaveLength(1)
    expect(queries.some(q => q.parameters.includes('b_result.duplicate.routine'))).toBe(true)
  })

  it('keeps preparation results out of the ledger and bell', async () => {
    const { complete, queries } = setup('preparation')
    await complete()
    expect(queries.some(q => q.sql.includes('public.b_result'))).toBe(false)
    expect(mocks.ready).not.toHaveBeenCalled()
  })

  it('stores the conclusion without a leading unavailable-source notice', async () => {
    const notice = proactiveUnavailableSourceNotice([{ source: 'mail', status: 'unavailable' }])
    const { complete, queries } = setup()
    await complete('completed', `${notice}\n\n${resultText}`)
    const statements = queries.filter(q => q.sql.includes('INSERT INTO public.b_result_statement'))
    expect(statements).toHaveLength(1)
    expect(statements[0]!.parameters).toEqual([scope.tenantId, scope.userId, resultId, 0, firstParagraph])
  })

  it.each([{ ...scope, tenantId: scope.userId }, { ...scope, userId: scope.tenantId }])(
    'denies a different tenant or signing user before ledger SQL (%j)', async actor => {
      const { service, queries } = setup()
      await expect(runWithDatabaseTenantContext(actor, () => (service as any).storeRoutineResult({
        tenantId: scope.tenantId, run: { id: runId, automation_id: automationId }, resultText,
      }))).rejects.toThrow('B_RESULT_OWNER_CONTEXT_REQUIRED')
      expect(queries.some(q => q.sql.includes('public.b_result'))).toBe(false)
    },
  )

  it.each([['failed', resultText], ['completed', '   '], ['completed', 'ROUTINE_CANNOT_DO: TEST unavailable']])(
    'keeps an unsuccessful result out of the ledger (%s, %s)', async (status, text) => {
      const { complete, queries } = setup()
      await complete(status, text)
      expect(queries.some(q => q.sql.includes('public.b_result'))).toBe(false)
      expect(mocks.ready).not.toHaveBeenCalled()
      expect(mocks.failed).toHaveBeenCalledOnce()
    },
  )

  it('logs a storage error while retaining successful settlement, artifact and bell', async () => {
    const { complete, queries } = setup('main', true)
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      await expect(complete()).resolves.toBeUndefined()
      const settlement = queries.find(q => q.sql.startsWith('update "automation_run"'))!
      expect(settlement.parameters[0]).toBe('success')
      expect(queries.filter(q => q.sql.startsWith('update "automation_run"'))).toHaveLength(1)
      expect(queries.filter(q => q.sql.startsWith('insert into "workflow_result_artifact"'))).toHaveLength(1)
      expect(log).toHaveBeenCalledWith('[WorkflowRuntimeService] Routine result storage failed', expect.any(Error))
      expect(mocks.ready).toHaveBeenCalledOnce()
      expect(mocks.failed).not.toHaveBeenCalled()
    } finally { log.mockRestore() }
  })
})

describe('unsigned event instructions', () => {
  async function run(config: Record<string, unknown>, shared: boolean, creator = scope.userId) {
    const db = createRecordingKysely(i => {
      const { sql, parameters } = db.queries[i]!
      if (sql.includes('from "automation" as "a"') && parameters.includes(automationId)) return [{ id: automationId }]
      if (sql.includes('from "chat_threads"') && parameters.includes('tenant') && parameters.includes(resultId)) {
        return [{ id: resultId }]
      }
      if (sql.includes('from "automation_run" as "run"')) return [{
        user_id: scope.userId, created_by: creator, updated_by: scope.userId, signoff_user_id: null,
        trigger_type: 'event', inputs_snapshot: { trigger_context: { onboarding_sent_emails: true } },
      }]
      return []
    })
    mocks.db = db.db
    const runtime = new WorkflowRuntimeService()
    const call = vi.spyOn(runtime as any, 'executeCoreEngineWithTimeout').mockResolvedValue({
      status: 'success', action_log_id: null, execution: { status: 'executed', mutation_count: 0 },
    })
    const result = await (runtime as any).continueTraversal({
      tenantId: scope.tenantId, userId: scope.userId, runId, traceId: runId, hatId: null,
      compiledNodes: {
        start: { type: 'trigger.event', config: {}, next: 'tool' },
        tool: { type: 'tool.call', config },
      },
      compilerMeta: { shared_instructions: shared },
      startNodeId: 'start', state: { vars: {}, last_result: null }, stepOffset: 0, outputCount: 0,
    })
    return { result, call }
  }

  it.each([
    { tool_key: 'coreengine_execute_intent', payload: { intent: 'email.thread_read_full', payload: { thread_id: runId } } },
    { tool_key: 'coreengine_execute_intent', payload: { intent: 'calendar.entries_recent', payload: {} } },
    { tool_key: 'workspace.latest_prepared_brief', payload: { domains: ['mails', 'schedules'] } },
    { tool_key: 'hat_onboarding_stage_run', payload: { stage: 'sent_incoming_map' } },
    { tool_key: 'hat_onboarding_stage_run', payload: { stage: 'context', hat_id: automationId } },
  ])('does not execute another writer’s private read after the creator republishes (%j)', async config => {
    const { call, result } = await run(config, true)
    expect(call).not.toHaveBeenCalled()
    expect(result.terminalStatus).toBe('failed')
  })

  it('checks the actual overwrite target of a nested import before execution', async () => {
    const { call } = await run({ tool_key: 'coreengine_execute_intent',
      payload: { intent: 'automations.import', payload: {
        automation_id: resultId, overwrite_automation_id: automationId, payload: {},
      } } }, true)
    expect(call).not.toHaveBeenCalled()
  })

  it('keeps workspace chat available without using the triggering member’s private conversation', async () => {
    const message = (thread_id: string) => run({ tool_key: 'coreengine_execute_intent',
      payload: { intent: 'chat.message.create', payload: { thread_id, role: 'user', content: 'TEST' } } }, true)
    expect((await message(runId)).call).not.toHaveBeenCalled()
    expect((await message(resultId)).call).toHaveBeenCalledOnce()
  })

  it('keeps task reads in a mixed brief when a colleague triggers the workflow', async () => {
    const { call, result } = await run({ tool_key: 'workspace.latest_prepared_brief',
      payload: { limit: 3, domains: ['tasks', 'mails'] } }, false, automationId)
    expect(result.terminalStatus).toBe('success')
    expect(call.mock.calls[0]![0]).toMatchObject({ principal_id: scope.userId,
      raw_intent: { intent: 'workspace.latest_brief', payload: { limit: 3, domains: ['tasks'] } } })
  })

  it('keeps shared task tools and the sole author’s personal reads', async () => {
    const shared = await run({ tool_key: 'tasks_search', payload: {} }, true)
    expect(shared.call.mock.calls[0]![0]).toMatchObject({ principal_id: scope.userId, raw_intent: { intent: 'tasks.search' } })
    const own = await run({ tool_key: 'workspace.latest_prepared_brief', payload: { domains: ['mails'] } }, false)
    expect(own.call.mock.calls[0]![0]).toMatchObject({ principal_id: scope.userId,
      raw_intent: { intent: 'workspace.latest_brief', payload: { domains: ['mails'] } } })
  })
})
