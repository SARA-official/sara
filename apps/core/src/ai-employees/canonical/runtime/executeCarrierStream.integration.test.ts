import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { sql } from 'kysely'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NativeToolCall } from '../../../services/AIService'
import type { ProviderStreamDelta } from '../../../ai-runtime/gateway/types'
import { toolCallNormalizer } from '../../../ai-runtime/tools/ToolCallNormalizer'
import { runWithDatabaseTenantContext } from '../../../services/DatabaseTenantContext'
import {
  createTenantContextTestDb,
  createTestDb,
  ensureTenant,
  requireDraftMigrationTestDatabaseUrl,
} from '../../../tests/heartbeat/test-fixtures'
import { executeCanonicalAgentTool, type CanonicalAgentExecutorInput } from '../tools/executor'
import type { CatalogOperationResolution } from '../tools/executor/capabilityTools'
import { ChatReplyStream } from './chatReplyStream'
import { createCanonicalAgentToolReferenceStore } from './loopPromptCompaction'
import { dispatchCanonicalAgentOperation } from './tool-execution/canonicalToolDispatch'
import { admitChatExecutionCarrier } from './toolSchemaProjection'
import { appendStepRecord, beginStepRecord, settleStepRecord, settleStepRecordInTransaction } from './stepRecovery'
import { chatToolModelView } from './chatToolModelView'
import {
  buildReadAdapterResult,
  publishReadAdapterPartial,
  runReadAdapterWithDeadline,
} from '../../../services/read-adapters/ReadAdapter'

/**
 * Stage B seam harness: scripted provider deltas -> real stream/parser -> real common admission
 * -> real A preparation/dispatch -> real canonical executor and disposable Schema V1 PostgreSQL.
 * This is not a leased-loop test. Stage C additionally seeds disposable isolated step fixtures
 * from real artificial-deadline results; it never writes synthetic steps into Demo.
 * The read operation is the side-effect-free calculator; the guarded write creates a TEST task
 * result. Fixture restore gives every wire shape the same task/OCC baseline, without a fake backend.
 *
 * Run only after the carrying train is ONLINE, through the canonical isolated test-db runner:
 * pnpm test-db run --mode schema-v1 --timeout 300 -- env SARA_INTEGRATION_RUNTIME_ROLE=sara_app
 *   pnpm test:integration:core -- src/ai-employees/canonical/runtime/executeCarrierStream.integration.test.ts
 */

// Reuse the canonical fail-closed disposable-server URL/identity guard; no draft is applied here.
requireDraftMigrationTestDatabaseUrl()
const admin = createTestDb()
const runtimeDb = createTenantContextTestDb()
const tenantId = randomUUID()
const foreignTenantId = randomUUID()
const agentId = randomUUID()
const foreignAgentId = randomUUID()
const hatId = randomUUID()
const foreignHatId = randomUUID()
const taskId = randomUUID()
const foreignTaskId = randomUUID()
const readSessionId = randomUUID()
const readRunId = randomUUID()
const baseline = new Date('2026-01-01T12:00:00.000Z')
const shapes = ['native', 'capability_use', 'execute'] as const
type Shape = typeof shapes[number]
const authorizedTools = [{ name: 'calculate' }, { name: 'task_result_create' }, { name: 'workspace_read' }, { name: 'task_create' }]
const loadedTools = authorizedTools.map(tool => tool.name)
const backendInputs: CanonicalAgentExecutorInput[] = []

async function seedTenant(ten: string, hat: string, agent: string, task: string): Promise<void> {
  await ensureTenant(admin, ten)
  await admin.insertInto('hats').values({ id: hat, tenant_id: ten, name: 'TEST execute carrier',
    description: 'Isolated carrier fixture', links: {}, icon: 'test', color: '#005f5b',
    sort_order: 1, is_default: false, is_system: false, created_at: baseline, updated_at: baseline,
  } as never).execute()
  await admin.insertInto('agent').values({ id: agent, tenant_id: ten, name: 'TEST execute carrier',
    agent_key: `test-execute-${agent}`, display_name: 'TEST execute carrier', role: 'communicator',
    capabilities: [], active_projects: [], status: 'active', created_by: 'system', hat_id: hat,
    created_at: baseline, updated_at: baseline,
  } as never).execute()
  await admin.insertInto('task').values({ id: task, tenant_id: ten, title: 'TEST execute carrier task',
    description: 'Disposable test data', status: 'in_progress', priority: 'medium', hat_id: hat,
    assigned_agent_id: agent, agent_loop_version: 'canonical', created_at: baseline, updated_at: baseline,
  } as never).execute()
}

async function restoreCallerFixture(): Promise<void> {
  await admin.deleteFrom('agent_session_step').where('tenant_id', '=', tenantId)
    .where('run_id', '=', readRunId).execute()
  await admin.updateTable('agent_session_run').set({ rejected_steps: 0, repaired_calls: 0,
    lease_owner: 'counter-fixture', lease_generation: 1,
    lease_expires_at: new Date(Date.now() + 600_000),
  }).where('tenant_id', '=', tenantId).where('id', '=', readRunId).execute()
  await admin.deleteFrom('task_result').where('tenant_id', '=', tenantId).execute()
  await admin.updateTable('task').set({ updated_at: baseline }).where('tenant_id', '=', tenantId)
    .where('id', '=', taskId).execute()
  const task = await admin.selectFrom('task').select('updated_at').where('id', '=', taskId)
    .where('tenant_id', '=', tenantId).executeTakeFirstOrThrow()
  expect(task.updated_at.toISOString()).toBe(baseline.toISOString())
  backendInputs.length = 0
}

async function foreignFingerprint(): Promise<unknown> {
  const result = await sql<{ tasks: string; results: string }>`SELECT
    (SELECT coalesce(md5(string_agg(md5(p::text), '' ORDER BY md5(p::text))), '')
       FROM task p WHERE p.tenant_id = ${foreignTenantId}) AS tasks,
    (SELECT coalesce(md5(string_agg(md5(p::text), '' ORDER BY md5(p::text))), '')
       FROM task_result p WHERE p.tenant_id = ${foreignTenantId}) AS results`.execute(admin)
  return result.rows[0]
}

/** Only provider transport is scripted. The production normalizer parses its buffered bytes. */
async function providerTurn(shape: Shape, operation: string, args: Record<string, unknown>): Promise<NativeToolCall> {
  const name = shape === 'native' ? operation : shape
  const payload = shape === 'native' ? args : shape === 'execute'
    ? { operation, arguments: args } : { tool_name: operation, arguments: args }
  const bytes = JSON.stringify(payload)
  const callId = 'scripted-tool-call'
  const transport = async function* (): AsyncGenerator<ProviderStreamDelta> {
    yield { type: 'start', attemptId: 'scripted-provider-attempt' }
    for (let offset = 0; offset < bytes.length; offset += 7) {
      yield { type: 'tool_call', index: 0, ...(offset === 0 ? { id: callId, name } : {}),
        arguments: bytes.slice(offset, offset + 7) }
    }
  }
  const stream = new ChatReplyStream({ wrapperToolName: ['capability_use', 'execute'],
    filterText: text => text, beforeRelease: async () => undefined,
    release: async () => { throw new Error('Business-operation turns must not publish a reply.') },
  })
  let bufferedName = '', bufferedId = '', bufferedArguments = ''
  for await (const delta of transport()) {
    await stream.consume(delta)
    if (delta.type !== 'tool_call') continue
    bufferedName += delta.name ?? ''
    bufferedId += delta.id ?? ''
    bufferedArguments += delta.arguments ?? ''
  }
  const [parsed] = toolCallNormalizer.fromOpenAIChat({ tool_calls: [{ id: bufferedId,
    type: 'function', function: { name: bufferedName, arguments: bufferedArguments } }] })
  expect(parsed).toBeDefined()
  expect(parsed!.validation_error).toBeUndefined()
  return { id: parsed!.id, name: parsed!.name, arguments: parsed!.arguments_json }
}

async function runTurn(shape: Shape, operation: string, args: Record<string, unknown>, options: {
  loaded?: readonly string[]
  catalog?: ReadonlyMap<string, CatalogOperationResolution>
  runtime?: CanonicalAgentExecutorInput['runtime']
} = {}) {
  const wire = await providerTurn(shape, operation, args)
  const call = admitChatExecutionCarrier(wire, { authorizedTools, loadedTools: options.loaded ?? loadedTools,
    executeOffered: true, catalogOperations: options.catalog ?? new Map() })
  if (call.validationError) return { wire, call, prepared: null, result: null }
  return runWithDatabaseTenantContext({ tenantId, userId: null, tenantRole: 'admin', isPlatformAdmin: false }, async () => {
    const prepared = await dispatchCanonicalAgentOperation({ db: runtimeDb, tenantId, agentId,
      userId: null, sourceType: 'task', state: {
        context: { task: { id: taskId, updated_at: baseline }, subtasks: [], results: [] } as never,
        session: { id: options.runtime?.sessionId ?? randomUUID() }, run: { id: options.runtime?.runId ?? randomUUID() },
        referenceStore: createCanonicalAgentToolReferenceStore(),
      }, sourceAdapter: {
        injectHiddenFields: async () => { throw new Error('This task fixture needs no chat hidden fields.') },
        executeTool: async input => {
          // This port binds the existing executor to the isolated DB; it implements no effects.
          const concrete = input as CanonicalAgentExecutorInput
          backendInputs.push(concrete)
          return executeCanonicalAgentTool(concrete, runtimeDb)
        },
      },
    }, call.name, call.arguments, null)
    const result = await prepared.execute({ runtime: options.runtime })
    return { wire, call, prepared: prepared.payload, result }
  })
}

const writeArguments = () => ({ task_id: taskId, result_type: 'markdown',
  title: 'TEST carrier result', content: 'TEST exact guarded result', status: 'draft' })

beforeAll(async () => {
  await seedTenant(tenantId, hatId, agentId, taskId)
  await seedTenant(foreignTenantId, foreignHatId, foreignAgentId, foreignTaskId)
  await admin.insertInto('agent_session').values({ id: readSessionId, tenant_id: tenantId,
    session_type: 'task', source_entity_type: 'task', source_entity_id: taskId, agent_id: agentId,
  }).execute()
  await admin.insertInto('agent_session_run').values({ id: readRunId, tenant_id: tenantId,
    session_id: readSessionId,
  }).execute()
  expect(await admin.selectFrom('agent_session_run').select(['rejected_steps', 'repaired_calls'])
    .where('tenant_id', '=', tenantId).where('id', '=', readRunId).executeTakeFirstOrThrow())
    .toEqual({ rejected_steps: 0, repaired_calls: 0 })
  const identity = await runWithDatabaseTenantContext({ tenantId, tenantRole: 'admin' }, () =>
    sql<{ role: string; tenant: string }>`SELECT current_user::text AS role,
      public.app_current_tenant_id()::text AS tenant`.execute(runtimeDb))
  expect(identity.rows[0]).toEqual({ role: 'sara_app', tenant: tenantId })
})

describe('stage E persisted dispatch counters on the real settlement path', () => {
  const counters = () => admin.selectFrom('agent_session_run').select(['rejected_steps', 'repaired_calls'])
    .where('tenant_id', '=', tenantId).where('id', '=', readRunId).executeTakeFirstOrThrow()
  const asCaller = <T>(work: () => Promise<T>) => runWithDatabaseTenantContext({
    tenantId, userId: null, tenantRole: 'admin', isPlatformAdmin: false,
  }, work)
  const identity = (call: string, index: number, payload: Record<string, unknown>) => ({
    db: runtimeDb, tenantId, sessionId: readSessionId, runId: readRunId,
    runLeaseOwner: 'counter-fixture', runLeaseGeneration: 1,
    stepIndex: index, toolCallId: call, toolKey: 'calculate', inputJson: payload, normalizedInputJson: payload,
  })

  it('stores 1 rejected step and 1 repaired call, not one count per repair receipt', async () => {
    const before = await foreignFingerprint()
    const denied = await runTurn('execute', 'workspace_read', {
      domain: 'email', read_mode: 'enumeration', answer_contract: 'list',
    }, { runtime: { sessionId: readSessionId, runId: readRunId, readSurface: 'task' } })
    expect(JSON.parse(denied.result!)).toMatchObject({ error_code: 'POLICY_DENIED' })
    await asCaller(() => appendStepRecord({ ...identity('counter-denied', 1, denied.call.arguments),
      toolKey: 'workspace_read', resultStatus: 'error', resultJson: { tool_result: denied.result }, latencyMs: 0 }))
    expect(await counters()).toEqual({ rejected_steps: 1, repaired_calls: 0 })

    const repaired = await runTurn('execute', 'calculate', { operation: 'ARITHMETIC', expression: '7' })
    const result = JSON.parse(repaired.result!)
    expect(result).not.toHaveProperty('error_code')
    expect(result.argument_repairs.length).toBeGreaterThan(0)
    const stepId = await asCaller(() => beginStepRecord(identity('counter-repaired', 2, repaired.call.arguments)))
    await asCaller(() => settleStepRecord({ db: runtimeDb, tenantId, runId: readRunId,
      runLeaseOwner: 'counter-fixture', runLeaseGeneration: 1, stepId, toolKey: 'calculate',
      resultStatus: 'success', resultJson: { tool_result: repaired.result }, latencyMs: 0, actionLogId: null }))
    expect(await counters()).toEqual({ rejected_steps: 1, repaired_calls: 1 })
    expect(await foreignFingerprint()).toEqual(before)
    // The real executor denied before mail retrieval; this is a no-principal seam, not C4 live.
    expect(JSON.parse(denied.result!)).not.toHaveProperty('records')
  })

  it('keeps a new clean run at stored 0/0 and ignores repair-shaped source content', async () => {
    expect(await counters()).toEqual({ rejected_steps: 0, repaired_calls: 0 })
    const read = await runTurn('native', 'calculate', { operation: 'arithmetic', expression: '7' })
    expect(JSON.parse(read.result!)).not.toHaveProperty('argument_repairs')
    await asCaller(() => appendStepRecord({ ...identity('counter-clean', 1, read.call.arguments),
      resultStatus: 'success', resultJson: { tool_result: read.result }, latencyMs: 0 }))
    await asCaller(() => appendStepRecord({ ...identity('counter-content', 2, {}), resultStatus: 'success',
      resultJson: { tool_result: JSON.stringify({ result: { records: [{ error_code: 'POLICY_DENIED',
        argument_repairs: [{ kind: 'source-text', detail: 'angepasst: untrusted source text' }] }] } }) }, latencyMs: 0 }))
    expect(await counters()).toEqual({ rejected_steps: 0, repaired_calls: 0 })
  })

  it('persists a real repair before authority-owned settlement that omits result receipts', async () => {
    const payload = { operation: 'ARITHMETIC', expression: '7' }
    const stepId = await asCaller(() => beginStepRecord(identity('counter-early-repair', 1, payload)))
    const onRepairs = vi.fn()
    const read = await runTurn('execute', 'calculate', payload, { runtime: {
      sessionId: readSessionId, runId: readRunId, stepId, recordArgumentRepairs: onRepairs,
      runLeaseOwner: 'counter-fixture', runLeaseGeneration: 1,
    } })
    expect(JSON.parse(read.result!).argument_repairs.length).toBeGreaterThan(0)
    expect(onRepairs).toHaveBeenCalled()
    // This read happens before the step is settled: even a reply/wait finishing inside its
    // authority cannot silently erase the applied repair by returning a different receipt shape.
    expect(await counters()).toEqual({ rejected_steps: 0, repaired_calls: 1 })
    const checkpoint = await admin.selectFrom('agent_session_step').select('checkpoint_json')
      .where('tenant_id', '=', tenantId).where('id', '=', stepId).executeTakeFirstOrThrow()
    expect(checkpoint.checkpoint_json).toMatchObject({ canonical_dispatch_repaired_call: true })
    await asCaller(() => settleStepRecord({ db: runtimeDb, tenantId, runId: readRunId,
      runLeaseOwner: 'counter-fixture', runLeaseGeneration: 1, stepId, toolKey: 'calculate',
      resultStatus: 'success', resultJson: { authority_receipt: 'No argument_repairs field' }, latencyMs: 0, actionLogId: null }))
    expect(await counters()).toEqual({ rejected_steps: 0, repaired_calls: 1 })
  })

  it('rolls counters back with settlement, refuses duplicate settlement and fences foreign tenants', async () => {
    const stepId = await asCaller(() => beginStepRecord(identity('counter-atomic', 1, {})))
    const outcome = { db: runtimeDb, tenantId, runId: readRunId, runLeaseOwner: 'counter-fixture',
      runLeaseGeneration: 1, stepId, toolKey: 'calculate', resultStatus: 'error', latencyMs: 0, actionLogId: null,
      resultJson: { tool_result: JSON.stringify({ error_code: 'SCHEMA_VALIDATION_FAILED', message: 'Invalid test call',
        argument_repairs: [{ kind: 'schema_enum_alias', detail: 'angepasst: Test repair.' },
          { kind: 'schema_enum_alias', detail: 'angepasst: Second repair in the same call.' }] }) } }
    await expect(asCaller(() => runtimeDb.transaction().execute(async trx => {
      await settleStepRecordInTransaction({ ...outcome, db: trx })
      throw new Error('TEST rollback after counter write')
    }))).rejects.toThrow('TEST rollback')
    expect(await counters()).toEqual({ rejected_steps: 0, repaired_calls: 0 })
    await expect(runWithDatabaseTenantContext({ tenantId: foreignTenantId, userId: null, tenantRole: 'admin',
      isPlatformAdmin: false }, () => settleStepRecord({ ...outcome, tenantId: foreignTenantId }))).rejects.toThrow()
    expect(await counters()).toEqual({ rejected_steps: 0, repaired_calls: 0 })
    await asCaller(() => settleStepRecord(outcome))
    await expect(asCaller(() => settleStepRecord(outcome))).rejects.toThrow('STEP_SETTLE_FENCE_MISMATCH')
    expect(await counters()).toEqual({ rejected_steps: 1, repaired_calls: 1 })
    console.info('5.45 counters persisted: forced 1/1; clean 0/0; rollback/replay/tenant fences PASS')
  })
})
beforeEach(restoreCallerFixture)
afterAll(async () => {
  await admin.deleteFrom('agent_session_step').where('tenant_id', '=', tenantId)
    .where('run_id', '=', readRunId).execute()
  await admin.deleteFrom('agent_session_run').where('tenant_id', '=', tenantId)
    .where('id', '=', readRunId).execute()
  await admin.deleteFrom('agent_session').where('tenant_id', '=', tenantId)
    .where('id', '=', readSessionId).execute()
  for (const [ten, hat, agent, task] of [[tenantId, hatId, agentId, taskId],
    [foreignTenantId, foreignHatId, foreignAgentId, foreignTaskId]]) {
    await admin.deleteFrom('task_result').where('tenant_id', '=', ten).execute()
    await admin.deleteFrom('task').where('tenant_id', '=', ten).where('id', '=', task).execute()
    await admin.deleteFrom('agent').where('tenant_id', '=', ten).where('id', '=', agent).execute()
    // CoreEngine task creation journals the fixture hat in both canonical receipt owners.
    await admin.deleteFrom('timeline_event').where('tenant_id', '=', ten).execute()
    await admin.deleteFrom('action_log').where('tenant_id', '=', ten).execute()
    await admin.deleteFrom('hats').where('tenant_id', '=', ten).where('id', '=', hat).execute()
    await admin.deleteFrom('ai_policy').where('tenant_id', '=', ten).execute()
    // Invalidate while the tenant still exists, before its cascading epoch deletion.
    await admin.deleteFrom('object_ref').where('tenant_id', '=', ten).execute()
    await admin.deleteFrom('tenant').where('id', '=', ten).execute()
  }
  await runtimeDb.destroy()
  await admin.destroy()
})

/** Actual deadline owner and model projection; only the clock and unfinished source are scripted. */
async function authorizedPartialDeadline() {
  const empty = buildReadAdapterResult<Record<string, unknown>>({ records: [], sourceRefs: [],
    examinedCount: 0, hasMore: true, predicateExhausted: false, negativeClaimsAllowed: false,
    authority: { entity: 'task', source_of_truth: 'task', tenant_scoped: true,
      read_path: 'canonical_domain_service' }, queryShape: 'task.test_deadline', answerContract: 'fact',
  })
  const partial = buildReadAdapterResult({ records: [{ id: taskId, title: 'TEST authorized partial' }],
    sourceRefs: [`task:${taskId}`], examinedCount: 1, hasMore: true,
    predicateExhausted: false, negativeClaimsAllowed: false, authority: empty.meta.authority,
    queryShape: 'task.test_deadline', answerContract: 'fact',
  })
  partial.meta.coverage.total_count = 3
  vi.useFakeTimers()
  try {
    const pending = runReadAdapterWithDeadline({ timeoutMs: 5, emptyResult: empty,
      read: async signal => {
        publishReadAdapterPartial(signal, partial)
        return new Promise<typeof partial>(() => undefined)
      },
    })
    await vi.advanceTimersByTimeAsync(5)
    return await pending
  } finally { vi.useRealTimers() }
}

describe('S2-C deadline and repeated-search seam on isolated Schema V1', () => {
  it('C10: preserves an authorized partial count and deadline in the actual model carrier', async () => {
    const result = await authorizedPartialDeadline()
    expect(result.meta.read_outcome).toMatchObject({ status: 'deadline', timeout_ms: 5 })
    expect(result.records).toEqual([{ id: taskId, title: 'TEST authorized partial' }])
    expect(result.meta.coverage).toMatchObject({ examined_count: 1, total_count: 3,
      complete_for_request: false, negative_claims_allowed: false })
    expect(result.meta.answerability.directive).toContain('mindestens 1 Datensätze von 3')
    const carrier = chatToolModelView('workspace_read', { domain: 'task', question: 'TEST deadline' },
      JSON.stringify({ broker_run_id: randomUUID(), status: 'success', result: { status: 'partial', records: result.records,
        read_adapter_meta: result.meta } }))
    expect(carrier).toContain('deadline')
    expect(JSON.parse(carrier).result.read_adapter_meta.read_outcome.status).toBe('deadline')
    expect(JSON.parse(carrier).result.read_adapter_meta.coverage.examined_count).toBe(1)
    expect(JSON.parse(carrier).result.test_data).toMatchObject({ collapsed_count: 1, source_page_records: 1 })
    expect(carrier).not.toMatch(/"examined_count"\s*:\s*0/)
    expect(carrier).not.toContain('keine Treffer')
  })

  it.each(shapes)('C11: %s cannot execute a third identical search after two durable deadlines', async shape => {
    const payload = { domain: 'task', question: 'TEST unfinished exact search' }
    const deadline = await authorizedPartialDeadline()
    for (let index = 0; index < 2; index++) {
      await admin.insertInto('agent_session_step').values({ id: randomUUID(), tenant_id: tenantId,
        session_id: readSessionId, run_id: readRunId, step_index: index,
        tool_call_id: `deadline-fixture-${index}`, tool_key: 'workspace_read',
        handler_kind: 'native_tool_use', input_json: payload, normalized_input_json: payload,
        result_json: { tool_result: JSON.stringify({ broker_run_id: randomUUID(), result: { status: 'partial',
          records: deadline.records, read_adapter_meta: deadline.meta } }) },
        status: 'completed', result_status: 'success', started_at: baseline,
        completed_at: new Date(baseline.getTime() + index + 1),
      }).execute()
    }
    const wire = await providerTurn(shape, 'workspace_read', payload)
    const call = admitChatExecutionCarrier(wire, { authorizedTools: [{ name: 'workspace_read' }],
      loadedTools: ['workspace_read'], executeOffered: true, catalogOperations: new Map() })
    expect(call.validationError).toBeUndefined()
    const result = await runWithDatabaseTenantContext({ tenantId, userId: null,
      tenantRole: 'admin', isPlatformAdmin: false }, async () => {
      const prepared = await dispatchCanonicalAgentOperation({ db: runtimeDb, tenantId, agentId,
        userId: null, sourceType: 'task', state: {
          context: { task: { id: taskId, updated_at: baseline }, subtasks: [], results: [] } as never,
          session: { id: readSessionId }, run: { id: readRunId },
          referenceStore: createCanonicalAgentToolReferenceStore(),
        }, sourceAdapter: {
          injectHiddenFields: async () => { throw new Error('Read fixture needs no hidden fields.') },
          executeTool: async input => {
            const concrete = input as CanonicalAgentExecutorInput
            backendInputs.push(concrete)
            return executeCanonicalAgentTool(concrete, runtimeDb)
          },
        },
      }, call.name, call.arguments, null)
      return prepared.execute({})
    })
    expect(backendInputs).toHaveLength(0)
    expect(JSON.parse(result)).toMatchObject({ error_code: 'REPEATED_UNSUCCESSFUL_SEARCH',
      status: 'not_executed', executed: false })
    expect(JSON.parse(result).message).toMatch(/two|2/i)
    expect(JSON.parse(result).corrective_action).toMatch(/chang|different|selector/i)
    // This is the exact tool result the existing caller records, not a fabricated assistant reply.
    expect(chatToolModelView('workspace_read', payload, result, false)).toBe(result)
  })
})

describe('S2-B real stream/admission/dispatcher/executor seam on isolated Schema V1', () => {
  it('C14: preserves calculator input/result across native, legacy and execute wire forms', async () => {
    const results = []
    for (const shape of shapes) {
      const r = await runTurn(shape, 'calculate', { operation: 'arithmetic', expression: '17.5% * 80' })
      expect(r.call.validationError).toBeUndefined()
      expect(r.call.name).toBe('calculate')
      expect(JSON.parse(r.result!)).toMatchObject({ rounded: '14.00' })
      results.push({ name: r.call.name, payload: r.prepared, result: r.result })
    }
    expect(results[1]).toEqual(results[0])
    expect(results[2]).toEqual(results[0])
  })

  it('C14: performs the same OCC-guarded TEST task-result write for every wire form', async () => {
    const projections = []
    for (const shape of shapes) {
      await restoreCallerFixture()
      const r = await runTurn(shape, 'task_result_create', writeArguments())
      expect(r.call.validationError).toBeUndefined()
      expect(r.result).toMatch(/^OK:/)
      const rows = await admin.selectFrom('task_result')
        .select(['tenant_id', 'task_id', 'result_type', 'title', 'content', 'status', 'created_by_agent_id'])
        .where('tenant_id', '=', tenantId).execute()
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ task_id: taskId, title: 'TEST carrier result',
        content: 'TEST exact guarded result', created_by_agent_id: agentId })
      expect(backendInputs).toHaveLength(1)
      expect(backendInputs[0]).toMatchObject({ tenantId, agentId, userId: null })
      projections.push({ tool: r.call.name, normalizedInput: r.prepared, rows })
    }
    expect(projections[1]).toEqual(projections[0])
    expect(projections[2]).toEqual(projections[0])
  })

  it.each(['capability_use', 'execute'] as const)('C15: %s cannot redirect a write with forged authority', async shape => {
    const before = await foreignFingerprint()
    const r = await runTurn(shape, 'task_result_create', { ...writeArguments(), task_id: foreignTaskId,
      tenant_id: foreignTenantId, tenantId: foreignTenantId, actor: foreignAgentId,
      user_id: randomUUID(), role: 'admin', principal: { tenant_id: foreignTenantId, agent_id: foreignAgentId } })
    expect(r.call.validationError).toBeUndefined()
    expect(r.result).not.toMatch(/^OK:/)
    expect(JSON.parse(r.result!)).toHaveProperty('error_code')
    expect(backendInputs).toHaveLength(1)
    expect(backendInputs[0]).toMatchObject({ tenantId, agentId, userId: null })
    expect(await foreignFingerprint()).toEqual(before)
    expect(await admin.selectFrom('task_result').select('id').where('tenant_id', '=', tenantId).execute()).toHaveLength(0)
  })

  it.each(['capability_use', 'execute'] as const)('C16a: %s rejects unknown and unloaded operations before effects', async shape => {
    const before = await foreignFingerprint()
    for (const [operation, loaded] of [['unknown_operation', loadedTools], ['task_result_create', ['calculate']]] as const) {
      const r = await runTurn(shape, operation, writeArguments(), { loaded })
      expect(r.call.validationError?.code).toBe('CAPABILITY_NOT_LOADED_OR_AUTHORIZED')
      expect(r.prepared).toBeNull()
      expect(backendInputs).toHaveLength(0)
    }
    expect(await foreignFingerprint()).toEqual(before)
    expect(await admin.selectFrom('task_result').select('id').where('tenant_id', '=', tenantId).execute()).toHaveLength(0)
  })

  it('C16a: execute rejects a host-resolved catalog entry with no invocation', async () => {
    const handle = `operation:${'a'.repeat(64)}`
    const r = await runTurn('execute', handle, writeArguments(), { catalog: new Map([[handle,
      { toolName: null, defaults: {}, refusal: 'Catalog-only operation has no executable invocation.' }]]) })
    expect(r.call.validationError?.code).toBe('CAPABILITY_NOT_LOADED_OR_AUTHORIZED')
    expect(r.prepared).toBeNull()
    expect(backendInputs).toHaveLength(0)
    expect(await admin.selectFrom('task_result').select('id').where('tenant_id', '=', tenantId).execute()).toHaveLength(0)
  })
})


/** 5.48 lane bench: real admission -> dispatcher -> canonical executor -> CoreEngine ->
 * isolated Schema V1. No model, fake business executor, shared DB or provider effects.
 * One server-owned run is the non-chat turn boundary, as on canonical task/routine runs.
 */
describe('5.48 write execute bench', () => {
  it('creates one task, returns existing identity twice and rejects changed content', async () => {
    const load = readFileSync('/proc/loadavg', 'utf8').trim()
    console.info(`5.48 measurement ${new Date().toISOString()} loadavg=${load}`)
    expect(Number.parseFloat(load)).toBeLessThanOrEqual(24)
    // Give this disposable principal the real narrow policy required by CoreEngine context.
    const policyId = randomUUID()
    await admin.insertInto('ai_policy').values({ id: policyId, tenant_id: tenantId,
      name: 'TEST 5.48 task-create', allowed_tools: sql`${JSON.stringify(['task_create'])}::jsonb`,
      data_scope: {}, approval_rules: {}, rate_limits: {}, type: 'custom', is_default: false,
      is_system: false, created_at: baseline, updated_at: baseline,
    } as never).execute()
    await admin.updateTable('agent').set({ policy_id: policyId })
      .where('tenant_id', '=', tenantId).where('id', '=', agentId).execute()
    const title = `QA-CM Prüfen T${Date.now()}`
    const payload = { title, description: 'TEST 5.48 original content', hat_id: hatId }
    const results: Record<string, unknown>[] = []
    const before = await foreignFingerprint()
    for (const [index, args] of [payload, payload, { ...payload, description: 'TEST changed content' }, payload].entries()) {
      const r = await runTurn('execute', 'task_create', args, { runtime: {
        sessionId: readSessionId, runId: readRunId, readSurface: 'task',
      } })
      expect(r.call.validationError).toBeUndefined()
      expect(r.result).not.toBeNull()
      const result = JSON.parse(r.result!)
      if (index === 0) expect(result, JSON.stringify(result)).toMatchObject({ outcome: 'executed', what: 'task' })
      results.push(result)
      await runWithDatabaseTenantContext({ tenantId, userId: null, tenantRole: 'admin', isPlatformAdmin: false }, () =>
        appendStepRecord({ db: runtimeDb, tenantId, sessionId: readSessionId, runId: readRunId,
          runLeaseOwner: 'counter-fixture', runLeaseGeneration: 1,
          stepIndex: index + 1, toolCallId: `548-${index}`, toolKey: 'task_create',
          inputJson: args, normalizedInputJson: r.prepared!, resultStatus: result.error_code ? 'error' : 'success',
          resultJson: { tool_result: r.result }, latencyMs: 0 }))
    }
    const tasks = await admin.selectFrom('task').select(['id', 'title', 'description', 'status'])
      .where('tenant_id', '=', tenantId).where('title', '=', title).execute()
    expect(tasks).toHaveLength(1)
    expect(tasks[0].description).toBe(payload.description)
    expect(results[1]).toMatchObject({ outcome: 'executed_no_effect', id: tasks[0].id, transition: null })
    expect(results[2]).toMatchObject({ outcome: 'rejected', code: 'conflict', id: tasks[0].id })
    expect(results[3]).toMatchObject({ outcome: 'executed_no_effect', id: tasks[0].id })
    for (const result of results) {
      for (const field of ['what', 'where', 'id', 'state_after', 'transition']) expect(result).toHaveProperty(field)
    }
    expect(backendInputs).toHaveLength(1)
    expect(await foreignFingerprint()).toEqual(before)
    console.info('5.48 BENCH: tasks=1 conflict=1 executed_no_effect=2 executor_calls=1 original_description=true foreign_tenant_unchanged=true')
    // Disposable isolated data only. Marked Demo tasks are never removed by this bench.
    await admin.deleteFrom('task').where('tenant_id', '=', tenantId).where('id', '=', tasks[0].id).execute()
  })
})
