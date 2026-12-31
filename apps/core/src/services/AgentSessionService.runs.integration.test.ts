import { randomUUID } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Database } from '../config/database'
import { agentSessionService } from './AgentSessionService'
import { runWithDatabaseTenantContext } from './DatabaseTenantContext'
import { createTestDb, ensureTenant, id } from '../tests/heartbeat/test-fixtures'

const tenantId = id()
const otherTenantId = id()
const usageTenantId = otherTenantId
const pageSize = 100
const runIds = Array.from({ length: 205 }, () => id())
runIds[0] = '00000000-0000-0000-0000-000000000001'
runIds[104] = 'ffffffff-ffff-0fff-0fff-ffffffffffff'
runIds[105] = '00000000-0000-0000-0000-000000000002'
const costRunIds = runIds.slice(0, 6)
const otherTenantRunId = id()
const estimatedPriceVersionId = id()
const usageRootSessionId = id()
const usageRootSourceId = id()
const usageRootRunId = id()
const usageRootStepId = id()
const usageInvalidDispatchStepId = id()
const usageChildSessionId = id()
const usageChildRunId = id()
const usageGrandchildSessionId = id()
const usageGrandchildRunId = id()
const usageGrandchildStepId = id()
const usageInvalidChildSessionId = id()
const usageInvalidChildRunId = id()
const usageDispatchId = id()
const usageGrandchildDispatchId = id()
const usageInvalidDispatchId = id()
const usageWrongToolChildSessionId = id()
const usageWrongToolRunId = id()
const usageWrongToolStepId = id()
const usageWrongToolDispatchId = id()
let taskSessionId: string
let taskSourceEntityId: string
let usageZeroAttemptId: string
let usageParentAttemptId: string
let usageChildAttemptId: string
let usageGrandchildAttemptId: string

let db: Kysely<Database>

function listRuns(input: Parameters<typeof agentSessionService.listRuns>[0]) {
  return runWithDatabaseTenantContext({ tenantId: input.tenantId, userId: null }, () =>
    agentSessionService.listRuns(input)
  )
}

function getTrace(tenantId: string, sessionId: string) {
  return runWithDatabaseTenantContext({ tenantId, userId: null }, () =>
    agentSessionService.getTrace(tenantId, sessionId)
  )
}

async function collectRuns(
  input: Omit<Parameters<typeof agentSessionService.listRuns>[0], 'cursor' | 'limit'>
) {
  const runs: Awaited<ReturnType<typeof agentSessionService.listRuns>>['runs'] = []
  let cursor: string | undefined
  do {
    const page = await listRuns({ ...input, limit: pageSize, cursor })
    runs.push(...page.runs)
    cursor = page.next_cursor ?? undefined
  } while (cursor)
  return runs
}

function providerAttemptValues(input: {
  tenantId: string
  runId: string
  model: string
  requestedModel?: string
  resolvedModel?: string
  parentAttemptId?: string | null
}) {
  const attemptId = id()
  const startedAt = new Date('2026-01-01T12:00:00.000Z')
  return {
    id: attemptId,
    idempotency_key: `runs-page:${attemptId}`,
    tenant_id: input.tenantId,
    actor_kind: 'service' as const,
    actor_user_id: null,
    service_principal: 'agent-runs-page-test',
    logical_request_id: `runs-page:${input.runId}`,
    trace_id: null,
    run_id: input.runId,
    thread_id: null,
    job_id: null,
    message_id: null,
    batch_item_id: null,
    tool_round: null,
    retry_number: 0,
    parent_attempt_id: input.parentAttemptId ?? null,
    workload: 'canonical_agent',
    runtime_key: 'canonical_agent',
    lane: 'agent_runtime_runs_page_test',
    agent_id: null,
    hat_id: null,
    profile_id: null,
    binding_id: null,
    provider: 'openai',
    resolved_provider: 'openai',
    requested_model: input.requestedModel ?? input.model,
    resolved_model: input.resolvedModel ?? input.model,
    credential_id: null,
    protocol: 'responses',
    endpoint_fingerprint: 'a'.repeat(64),
    stream_requested: false,
    request_max_output_tokens: null,
    started_at: startedAt,
    deadline_at: null,
    created_at: startedAt,
  }
}

async function insertCostEvent(input: {
  tenantId: string
  attemptId: string
  eventType: 'unknown' | 'estimated' | 'provider_reported'
  quantity?: string | null
  amountMicros: string | null
  currency: string | null
  priceVersionId?: string | null
  sku?: string
  unit?: string
}) {
  await sql`
    INSERT INTO public.ai_usage_cost_event (
      id, tenant_id, attempt_id, idempotency_key, event_type, sku, unit, quantity,
      amount_micros, currency, price_version_id, related_cost_event_id, reason_code,
      calculation_version, source_ref, occurred_at
    ) VALUES (
      ${id()}::uuid, ${input.tenantId}::uuid, ${input.attemptId}::uuid,
      ${`runs-page-cost:${randomUUID()}`}, ${input.eventType}, ${input.sku ?? 'request'}, ${input.unit ?? 'request'},
      ${input.quantity ?? null}, ${input.amountMicros}, ${input.currency},
      ${input.priceVersionId ?? null}, NULL, 'runs_page_test',
      'runs-page-test-v1', NULL, '2026-01-01T12:00:00.000000Z'::timestamptz
    )
  `.execute(db)
}

async function insertOutcome(input: {
  tenantId: string
  attemptId: string
  inputTokens: number | null
  outputTokens: number | null
  totalTokens: number | null
  usageQuality?: 'provider_reported' | 'estimated' | 'unknown'
}) {
  const now = new Date('2026-01-01T12:00:01.000Z')
  await db
    .insertInto('ai_provider_attempt_outcome')
    .values({
      attempt_id: input.attemptId,
      tenant_id: input.tenantId,
      terminal_status: 'succeeded',
      ended_at: now,
      latency_ms: 1,
      stream_completed: true,
      http_status: 200,
      provider_request_id: null,
      reported_model: null,
      input_tokens: input.inputTokens,
      cached_input_tokens: null,
      cache_write_input_tokens: null,
      output_tokens: input.outputTokens,
      reasoning_tokens: null,
      total_tokens: input.totalTokens,
      audio_input_tokens: null,
      audio_output_tokens: null,
      other_units: {},
      usage_quality: input.usageQuality ?? 'provider_reported',
      raw_provider_usage: null,
      usage_parser_version: 'runs-page-test-v1',
      provider_error_type: null,
      provider_error_code: null,
      error_class: null,
      error_code: null,
      created_at: now,
    } as any)
    .execute()
}

describe('AgentSessionService run history listing', () => {
  beforeAll(async () => {
    db = createTestDb()
    await Promise.all([ensureTenant(db, tenantId), ensureTenant(db, otherTenantId)])

    const agentIds = [id(), id()]
    for (const [index, currentTenantId] of [tenantId, otherTenantId].entries()) {
      await db
        .insertInto('agent')
        .values({
          id: agentIds[index],
          tenant_id: currentTenantId,
          name: 'Runs Page Integration Agent',
          display_name: 'Runs Page Integration Agent',
          agent_key: `runs-page-${currentTenantId.slice(0, 8)}`,
          role: 'project',
          capabilities: {},
          active_projects: [],
          status: 'active',
          created_by: 'system',
          created_at: new Date(),
          updated_at: new Date(),
        } as any)
        .execute()
    }

    const chatSessionId = id()
    taskSessionId = id()
    const otherSessionId = id()
    const chatSourceEntityId = id()
    taskSourceEntityId = id()
    await db
      .insertInto('agent_session')
      .values([
        {
          id: chatSessionId,
          tenant_id: tenantId,
          session_type: 'chat',
          source_entity_type: 'chat_thread',
          source_entity_id: chatSourceEntityId,
          agent_id: agentIds[0],
        },
        {
          id: taskSessionId,
          tenant_id: tenantId,
          session_type: 'task',
          source_entity_type: 'task',
          source_entity_id: taskSourceEntityId,
          agent_id: agentIds[0],
        },
        {
          id: usageRootSessionId,
          tenant_id: usageTenantId,
          session_type: 'task',
          source_entity_type: 'task',
          source_entity_id: usageRootSourceId,
          agent_id: agentIds[1],
        },
        {
          id: usageChildSessionId,
          tenant_id: usageTenantId,
          session_type: 'research',
          source_entity_type: 'agent_subprocess_dispatch',
          source_entity_id: usageDispatchId,
          agent_id: agentIds[1],
        },
        {
          id: usageGrandchildSessionId,
          tenant_id: usageTenantId,
          session_type: 'research',
          source_entity_type: 'agent_subprocess_dispatch',
          source_entity_id: usageGrandchildDispatchId,
          agent_id: agentIds[1],
        },
        {
          id: usageInvalidChildSessionId,
          tenant_id: usageTenantId,
          session_type: 'research',
          source_entity_type: 'agent_subprocess_dispatch',
          source_entity_id: id(),
          agent_id: agentIds[1],
        },
        {
          id: usageWrongToolChildSessionId,
          tenant_id: usageTenantId,
          session_type: 'research',
          source_entity_type: 'agent_subprocess_dispatch',
          source_entity_id: usageWrongToolDispatchId,
          agent_id: agentIds[1],
        },
        {
          id: otherSessionId,
          tenant_id: otherTenantId,
          session_type: 'chat',
          source_entity_type: 'conversation',
          source_entity_id: id(),
          agent_id: agentIds[1],
        },
      ] as any)
      .execute()

    const runValues = runIds.map((runId, index) => {
      const micros =
        index === 0 || index === 1
          ? '000001'
          : index === 104 || index === 105
            ? '000106'
            : String(index + 1).padStart(6, '0')
      const startedAt = `2026-01-01T12:00:00.${micros}Z`
      const finishedAt = index % 3 === 0 ? '2026-01-01T12:00:01.000000Z' : null
      const decisionState = index % 3 === 0 && index !== 3 ? 'done_candidate' : null
      const sessionId = index % 2 === 0 ? chatSessionId : taskSessionId
      return sql`(
        ${runId}::uuid, ${sessionId}::uuid, ${tenantId}::uuid, ${startedAt}::timestamptz,
        ${finishedAt}::timestamptz, ${`fallback-model-${index}`}, ${decisionState},
        ${index === 6 ? 'failed' : `stop-${index}`},
        ${index === 9 ? JSON.stringify({ code: 'durable_failure' }) : null}::jsonb
      )`
    })
    await sql`
      INSERT INTO public.agent_session_run (
        id, session_id, tenant_id, started_at, finished_at, model_id, decision_state_after, stop_reason, error_json
      ) VALUES ${sql.join(runValues)}
    `.execute(db)

    await sql`
      INSERT INTO public.agent_session_run (
        id, session_id, tenant_id, started_at, model_id, stop_reason
      ) VALUES (
        ${otherTenantRunId}::uuid, ${otherSessionId}::uuid, ${otherTenantId}::uuid,
        '2026-01-01T12:00:00.000999Z'::timestamptz, 'other-tenant-model', 'failed'
      )
    `.execute(db)

    await sql`
      INSERT INTO public.agent_session_run (
        id, session_id, tenant_id, started_at, model_id, stop_reason
      ) VALUES
        (${usageRootRunId}::uuid, ${usageRootSessionId}::uuid, ${usageTenantId}::uuid,
          '2026-01-01T12:01:00.000000Z'::timestamptz, 'usage-root-run-model', 'completed'),
        (${usageChildRunId}::uuid, ${usageChildSessionId}::uuid, ${usageTenantId}::uuid,
          '2026-01-01T12:01:01.000000Z'::timestamptz, 'usage-child-run-model', 'completed'),
        (${usageGrandchildRunId}::uuid, ${usageGrandchildSessionId}::uuid, ${usageTenantId}::uuid,
          '2026-01-01T12:01:01.500000Z'::timestamptz, 'usage-grandchild-run-model', 'completed'),
        (${usageWrongToolRunId}::uuid, ${usageWrongToolChildSessionId}::uuid, ${usageTenantId}::uuid,
          '2026-01-01T12:01:01.750000Z'::timestamptz, 'usage-wrong-tool-run-model', 'completed'),
        (${usageInvalidChildRunId}::uuid, ${usageInvalidChildSessionId}::uuid, ${usageTenantId}::uuid,
          '2026-01-01T12:01:02.000000Z'::timestamptz, 'usage-invalid-child-model', 'completed')
    `.execute(db)

    await sql`
      INSERT INTO public.agent_session_step (
        id, session_id, run_id, tenant_id, step_index, tool_call_id, tool_key, handler_kind,
        input_json, normalized_input_json, result_json, result_status, latency_ms,
        token_usage_input, token_usage_output, action_log_id, error_json, created_at
      ) VALUES
        (${usageRootStepId}::uuid, ${usageRootSessionId}::uuid, ${usageRootRunId}::uuid,
          ${usageTenantId}::uuid, 1, 'usage-dispatch-good', 'helper_run_start', 'native',
          '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, 'success', 1, NULL, NULL, NULL, NULL,
          '2026-01-01T12:01:00.000000Z'::timestamptz),
        (${usageInvalidDispatchStepId}::uuid, ${usageRootSessionId}::uuid, ${usageRootRunId}::uuid,
          ${usageTenantId}::uuid, 2, 'usage-dispatch-invalid', 'helper_run_start', 'native',
          '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, 'success', 1, NULL, NULL, NULL, NULL,
          '2026-01-01T12:01:00.000000Z'::timestamptz),
        (${usageGrandchildStepId}::uuid, ${usageChildSessionId}::uuid, ${usageChildRunId}::uuid,
          ${usageTenantId}::uuid, 1, 'usage-dispatch-grandchild', 'helper_run_start', 'native',
          '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, 'success', 1, NULL, NULL, NULL, NULL,
          '2026-01-01T12:01:01.000000Z'::timestamptz),
        (${usageWrongToolStepId}::uuid, ${usageRootSessionId}::uuid, ${usageRootRunId}::uuid,
          ${usageTenantId}::uuid, 3, 'usage-dispatch-wrong-tool', 'read_file', 'native',
          '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, 'success', 1, NULL, NULL, NULL, NULL,
          '2026-01-01T12:01:00.500000Z'::timestamptz)
    `.execute(db)

    await db
      .insertInto('agent_subprocess_dispatch')
      .values([
        {
          id: usageDispatchId,
          tenant_id: usageTenantId,
          owner_employee_id: agentIds[1],
          root_session_id: usageRootSessionId,
          parent_session_id: usageRootSessionId,
          parent_run_id: usageRootRunId,
          parent_step_id: usageRootStepId,
          parent_tool_call_id: 'usage-dispatch-good',
          child_session_id: usageChildSessionId,
          objective: 'must not be projected into usage data',
          expected_output_schema_json: { type: 'object' },
          context_refs_json: JSON.stringify([]),
          evidence_refs_json: JSON.stringify([]),
          allowed_tools_json: JSON.stringify(['connected_system_read']),
          denied_tools_json: JSON.stringify(['chat_message_create']),
          write_scope_json: { data_scopes: ['object:read'], write_scopes: [] },
          budget_reserved_json: {
            input_tokens: 100,
            output_tokens: 100,
            tool_calls: 2,
            cost_micros: 100,
          },
          policy_snapshot_ref: 'policy:usage-tree-test:v1',
          idempotency_key: `usage-tree:${usageDispatchId}`,
          deadline_at: new Date('2026-01-01T12:02:00.000Z'),
          created_at: new Date('2026-01-01T12:01:00.000Z'),
        },
        {
          id: usageGrandchildDispatchId,
          tenant_id: usageTenantId,
          owner_employee_id: agentIds[1],
          root_session_id: usageRootSessionId,
          parent_session_id: usageChildSessionId,
          parent_run_id: usageChildRunId,
          parent_step_id: usageGrandchildStepId,
          parent_tool_call_id: 'usage-dispatch-grandchild',
          child_session_id: usageGrandchildSessionId,
          objective: 'must not be projected into usage data',
          expected_output_schema_json: { type: 'object' },
          context_refs_json: JSON.stringify([]),
          evidence_refs_json: JSON.stringify([]),
          allowed_tools_json: JSON.stringify(['connected_system_read']),
          denied_tools_json: JSON.stringify(['chat_message_create']),
          write_scope_json: { data_scopes: ['object:read'], write_scopes: [] },
          budget_reserved_json: {
            input_tokens: 100,
            output_tokens: 100,
            tool_calls: 2,
            cost_micros: 100,
          },
          policy_snapshot_ref: 'policy:usage-tree-test:v1',
          idempotency_key: `usage-tree:${usageGrandchildDispatchId}`,
          deadline_at: new Date('2026-01-01T12:02:00.000Z'),
          created_at: new Date('2026-01-01T12:01:01.000Z'),
        },
        {
          id: usageInvalidDispatchId,
          tenant_id: usageTenantId,
          owner_employee_id: agentIds[1],
          root_session_id: usageRootSessionId,
          parent_session_id: usageRootSessionId,
          parent_run_id: usageRootRunId,
          parent_step_id: usageInvalidDispatchStepId,
          parent_tool_call_id: 'usage-dispatch-invalid',
          child_session_id: usageInvalidChildSessionId,
          objective: 'invalid lineage must not appear in usage projection',
          expected_output_schema_json: { type: 'object' },
          context_refs_json: JSON.stringify([]),
          evidence_refs_json: JSON.stringify([]),
          allowed_tools_json: JSON.stringify(['connected_system_read']),
          denied_tools_json: JSON.stringify(['chat_message_create']),
          write_scope_json: { data_scopes: ['object:read'], write_scopes: [] },
          budget_reserved_json: {
            input_tokens: 100,
            output_tokens: 100,
            tool_calls: 2,
            cost_micros: 100,
          },
          policy_snapshot_ref: 'policy:usage-tree-test:v1',
          idempotency_key: `usage-tree:${usageInvalidDispatchId}`,
          deadline_at: new Date('2026-01-01T12:02:00.000Z'),
          created_at: new Date('2026-01-01T12:01:00.000Z'),
        },
        {
          id: usageWrongToolDispatchId,
          tenant_id: usageTenantId,
          owner_employee_id: agentIds[1],
          root_session_id: usageRootSessionId,
          parent_session_id: usageRootSessionId,
          parent_run_id: usageRootRunId,
          parent_step_id: usageWrongToolStepId,
          parent_tool_call_id: 'usage-dispatch-wrong-tool',
          child_session_id: usageWrongToolChildSessionId,
          objective: 'wrong tool kind must not enter usage projection',
          expected_output_schema_json: { type: 'object' },
          context_refs_json: JSON.stringify([]),
          evidence_refs_json: JSON.stringify([]),
          allowed_tools_json: JSON.stringify(['connected_system_read']),
          denied_tools_json: JSON.stringify(['chat_message_create']),
          write_scope_json: { data_scopes: ['object:read'], write_scopes: [] },
          budget_reserved_json: {
            input_tokens: 100,
            output_tokens: 100,
            tool_calls: 2,
            cost_micros: 100,
          },
          policy_snapshot_ref: 'policy:usage-tree-test:v1',
          idempotency_key: `usage-tree:${usageWrongToolDispatchId}`,
          deadline_at: new Date('2026-01-01T12:02:00.000Z'),
          created_at: new Date('2026-01-01T12:01:00.500Z'),
        },
      ] as any)
      .execute()

    const attempts = await Promise.all(
      costRunIds.slice(1).map((runId, index) =>
        db
          .insertInto('ai_provider_attempt')
          .values(
            providerAttemptValues({
              tenantId,
              runId,
              model: `resolved-model-${index + 1}`,
            })
          )
          .returning('id')
          .executeTakeFirstOrThrow()
      )
    )
    const secondModelAttempt = await db
      .insertInto('ai_provider_attempt')
      .values(
        providerAttemptValues({
          tenantId,
          runId: costRunIds[4],
          model: 'resolved-model-4-alt',
        })
      )
      .returning('id')
      .executeTakeFirstOrThrow()

    await sql`
      INSERT INTO public.ai_pricing_version (
        id, scope, tenant_id, resolved_provider, credential_alias, exact_model, protocol,
        sku, unit, currency, rate_micros, unit_quantity, effective_from, effective_until,
        source_kind, source_revision, created_by
      ) VALUES (
        ${estimatedPriceVersionId}::uuid, 'tenant', ${tenantId}::uuid, 'openai', NULL,
        'resolved-model-5', 'responses', 'request', 'request', 'USD', 50000, 1,
        '2025-01-01T00:00:00.000000Z'::timestamptz,
        '2027-01-01T00:00:00.000000Z'::timestamptz,
        'manual', 'runs-page-test-v1', 'agent-runs-page-test'
      )
    `.execute(db)

    await insertCostEvent({
      tenantId,
      attemptId: attempts[0].id,
      eventType: 'unknown',
      amountMicros: null,
      currency: null,
    })
    await insertCostEvent({
      tenantId,
      attemptId: attempts[1].id,
      eventType: 'provider_reported',
      amountMicros: '0',
      currency: 'USD',
    })
    await insertCostEvent({
      tenantId,
      attemptId: attempts[2].id,
      eventType: 'provider_reported',
      amountMicros: '125000',
      currency: 'USD',
    })
    await insertCostEvent({
      tenantId,
      attemptId: attempts[2].id,
      eventType: 'unknown',
      amountMicros: null,
      currency: null,
    })
    await insertCostEvent({
      tenantId,
      attemptId: attempts[3].id,
      eventType: 'provider_reported',
      amountMicros: '250000',
      currency: 'USD',
    })
    await insertCostEvent({
      tenantId,
      attemptId: secondModelAttempt.id,
      eventType: 'provider_reported',
      amountMicros: '0',
      currency: 'USD',
    })
    await insertCostEvent({
      tenantId,
      attemptId: attempts[4].id,
      eventType: 'estimated',
      quantity: '1',
      amountMicros: '50000',
      currency: 'USD',
      priceVersionId: estimatedPriceVersionId,
    })

    const usageParentAttempt = await db
      .insertInto('ai_provider_attempt')
      .values(
        providerAttemptValues({
          tenantId: usageTenantId,
          runId: usageRootRunId,
          model: 'resolved-parent-model',
          requestedModel: 'requested-parent-model',
          resolvedModel: 'resolved-parent-model',
        })
      )
      .returning('id')
      .executeTakeFirstOrThrow()
    usageParentAttemptId = usageParentAttempt.id
    const usageZeroAttempt = await db
      .insertInto('ai_provider_attempt')
      .values(
        providerAttemptValues({
          tenantId: usageTenantId,
          runId: usageRootRunId,
          model: 'resolved-zero-model',
          requestedModel: 'requested-zero-model',
          resolvedModel: 'resolved-zero-model',
          parentAttemptId: usageParentAttemptId,
        })
      )
      .returning('id')
      .executeTakeFirstOrThrow()
    usageZeroAttemptId = usageZeroAttempt.id
    const usageChildAttempt = await db
      .insertInto('ai_provider_attempt')
      .values(
        providerAttemptValues({
          tenantId: usageTenantId,
          runId: usageChildRunId,
          model: 'resolved-child-model',
          requestedModel: 'requested-child-model',
          resolvedModel: 'resolved-child-model',
        })
      )
      .returning('id')
      .executeTakeFirstOrThrow()
    usageChildAttemptId = usageChildAttempt.id
    const usageGrandchildAttempt = await db
      .insertInto('ai_provider_attempt')
      .values(
        providerAttemptValues({
          tenantId: usageTenantId,
          runId: usageGrandchildRunId,
          model: 'resolved-grandchild-model',
          requestedModel: 'requested-grandchild-model',
          resolvedModel: 'resolved-grandchild-model',
        })
      )
      .returning('id')
      .executeTakeFirstOrThrow()
    usageGrandchildAttemptId = usageGrandchildAttempt.id
    const invalidChildAttempt = await db
      .insertInto('ai_provider_attempt')
      .values(
        providerAttemptValues({
          tenantId: usageTenantId,
          runId: usageInvalidChildRunId,
          model: 'must-not-appear',
        })
      )
      .returning('id')
      .executeTakeFirstOrThrow()

    await Promise.all([
      insertOutcome({
        tenantId: usageTenantId,
        attemptId: usageParentAttemptId,
        inputTokens: 20,
        outputTokens: 5,
        totalTokens: 25,
      }),
      insertOutcome({
        tenantId: usageTenantId,
        attemptId: usageZeroAttemptId,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
      }),
      insertOutcome({
        tenantId: usageTenantId,
        attemptId: usageChildAttemptId,
        inputTokens: 7,
        outputTokens: 3,
        totalTokens: 10,
      }),
      insertOutcome({
        tenantId: usageTenantId,
        attemptId: usageGrandchildAttemptId,
        inputTokens: 4,
        outputTokens: 2,
        totalTokens: 6,
      }),
      insertOutcome({
        tenantId: usageTenantId,
        attemptId: invalidChildAttempt.id,
        inputTokens: 999,
        outputTokens: 999,
        totalTokens: 1998,
      }),
    ])

    await Promise.all([
      insertCostEvent({
        tenantId: usageTenantId,
        attemptId: usageParentAttemptId,
        eventType: 'unknown',
        amountMicros: null,
        currency: null,
      }),
      insertCostEvent({
        tenantId: usageTenantId,
        attemptId: usageZeroAttemptId,
        eventType: 'provider_reported',
        amountMicros: '0',
        currency: 'USD',
      }),
      insertCostEvent({
        tenantId: usageTenantId,
        attemptId: usageChildAttemptId,
        eventType: 'provider_reported',
        amountMicros: '50000',
        currency: 'USD',
      }),
      insertCostEvent({
        tenantId: usageTenantId,
        attemptId: usageChildAttemptId,
        eventType: 'provider_reported',
        amountMicros: '20000',
        currency: 'USD',
        sku: 'input_tokens',
        unit: 'tokens',
      }),
      insertCostEvent({
        tenantId: usageTenantId,
        attemptId: usageGrandchildAttemptId,
        eventType: 'provider_reported',
        amountMicros: '11000',
        currency: 'USD',
        sku: 'request',
        unit: 'request',
      }),
      insertCostEvent({
        tenantId: usageTenantId,
        attemptId: invalidChildAttempt.id,
        eventType: 'unknown',
        amountMicros: null,
        currency: null,
      }),
    ])
  })

  afterAll(async () => {
    await db?.destroy()
  })

  it('pages through all 205 tenant-owned runs without a total cap', async () => {
    const seen: string[] = []
    let cursor: string | undefined
    let pageCount = 0

    do {
      const page = await listRuns({ tenantId, limit: pageSize, cursor })
      seen.push(...page.runs.map((run) => run.id))
      pageCount += 1
      expect(page.has_more).toBe(page.next_cursor !== null)
      cursor = page.next_cursor ?? undefined
    } while (cursor)

    expect(pageCount).toBe(3)
    expect(seen).toHaveLength(205)
    expect(new Set(seen).size).toBe(205)
    expect(seen).not.toContain(otherTenantRunId)
  })

  it('keeps exact microsecond ordering for runs that share the same millisecond', async () => {
    const first = await listRuns({ tenantId, limit: 1 })
    const second = await listRuns({
      tenantId,
      limit: 1,
      cursor: first.next_cursor ?? undefined,
    })

    expect(first.runs[0]).toMatchObject({
      id: runIds[204],
      started_at: '2026-01-01T12:00:00.000205Z',
    })
    expect(second.runs[0]).toMatchObject({
      id: runIds[203],
      started_at: '2026-01-01T12:00:00.000204Z',
    })

    const ordered: string[] = []
    let cursor = first.next_cursor ?? undefined
    while (cursor) {
      const page = await listRuns({ tenantId, limit: 100, cursor })
      ordered.push(...page.runs.map((run) => run.id))
      cursor = page.next_cursor ?? undefined
    }
    const tiedRunIds = [runIds[0], runIds[1]].sort((left, right) => right.localeCompare(left))
    expect(ordered.slice(-2)).toEqual(tiedRunIds)
    expect(ordered[ordered.length - 1]).toBe(runIds[0])
  })

  it('uses the UUID tie-break and accepts historical UUIDs without a version nibble in cursors', async () => {
    const firstPage = await listRuns({ tenantId, limit: pageSize })
    const secondPage = await listRuns({
      tenantId,
      limit: pageSize,
      cursor: firstPage.next_cursor ?? undefined,
    })

    expect(firstPage.runs.at(-1)).toMatchObject({
      id: runIds[104],
      started_at: '2026-01-01T12:00:00.000106Z',
    })
    expect(secondPage.runs[0]).toMatchObject({
      id: runIds[105],
      started_at: '2026-01-01T12:00:00.000106Z',
    })
  })

  it('applies source and status filters in the database query', async () => {
    const chatRuns = await collectRuns({ tenantId, source: 'chat' })
    const runningRuns = await collectRuns({ tenantId, status: 'running' })
    const endedRuns = await collectRuns({ tenantId, status: 'ended' })
    const failedRuns = await collectRuns({ tenantId, status: 'failed' })
    const taskFailedRuns = await collectRuns({ tenantId, source: 'task', status: 'failed' })

    expect(chatRuns).toHaveLength(103)
    expect(chatRuns.every((run) => run.source === 'chat')).toBe(true)
    expect(chatRuns[0]).toMatchObject({
      source_entity_type: expect.any(String),
      source_entity_id: expect.any(String),
      source_href: expect.any(String),
    })
    expect(runningRuns).toHaveLength(136)
    expect(runningRuns.every((run) => run.status === 'running')).toBe(true)
    expect(endedRuns).toHaveLength(67)
    expect(endedRuns.every((run) => run.status === 'ended')).toBe(true)
    expect(endedRuns.find((run) => run.id === runIds[3])?.decision_state_after).toBeNull()
    expect(failedRuns).toHaveLength(2)
    expect(failedRuns.map((run) => run.id).sort()).toEqual([runIds[6], runIds[9]].sort())
    expect(failedRuns.map((run) => run.id)).not.toContain(otherTenantRunId)
    expect(taskFailedRuns.map((run) => run.id)).toEqual([runIds[9]])
    expect(taskFailedRuns.map((run) => run.id)).not.toContain(otherTenantRunId)
  })

  it('distinguishes missing, unknown, zero, known, and incomplete run costs', async () => {
    const byId = new Map<
      string,
      Awaited<ReturnType<typeof agentSessionService.listRuns>>['runs'][number]
    >()
    let cursor: string | undefined
    do {
      const page = await listRuns({ tenantId, limit: pageSize, cursor })
      for (const run of page.runs) byId.set(run.id, run)
      cursor = page.next_cursor ?? undefined
    } while (cursor)

    expect(byId.get(costRunIds[0])).toMatchObject({
      models: ['fallback-model-0'],
      model_source: 'run',
      cost: { status: 'known', amounts: [], attempt_count: 0 },
    })
    expect(byId.get(costRunIds[1])).toMatchObject({
      models: ['resolved-model-1'],
      model_source: 'provider_attempt',
      cost: { status: 'unknown', amounts: [], attempt_count: 1 },
    })
    expect(byId.get(costRunIds[2])).toMatchObject({
      models: ['resolved-model-2'],
      cost: {
        status: 'known',
        amounts: [{ currency: 'USD', amount_micros: '0', quality: 'provider_reported' }],
      },
    })
    expect(byId.get(costRunIds[3])).toMatchObject({
      models: ['resolved-model-3'],
      cost: {
        status: 'incomplete',
        amounts: [{ currency: 'USD', amount_micros: '125000', quality: 'provider_reported' }],
        unknown_event_count: '1',
      },
    })
    expect(byId.get(costRunIds[4])).toMatchObject({
      models: ['resolved-model-4', 'resolved-model-4-alt'],
      cost: {
        status: 'known',
        amounts: [{ currency: 'USD', amount_micros: '250000', quality: 'provider_reported' }],
      },
    })
    expect(byId.get(costRunIds[5])).toMatchObject({
      models: ['resolved-model-5'],
      cost: {
        status: 'known',
        amounts: [{ currency: 'USD', amount_micros: '50000', quality: 'estimated' }],
      },
    })
  })

  it('projects the complete same-tenant subprocess usage tree without leaking invalid lineage', async () => {
    const trace = await getTrace(usageTenantId, usageRootSessionId)
    const tree = trace?.usage_tree
    expect(tree).toMatchObject({
      schema: 'agent_runtime_usage_tree.v1',
      accounting_scope: 'provider_attempts_linked_to_session_runs',
      topology_status: 'incomplete',
      context_token_attribution: {
        status: 'unavailable',
        reason_code: 'provider_input_usage_not_split_by_persisted_context',
      },
      root: {
        session_id: usageRootSessionId,
        own_run_usage: {
          status: 'known',
          attempt_count: 2,
          input_tokens: { status: 'known', value: '20', known_attempt_count: 2, attempt_count: 2 },
          output_tokens: { status: 'known', value: '5', known_attempt_count: 2, attempt_count: 2 },
          total_tokens: { status: 'known', value: '25', known_attempt_count: 2, attempt_count: 2 },
        },
      },
      subtree_usage: {
        status: 'known',
        attempt_count: 4,
        input_tokens: { value: '31', attempt_count: 4 },
        output_tokens: { value: '10', attempt_count: 4 },
        total_tokens: { value: '41', attempt_count: 4 },
      },
      subtree_cost: {
        status: 'incomplete',
        attempt_count: 4,
        projected_attempt_count: 4,
        unknown_event_count: '1',
        amounts: [{ currency: 'USD', amount_micros: '81000', quality: 'provider_reported' }],
      },
    })

    const root = tree!.root
    expect(root.runs).toHaveLength(1)
    const rootRun = root.runs[0]
    expect(rootRun.attempts).toHaveLength(2)
    expect(rootRun.attempts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: usageParentAttemptId,
          parent_attempt_id: null,
          requested_model: 'requested-parent-model',
          resolved_model: 'resolved-parent-model',
          cost: {
            status: 'unknown',
            attempt_count: 1,
            projected_attempt_count: 1,
            unknown_event_count: '1',
            amounts: [],
          },
        }),
        expect.objectContaining({
          id: usageZeroAttemptId,
          parent_attempt_id: usageParentAttemptId,
          requested_model: 'requested-zero-model',
          resolved_model: 'resolved-zero-model',
          cost: {
            status: 'known',
            attempt_count: 1,
            projected_attempt_count: 1,
            unknown_event_count: '0',
            amounts: [{ currency: 'USD', amount_micros: '0', quality: 'provider_reported' }],
          },
        }),
      ])
    )
    expect(root.own_run_cost).toMatchObject({ status: 'incomplete', attempt_count: 2 })
    expect(root.children).toHaveLength(1)
    expect(root.children[0]).toMatchObject({
      session_id: usageChildSessionId,
      parent_session_id: usageRootSessionId,
      dispatch_id: usageDispatchId,
      own_run_usage: {
        status: 'known',
        attempt_count: 1,
        input_tokens: { value: '7' },
        output_tokens: { value: '3' },
        total_tokens: { value: '10' },
      },
      own_run_cost: {
        status: 'known',
        attempt_count: 1,
        projected_attempt_count: 1,
        amounts: [{ currency: 'USD', amount_micros: '70000', quality: 'provider_reported' }],
      },
    })
    expect(root.children[0].runs[0].attempts[0]).toMatchObject({
      id: usageChildAttemptId,
      requested_model: 'requested-child-model',
      resolved_model: 'resolved-child-model',
    })
    expect(root.children[0].children).toMatchObject([
      {
        session_id: usageGrandchildSessionId,
        parent_session_id: usageChildSessionId,
        dispatch_id: usageGrandchildDispatchId,
        runs: [
          {
            run_id: usageGrandchildRunId,
            attempts: [
              {
                id: usageGrandchildAttemptId,
                requested_model: 'requested-grandchild-model',
                resolved_model: 'resolved-grandchild-model',
              },
            ],
          },
        ],
      },
    ])
    const serializedTree = JSON.stringify(tree)
    expect(serializedTree).not.toContain('must-not-appear')
    expect(serializedTree).not.toContain('invalid lineage must not appear')
    expect(serializedTree).not.toContain('must not be projected into usage data')
    expect(serializedTree).not.toContain(usageWrongToolChildSessionId)
  })

  it('returns a selected child usage subtree without ancestors or sibling incompleteness', async () => {
    const trace = await getTrace(usageTenantId, usageChildSessionId)
    const tree = trace?.usage_tree

    expect(tree).toMatchObject({
      topology_status: 'complete',
      root: {
        session_id: usageChildSessionId,
        parent_session_id: null,
        runs: [
          {
            run_id: usageChildRunId,
            attempts: [
              {
                id: usageChildAttemptId,
                requested_model: 'requested-child-model',
                resolved_model: 'resolved-child-model',
              },
            ],
          },
        ],
        children: [
          {
            session_id: usageGrandchildSessionId,
            parent_session_id: usageChildSessionId,
            dispatch_id: usageGrandchildDispatchId,
            runs: [
              {
                run_id: usageGrandchildRunId,
                attempts: [
                  {
                    id: usageGrandchildAttemptId,
                    requested_model: 'requested-grandchild-model',
                    resolved_model: 'resolved-grandchild-model',
                  },
                ],
              },
            ],
          },
        ],
      },
      subtree_usage: {
        status: 'known',
        attempt_count: 2,
        input_tokens: { value: '11', attempt_count: 2 },
        output_tokens: { value: '5', attempt_count: 2 },
        total_tokens: { value: '16', attempt_count: 2 },
      },
      subtree_cost: {
        status: 'known',
        attempt_count: 2,
        projected_attempt_count: 2,
        amounts: [{ currency: 'USD', amount_micros: '81000', quality: 'provider_reported' }],
      },
    })
    expect(JSON.stringify(tree)).not.toContain(usageRootSessionId)
    expect(JSON.stringify(tree)).not.toContain(usageInvalidChildSessionId)
  })

  it('marks a selected subprocess session with a missing origin binding incomplete', async () => {
    const trace = await getTrace(usageTenantId, usageInvalidChildSessionId)

    expect(trace?.usage_tree).toMatchObject({
      topology_status: 'incomplete',
      root: {
        session_id: usageInvalidChildSessionId,
        children: [],
      },
    })
  })

  it('rejects an otherwise matching selected dispatch whose parent step is not subprocess spawn', async () => {
    const trace = await getTrace(usageTenantId, usageWrongToolChildSessionId)

    expect(trace?.usage_tree).toMatchObject({
      topology_status: 'incomplete',
      root: {
        session_id: usageWrongToolChildSessionId,
        children: [],
      },
    })
  })

  it('discovers all provider usage runs independently of the trace history caps', async () => {
    const trace = await getTrace(tenantId, taskSessionId)

    expect(trace?.runs).toHaveLength(102)
    expect(trace?.usage_tree.root.runs).toHaveLength(102)
    expect(trace?.usage_tree.root.runs.map((run: { run_id: string }) => run.run_id)).toEqual(
      expect.arrayContaining(runIds.filter((_, index) => index % 2 === 1))
    )
  })

  it('returns every scoped context block and reports the stored total', async () => {
    await db
      .updateTable('agent_session')
      .set({ compaction_generation: 2 })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', taskSessionId)
      .execute()

    const historicalSummary = {
      id: id(),
      session_id: taskSessionId,
      tenant_id: tenantId,
      block_type: 'transcript_summary',
      generation: 1,
      content: 'AU5 summary from an earlier generation',
      metadata: {},
      created_at: new Date('2026-01-01T12:00:00.000Z'),
    }
    const laterBlocks = Array.from({ length: 30 }, (_, index) => ({
      id: id(),
      session_id: taskSessionId,
      tenant_id: tenantId,
      block_type: 'context',
      generation: 2,
      content: `later context block ${index + 1}`,
      metadata: {},
      created_at: new Date(Date.UTC(2026, 0, 1, 12, 1 + index)),
    }))
    await db
      .insertInto('agent_session_context_block')
      .values([historicalSummary, ...laterBlocks])
      .execute()

    const trace = await getTrace(tenantId, taskSessionId)

    expect(trace?.context_blocks).toHaveLength(31)
    expect(trace?.context_blocks_total).toBe(31)
    expect(trace?.context_blocks[trace.context_blocks.length - 1]).toMatchObject({
      id: historicalSummary.id,
      block_type: 'transcript_summary',
      generation: 1,
      content: 'AU5 summary from an earlier generation',
    })
  })

  it('does not expose a usage tree when the requesting tenant cannot read the session', async () => {
    await expect(getTrace(tenantId, usageRootSessionId)).resolves.toBeNull()
  })

  it('does not let an authenticated tenant context read another tenant through the service', async () => {
    const otherTenantPage = await runWithDatabaseTenantContext({ tenantId, userId: null }, () =>
      agentSessionService.listRuns({ tenantId: otherTenantId, limit: 10 })
    )

    expect(otherTenantPage.runs).toEqual([])
    expect(otherTenantPage.has_more).toBe(false)
  })

  it('projects a safe session hold reason only inside its authenticated tenant', async () => {
    await db
      .updateTable('agent_session')
      .set({ last_forced_yield_reason: 'principal_mail_output_blocked' })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', taskSessionId)
      .execute()

    const ownerPreview = await runWithDatabaseTenantContext({ tenantId, userId: null }, () =>
      agentSessionService.getSessionPreview({ tenantId, sourceEntityId: taskSourceEntityId })
    )
    expect(ownerPreview.sessions).toHaveLength(1)
    expect(ownerPreview.sessions[0]).toMatchObject({
      id: taskSessionId,
      last_forced_yield_reason: 'principal_mail_output_blocked',
    })

    const otherTenantPreview = await runWithDatabaseTenantContext(
      { tenantId: otherTenantId, userId: null },
      () =>
        agentSessionService.getSessionPreview({
          tenantId: otherTenantId,
          sourceEntityId: taskSourceEntityId,
        })
    )
    expect(otherTenantPreview.sessions).toEqual([])
  })
})
