import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Kysely, sql } from 'kysely'
import type { Database } from '../config/database'
import { cleanupTenant, createTestDb, ensureTenant, id } from '../tests/heartbeat/test-fixtures'
import { CapabilityBuilderSettingsService } from './CapabilityBuilderSettingsService'
import { capabilityEngineService } from './CapabilityEngineService'
import { capabilityRegistryService } from './CapabilityRegistryService'

const tenantId = id()
const userId = id()
const demandId = id()
const runId = id()
const staleRunId = id()

let db: Kysely<Database>

function jsonb(value: unknown) {
  return sql`${JSON.stringify(value)}::jsonb`
}

async function cleanupRows() {
  await db.deleteFrom('agent_steps').where('run_id', '=', runId).execute()
  await db.deleteFrom('agent_todos').where('run_id', '=', runId).execute()
  await db.deleteFrom('agent_events').where('run_id', '=', runId).execute()
  await db.deleteFrom('capability_promotions').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('capability_usages').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('capability_evaluations').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('capability_tests').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('capability_artifacts').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('capability_attempts').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('capability_versions').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('capabilities').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('capability_builder_settings').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('capability_demands').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('agent_runs').where('tenant_id', '=', tenantId).execute()
  await db
    .deleteFrom('agent')
    .where('tenant_id', '=', tenantId)
    .where('agent_key', '=', 'capability-builder')
    .execute()
}

async function seedCapabilityRun() {
  const now = new Date('2026-05-11T12:00:00.000Z')
  await db
    .insertInto('capability_demands')
    .values({
      id: demandId,
      tenant_id: tenantId,
      user_id: userId,
      source_message_id: null,
      source_agent_run_id: null,
      raw_request: 'Find contract deadlines across uploaded documents.',
      normalized_intent: 'find contract deadlines',
      detected_domain: 'documents',
      detected_objects: jsonb(['document']),
      detected_side_effects: jsonb([]),
      detected_volume: 'medium',
      requires_persistent_state: true,
      requires_new_tool: true,
      requires_verification: false,
      can_execute_with_existing_tools: false,
      missing_capabilities: jsonb(['document_deadline_scanner']),
      risk_assessment: jsonb({ side_effect_level: 'read_only', risk_level: 'low' }),
      status: 'gap_detected',
      linked_capability_id: null,
      confidence: 0.88,
      created_at: now,
      updated_at: now,
    })
    .execute()

  await db
    .insertInto('agent_runs')
    .values({
      id: runId,
      tenant_id: tenantId,
      created_by: userId,
      goal: 'Build capability for: Find contract deadlines across uploaded documents.',
      run_type: 'capability_build',
      status: 'planning',
      hat_id: null,
      acting_agent_id: null,
      current_step: 0,
      max_steps: 20,
      memory_context: jsonb({
        context_refs: [{ type: 'capability_demand', id: demandId }],
      }),
      total_cost_microcents: 0,
      budget_limit_microcents: 0,
      lease_owner: null,
      lease_expires_at: null,
      config_hash: null,
      input_hash: null,
      replay_of_run_id: null,
      inputs_snapshot: jsonb({}),
      outputs_summary: jsonb({}),
      created_at: now,
      updated_at: now,
    })
    .execute()
}

describe('CapabilityEngineService', () => {
  beforeAll(async () => {
    db = createTestDb()
    await ensureTenant(db, tenantId)
  })

  beforeEach(async () => {
    await cleanupRows()
    await seedCapabilityRun()
  })

  afterAll(async () => {
    await cleanupRows()
    await cleanupTenant(db, tenantId)
    await db.destroy()
  })

  it('builds, runs, tests, evaluates, and summarizes a capability attempt loop', async () => {
    const result = await capabilityEngineService.advanceRun({
      tenantId,
      runId,
    })

    expect(result.status).toBe('completed')
    const run = await db
      .selectFrom('agent_runs')
      .select(['status', 'outputs_summary'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', runId)
      .executeTakeFirstOrThrow()
    const summary = run.outputs_summary as Record<string, any>
    expect(run.status).toBe('completed')
    expect(summary.capability_id).toBeTruthy()
    expect(summary.attempt_loop).toMatchObject({
      status: 'passed',
      attempt_count: 1,
      max_attempts: 8,
      blocked_reason: null,
    })

    const [attempts, tests, evaluations] = await Promise.all([
      db
        .selectFrom('capability_attempts')
        .select(({ fn }) => fn.count<number>('id').as('count'))
        .where('tenant_id', '=', tenantId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('capability_tests')
        .select(({ fn }) => fn.count<number>('id').as('count'))
        .where('tenant_id', '=', tenantId)
        .where('passed', '=', true)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('capability_evaluations')
        .select(({ fn }) => fn.count<number>('id').as('count'))
        .where('tenant_id', '=', tenantId)
        .executeTakeFirstOrThrow(),
    ])

    expect(Number(attempts.count)).toBe(1)
    expect(Number(tests.count)).toBeGreaterThanOrEqual(1)
    expect(Number(evaluations.count)).toBeGreaterThanOrEqual(6)
  })

  it('records active builder settings and applies higher attempt-loop controls', async () => {
    const builderSettings = new CapabilityBuilderSettingsService(db)
    const draft = await builderSettings.createDraft({
      tenantId,
      userId,
      name: 'High Quality Builder',
      config: {
        version: '2026-05-14.v1',
        steps: [
          {
            id: 'extract-quality',
            enabled: true,
            role: 'extract',
            title: 'Extract Quality',
            objective: 'Use a higher retry cap for extractors.',
            loops: [
              {
                id: 'extract-loop',
                label: 'Extractor loop',
                max_attempts: 10,
                sleep_ms: 0,
                fields: [],
                quality_gates: ['real_data_evidence_passed'],
                required_evidence: ['capability_tests'],
                prompts: [],
              },
            ],
          },
        ],
      },
    })
    await builderSettings.activate({ tenantId, userId, settingId: draft.id })

    const result = await capabilityEngineService.advanceRun({ tenantId, runId })
    expect(result.status).toBe('completed')

    const run = await db
      .selectFrom('agent_runs')
      .select(['outputs_summary', 'memory_context'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', runId)
      .executeTakeFirstOrThrow()
    const summary = run.outputs_summary as Record<string, any>
    const memory = run.memory_context as Record<string, any>

    expect(summary.builder_setting).toMatchObject({
      setting_id: draft.id,
      name: 'High Quality Builder',
      config_hash: draft.config_hash,
    })
    expect(summary.attempt_loop).toMatchObject({
      max_attempts: 10,
      sleep_ms: 0,
    })
    expect(summary.capability_chain[0]).toMatchObject({
      builder_setting_id: draft.id,
      builder_step_id: 'extract-quality',
      builder_loop_id: 'extract-loop',
    })
    expect(memory.capability_builder_setting).toMatchObject({
      setting_id: draft.id,
      config_hash: draft.config_hash,
    })
  })

  it('does not build duplicate capabilities when a run is already claimed', async () => {
    await db
      .updateTable('agent_runs')
      .set({
        status: 'running',
        updated_at: new Date('2026-05-11T12:00:01.000Z'),
      })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', runId)
      .execute()

    const result = await capabilityEngineService.advanceRun({
      tenantId,
      runId,
    })

    expect(result).toMatchObject({
      status: 'not_ready',
      run_id: runId,
      run_status: 'running',
    })

    const created = await db
      .selectFrom('capabilities')
      .select(({ fn }) => fn.count<number>('id').as('count'))
      .where('tenant_id', '=', tenantId)
      .executeTakeFirstOrThrow()

    expect(Number(created.count)).toBe(0)
  })

  it('creates a fresh capability when a generated slug already exists and reuse is not requested', async () => {
    const demand = await db
      .selectFrom('capability_demands')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', demandId)
      .executeTakeFirstOrThrow()
    const plan = capabilityRegistryService.buildPlanFromDemand({ demand })
    const baseSlug = plan.steps[0]?.spec.slug
    expect(baseSlug).toBeTruthy()

    await db
      .insertInto('capabilities')
      .values({
        id: id(),
        tenant_id: tenantId,
        slug: baseSlug,
        name: 'Existing Contract Deadline Capability',
        description: 'Existing capability that must not be overwritten by a new build.',
        capability_type: 'extractor',
        owner_scope: 'tenant_private',
        current_version_id: null,
        status: 'draft',
        created_from_demand_id: null,
        created_from_agent_run_id: null,
        created_by_principal_type: 'human',
        created_by_principal_id: userId,
        created_at: new Date('2026-05-11T11:59:00.000Z'),
        updated_at: new Date('2026-05-11T11:59:00.000Z'),
      })
      .execute()

    const result = await capabilityEngineService.advanceRun({ tenantId, runId })
    expect(result.status).toBe('completed')

    const linkedDemand = await db
      .selectFrom('capability_demands')
      .select(['linked_capability_id'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', demandId)
      .executeTakeFirstOrThrow()
    const generatedCapability = await db
      .selectFrom('capabilities')
      .select(['slug'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', linkedDemand.linked_capability_id)
      .executeTakeFirstOrThrow()

    expect(generatedCapability.slug).not.toBe(baseSlug)
    expect(generatedCapability.slug).toContain(`${baseSlug}-`)
  })

  it('marks stale capability build runs failed and returns a visible failure summary', async () => {
    await db
      .insertInto('agent_runs')
      .values({
        id: staleRunId,
        tenant_id: tenantId,
        created_by: userId,
        goal: 'Build capability for: stale run',
        run_type: 'capability_build',
        status: 'running',
        hat_id: null,
        acting_agent_id: null,
        current_step: 2,
        max_steps: 20,
        memory_context: jsonb({
          context_refs: [{ type: 'capability_demand', id: demandId }],
        }),
        total_cost_microcents: 0,
        budget_limit_microcents: 0,
        lease_owner: null,
        lease_expires_at: null,
        config_hash: null,
        input_hash: null,
        replay_of_run_id: null,
        inputs_snapshot: jsonb({}),
        outputs_summary: jsonb({}),
        created_at: new Date('2026-05-11T10:00:00.000Z'),
        updated_at: new Date('2026-05-11T10:00:00.000Z'),
      })
      .execute()
    await db
      .insertInto('agent_todos')
      .values({
        id: id(),
        run_id: staleRunId,
        description: 'stale capability build todo',
        status: 'in_progress',
        dependency_ids: [],
        assigned_agent_id: null,
        created_at: new Date('2026-05-11T10:00:00.000Z'),
        updated_at: new Date('2026-05-11T10:00:00.000Z'),
      })
      .execute()

    const repair = await capabilityEngineService.repairStaleBuildRun({
      tenantId,
      runId: staleRunId,
      olderThanMs: 60_000,
    })
    expect(repair).toMatchObject({ repaired: true, reason: 'capability_build_interrupted' })

    const summary = await capabilityEngineService.getRunSummary({ tenantId, runId: staleRunId, userId })
    expect(summary).toMatchObject({
      run_id: staleRunId,
      run_status: 'failed',
      build_state: 'stale_failed',
      failure_code: 'capability_build_interrupted',
      promotion_status: 'failed',
      next_action: 'review_build_failure',
    })

    const todo = await db
      .selectFrom('agent_todos')
      .select(['status'])
      .where('run_id', '=', staleRunId)
      .executeTakeFirstOrThrow()
    expect(todo.status).toBe('failed')
  })
})
