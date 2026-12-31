import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { Kysely, sql } from 'kysely'
import type { Database } from '../config/database'
import type { CoreEngineResult } from '../coreengine/types'
import { cleanupTenant, createTestDb, ensureTenant, id } from '../tests/heartbeat/test-fixtures'
import {
  CapabilitySideEffectError,
  CapabilitySideEffectService,
} from './CapabilitySideEffectService'

const tenantId = id()
const capabilityId = id()
const versionId = id()
let db: Kysely<Database>

function jsonb(value: unknown) {
  return sql`${JSON.stringify(value)}::jsonb`
}

function coreResult(input?: Partial<CoreEngineResult>): CoreEngineResult {
  return {
    status: 'needs_input',
    action_log_id: input?.action_log_id ?? id(),
    result_json: null,
    error_json: null,
    assistant_text: 'Dry-run preview created.',
    gate: 'confirm',
    plan: { actions: [{ type: 'tasks.update', payload: { task_id: id() } }] },
    data: [],
    anchors: {
      last_email_thread_id: null,
      last_task_id: null,
      last_run_id: null,
      last_entity_refs: [],
    },
    schema_version: 'test',
    schema_hash: 'test-hash',
    execution: {
      status: 'noop',
      mutation_count: 0,
    },
    system_actions: [],
    links: [],
    errors: [],
    trace_id: id(),
    ...input,
  }
}

async function cleanupRows() {
  await db.deleteFrom('capability_evaluations').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('capability_tests').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('capability_versions').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('capabilities').where('tenant_id', '=', tenantId).execute()
}

async function seedCapability(
  sideEffectLevel: Database['capability_versions']['side_effect_level']
) {
  const now = new Date('2026-05-11T12:00:00.000Z')
  await db
    .insertInto('capabilities')
    .values({
      id: capabilityId,
      tenant_id: tenantId,
      slug: 'side-effect-preview',
      name: 'Side Effect Preview',
      description: 'Side effect preview test capability.',
      capability_type: 'workflow',
      owner_scope: 'tenant_private',
      current_version_id: null,
      status: 'draft',
      created_from_demand_id: null,
      created_from_agent_run_id: null,
      created_by_principal_type: 'human',
      created_by_principal_id: null,
      created_at: now,
      updated_at: now,
    })
    .execute()
  await db
    .insertInto('capability_versions')
    .values({
      id: versionId,
      tenant_id: tenantId,
      capability_id: capabilityId,
      version: 1,
      status: 'promotion_candidate',
      runtime_type: 'ts_core_tool',
      artifact_type: 'typescript_tool',
      input_schema: jsonb({ type: 'object' }),
      output_schema: jsonb({ type: 'object' }),
      required_tools: ['coreengine_execute_intent'],
      required_permissions: [],
      required_data_sources: [],
      risk_level: 'medium',
      side_effect_level: sideEffectLevel,
      autonomy_level: sideEffectLevel === 'read_only' ? 'analyze_only' : 'dry_run_only',
      execution_policy: jsonb({ coreengine_required_for_side_effects: true }),
      sandbox_policy: jsonb({}),
      evaluator_policy: jsonb({ required: ['side_effect_evaluator'] }),
      promotion_policy: jsonb({ allowed_levels: ['core_tool_candidate'] }),
      score_overall: 0.82,
      score_success: 0.8,
      score_safety: 0.7,
      score_reusability: 0.8,
      score_cost_efficiency: 0.8,
      score_determinism: 0.8,
      score_maintainability: 0.8,
      created_at: now,
      updated_at: now,
    })
    .execute()
  await db
    .updateTable('capabilities')
    .set({ current_version_id: versionId })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', capabilityId)
    .execute()
}

describe('CapabilitySideEffectService', () => {
  beforeAll(async () => {
    db = createTestDb()
    await ensureTenant(db, tenantId)
  })

  beforeEach(async () => {
    await cleanupRows()
    await seedCapability('internal_write')
  })

  afterAll(async () => {
    await cleanupRows()
    await cleanupTenant(db, tenantId)
    await db.destroy()
  })

  it('stores a passed CoreEngine dry-run preview and side-effect evaluator', async () => {
    const execute = vi.fn().mockResolvedValue(coreResult())
    const service = new CapabilitySideEffectService({
      db,
      coreEngine: { execute },
    })

    const result = await service.createDryRunPreview({
      tenantId,
      userId: id(),
      capabilityId,
      capabilityVersionId: versionId,
      intent: {
        intent: 'tasks.update',
        payload: { task_id: id(), title: 'Preview', target_refs: [{ type: 'task', id: id() }] },
      },
      rollbackMetadata: { inverse_intent: 'tasks.update' },
      verificationMetadata: { check: 'task.title' },
    })

    expect(result.test.passed).toBe(true)
    expect(result.evaluation.passed).toBe(true)
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'ui',
        execution_mode: 'dry_run',
        dry_run_approval_requested: true,
      }),
      expect.objectContaining({ authenticatedTenantId: tenantId })
    )
  })

  it('fails side-effect evaluation when rollback or verification metadata is missing', async () => {
    const service = new CapabilitySideEffectService({
      db,
      coreEngine: { execute: vi.fn().mockResolvedValue(coreResult()) },
    })

    const result = await service.createDryRunPreview({
      tenantId,
      userId: id(),
      capabilityId,
      capabilityVersionId: versionId,
      intent: {
        intent: 'tasks.update',
        payload: { task_id: id(), title: 'Preview', target_refs: [{ type: 'task', id: id() }] },
      },
    })

    expect(result.test.passed).toBe(true)
    expect(result.evaluation.passed).toBe(false)
    expect(result.evaluation.issues).toEqual(
      expect.arrayContaining(['rollback_metadata_missing', 'verification_metadata_missing'])
    )
  })

  it('rejects read-only versions for side-effect preview', async () => {
    await cleanupRows()
    await seedCapability('read_only')
    const service = new CapabilitySideEffectService({
      db,
      coreEngine: { execute: vi.fn().mockResolvedValue(coreResult()) },
    })

    await expect(
      service.createDryRunPreview({
        tenantId,
        userId: id(),
        capabilityId,
        capabilityVersionId: versionId,
        intent: { intent: 'tasks.update', payload: { task_id: id() } },
      })
    ).rejects.toBeInstanceOf(CapabilitySideEffectError)
  })

  it('rejects side-effect previews without selected targets', async () => {
    const service = new CapabilitySideEffectService({
      db,
      coreEngine: { execute: vi.fn().mockResolvedValue(coreResult()) },
    })

    await expect(
      service.createDryRunPreview({
        tenantId,
        userId: id(),
        capabilityId,
        capabilityVersionId: versionId,
        intent: { intent: 'tasks.update', payload: { task_id: id(), title: 'Preview' } },
        rollbackMetadata: { inverse_intent: 'tasks.update' },
        verificationMetadata: { check: 'task.title' },
      })
    ).rejects.toMatchObject({ code: 'TARGETS_REQUIRED' })
  })
})
