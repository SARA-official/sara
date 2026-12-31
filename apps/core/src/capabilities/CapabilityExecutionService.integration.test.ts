import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { Kysely, sql } from 'kysely'
import type { Database } from '../config/database'
import { cleanupTenant, createTestDb, ensureTenant, id } from '../tests/heartbeat/test-fixtures'
import { CapabilityExecutionError, CapabilityExecutionService } from './CapabilityExecutionService'
import { CapabilityUsageService } from './CapabilityUsageService'
import type { SandboxExecutionResult, StaticAnalysisResult } from './types'
import { artifactRef, sha256 } from './utils'

const tenantId = id()
const otherTenantId = id()
const capabilityId = id()
const versionId = id()
const artifactId = id()
const attemptId = id()
const userId = id()
const SAFE_SOURCE = 'safe-python-source-without-content-ref'
// The only ref shape execution accepts: the one this seeded row's own ids produce.
const CONTENT_REF = artifactRef({
  tenantId,
  capabilityId,
  version: 1,
  attemptNumber: 1,
  entrypoint: 'main.py',
})

let db: Kysely<Database>

function jsonb(value: unknown) {
  return sql`${JSON.stringify(value)}::jsonb`
}

async function cleanupCapabilityRows(tenant: string) {
  await db.deleteFrom('capability_promotions').where('tenant_id', '=', tenant).execute()
  await db.deleteFrom('capability_usages').where('tenant_id', '=', tenant).execute()
  await db.deleteFrom('capability_evaluations').where('tenant_id', '=', tenant).execute()
  await db.deleteFrom('capability_tests').where('tenant_id', '=', tenant).execute()
  await db.deleteFrom('capability_artifacts').where('tenant_id', '=', tenant).execute()
  await db.deleteFrom('capability_attempts').where('tenant_id', '=', tenant).execute()
  await db.deleteFrom('capability_versions').where('tenant_id', '=', tenant).execute()
  await db.deleteFrom('capabilities').where('tenant_id', '=', tenant).execute()
  await db.deleteFrom('capability_demands').where('tenant_id', '=', tenant).execute()
}

async function seedExecutableCapability(input?: {
  capabilityStatus?: 'draft' | 'active' | 'blocked' | 'deprecated' | 'archived'
  versionStatus?: Database['capability_versions']['status']
  sideEffectLevel?: Database['capability_versions']['side_effect_level']
  autonomyLevel?: Database['capability_versions']['autonomy_level']
  runtimeType?: Database['capability_versions']['runtime_type']
  requiredDataSources?: string[]
  executionPolicy?: Record<string, unknown>
  contentRef?: string
}) {
  const createdAt = new Date('2026-05-10T12:00:00.000Z')
  const updatedAt = new Date('2026-05-10T12:05:00.000Z')

  await db
    .insertInto('capabilities')
    .values({
      id: capabilityId,
      tenant_id: tenantId,
      slug: 'execution-test-capability',
      name: 'Execution Test Capability',
      description: 'Execution test capability.',
      capability_type: 'extractor',
      owner_scope: 'tenant_private',
      current_version_id: null,
      status: input?.capabilityStatus ?? 'active',
      created_from_demand_id: null,
      created_from_agent_run_id: null,
      created_by_principal_type: 'human',
      created_by_principal_id: userId,
      created_at: createdAt,
      updated_at: updatedAt,
    })
    .execute()

  await db
    .insertInto('capability_versions')
    .values({
      id: versionId,
      tenant_id: tenantId,
      capability_id: capabilityId,
      version: 1,
      status: input?.versionStatus ?? 'private_active',
      runtime_type: input?.runtimeType ?? 'python_sandbox',
      artifact_type: 'python_script',
      input_schema: jsonb({ type: 'object' }),
      output_schema: jsonb({ type: 'object' }),
      required_tools: [],
      required_permissions: [],
      required_data_sources: input?.requiredDataSources ?? ['contact'],
      risk_level: 'low',
      side_effect_level: input?.sideEffectLevel ?? 'read_only',
      autonomy_level: input?.autonomyLevel ?? 'analyze_only',
      execution_policy: jsonb(input?.executionPolicy ?? { production_mutations: false }),
      sandbox_policy: jsonb({ network: false, timeout_ms: 1234, max_output_bytes: 4321 }),
      evaluator_policy: jsonb({ required: ['promotion_evaluator'] }),
      promotion_policy: jsonb({ allowed_levels: ['private_readonly'] }),
      score_overall: 0.82,
      score_success: 0.8,
      score_safety: 0.95,
      score_reusability: null,
      score_cost_efficiency: null,
      score_determinism: null,
      score_maintainability: null,
      created_at: createdAt,
      updated_at: updatedAt,
    })
    .execute()

  await db
    .updateTable('capabilities')
    .set({ current_version_id: versionId })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', capabilityId)
    .execute()

  await db
    .insertInto('capability_attempts')
    .values({
      id: attemptId,
      tenant_id: tenantId,
      capability_id: capabilityId,
      capability_version_id: versionId,
      agent_run_id: null,
      attempt_number: 1,
      objective: 'Execution test attempt.',
      hypothesis: '',
      plan_json: jsonb({}),
      generated_artifact_id: null,
      status: 'generated',
      failure_reason: null,
      evaluator_result: jsonb({}),
      score: null,
      created_at: createdAt,
    })
    .execute()

  await db
    .insertInto('capability_artifacts')
    .values({
      id: artifactId,
      tenant_id: tenantId,
      capability_id: capabilityId,
      capability_version_id: versionId,
      attempt_id: attemptId,
      artifact_type: 'python_script',
      language: 'python',
      runtime: 'python_sandbox',
      content_ref: input?.contentRef ?? CONTENT_REF,
      content_hash: `artifact-hash-${artifactId}`,
      entrypoint: 'main.py',
      dependencies: jsonb([]),
      input_schema: jsonb({ type: 'object' }),
      output_schema: jsonb({ type: 'object' }),
      permissions_requested: [],
      static_analysis_result: jsonb({ passed: true, issues: [] }),
      created_at: createdAt,
    })
    .execute()
}

function buildService(input?: {
  runResult?: SandboxExecutionResult
  staticAnalysis?: StaticAnalysisResult
  hydratedInput?: {
    inputPayload: Record<string, unknown>
    provenance: {
      source: 'tenant_email_message'
      table: 'email_message'
      source_row_count: number
      matched_row_count: number
      analyzed_row_count: number
      page_size: number
      max_rows: number
      has_more: boolean
      coverage_status: 'complete' | 'partial' | 'empty'
      retrieved_at: string
      sample_strategy: 'data_plan_predicate_scan'
      query_strategy: string
      query_hash: string
      tenant_scoped: true
      owner_user_scoped: true
      owner_user_id: string
      synthetic_fixture: false
      fields: string[]
      signal_terms: string[]
      warnings: string[]
    } | null
    hydrated: boolean
  }
}) {
  const artifactService = {
    readArtifactContent: vi.fn().mockResolvedValue(SAFE_SOURCE),
  }
  const sandboxService = {
    analyzePython: vi.fn().mockReturnValue(
      input?.staticAnalysis ?? {
        passed: true,
        issues: [],
        risk_flags: [],
        metadata: { analyzer: 'static_python_v1' },
      }
    ),
    runPython: vi.fn().mockResolvedValue(
      input?.runResult ?? {
        success: true,
        output_json: { status: 'ok', data: { count: 2 }, confidence: 0.9 },
        logs_ref: null,
        duration_ms: 17,
        error: null,
        resource_usage: { sandbox: 'fake' },
      }
    ),
  }
  const service = new CapabilityExecutionService({
    db,
    artifactService,
    sandboxService,
    usageService: new CapabilityUsageService(db),
    dataSourceService: {
      hydrateInputForVersion: vi.fn(
        async (args: { inputPayload: Record<string, unknown> }) =>
          input?.hydratedInput ?? {
            inputPayload: args.inputPayload,
            provenance: null,
            hydrated: false,
          }
      ),
    },
  })
  return { artifactService, sandboxService, service }
}

async function countUsages() {
  const row = await db
    .selectFrom('capability_usages')
    .select(({ fn }) => fn.countAll<string>().as('count'))
    .where('tenant_id', '=', tenantId)
    .executeTakeFirstOrThrow()
  return Number(row.count)
}

describe('CapabilityExecutionService', () => {
  beforeAll(async () => {
    db = createTestDb()
    await ensureTenant(db, tenantId)
    await ensureTenant(db, otherTenantId)
  })

  beforeEach(async () => {
    await cleanupCapabilityRows(tenantId)
    await cleanupCapabilityRows(otherTenantId)
  })

  afterAll(async () => {
    await cleanupCapabilityRows(tenantId)
    await cleanupCapabilityRows(otherTenantId)
    await cleanupTenant(db, tenantId)
    await cleanupTenant(db, otherTenantId)
    await db.destroy()
  })

  it('executes a promoted private read-only Python artifact and records successful usage', async () => {
    await seedExecutableCapability()
    const { artifactService, sandboxService, service } = buildService()
    const inputPayload = { raw_request: 'group recent contacts', items: [{ id: 'c1' }] }

    const execution = await service.executePrivateReadonly({
      tenantId,
      userId,
      capabilityId,
      capabilityVersionId: versionId,
      inputPayload,
    })

    expect(execution).toMatchObject({
      capability_id: capabilityId,
      capability_version_id: versionId,
      result: {
        success: true,
        output_json: { status: 'ok', data: { count: 2 }, confidence: 0.9 },
      },
      usage: {
        capability_id: capabilityId,
        capability_version_id: versionId,
        success: true,
      },
    })
    expect(artifactService.readArtifactContent).toHaveBeenCalledWith(CONTENT_REF)
    expect(sandboxService.runPython).toHaveBeenCalledWith(
      expect.objectContaining({
        content: SAFE_SOURCE,
        inputJson: inputPayload,
        timeoutMs: 1234,
        maxOutputBytes: 4321,
      })
    )

    const usages = await db
      .selectFrom('capability_usages')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('capability_id', '=', capabilityId)
      .execute()
    expect(usages).toHaveLength(1)
    expect(usages[0]).toMatchObject({
      success: true,
      error: null,
      latency_ms: 17,
    })
    expect(JSON.stringify(execution)).not.toContain('content_ref')
    expect(JSON.stringify(execution)).not.toContain(SAFE_SOURCE)
  })

  it('refuses an artifact whose stored ref is not the one its own row produces', async () => {
    const foreignRef = artifactRef({
      tenantId: otherTenantId,
      capabilityId,
      version: 1,
      attemptNumber: 1,
      entrypoint: 'main.py',
    })
    for (const contentRef of [foreignRef, CONTENT_REF.replace('/v1/', '/v01/')]) {
      await cleanupCapabilityRows(tenantId)
      await seedExecutableCapability({ contentRef })
      const { artifactService, sandboxService, service } = buildService()

      await expect(
        service.executePrivateReadonly({
          tenantId,
          userId,
          capabilityId,
          inputPayload: { raw_request: 'bound ref' },
        })
      ).rejects.toMatchObject({
        code: 'ARTIFACT_REF_MISMATCH',
        statusCode: 409,
      } satisfies Partial<CapabilityExecutionError>)
      expect(artifactService.readArtifactContent).not.toHaveBeenCalled()
      expect(sandboxService.runPython).not.toHaveBeenCalled()
      expect(await countUsages()).toBe(0)
    }
  })

  it('hydrates real email rows for promoted email-source canary execution', async () => {
    const provenance = {
      source: 'tenant_email_message' as const,
      table: 'email_message' as const,
      source_row_count: 2,
      matched_row_count: 2,
      analyzed_row_count: 2,
      page_size: 1000,
      max_rows: 10000,
      has_more: false,
      coverage_status: 'complete' as const,
      retrieved_at: '2026-05-12T12:00:00.000Z',
      sample_strategy: 'data_plan_predicate_scan' as const,
      query_strategy: 'data_plan_predicate_scan:email_message:signals',
      query_hash: 'query-hash',
      tenant_scoped: true as const,
      owner_user_scoped: true as const,
      owner_user_id: userId,
      synthetic_fixture: false as const,
      fields: ['id', 'from_email_norm'],
      signal_terms: ['newsletter'],
      warnings: [],
    }
    await seedExecutableCapability({
      requiredDataSources: ['email_message'],
      executionPolicy: {
        production_mutations: false,
        capability_template: 'email_newsletter_discovery_v1',
      },
    })
    const hydratedInput = {
      raw_request: 'Find newsletters.',
      items: [
        { id: 'email-1', from_email: 'fixture338@example.invalid' },
        { id: 'email-2', from_email: 'fixture338@example.invalid' },
      ],
      real_data_source: provenance,
    }
    const { sandboxService, service } = buildService({
      hydratedInput: {
        inputPayload: hydratedInput,
        provenance,
        hydrated: true,
      },
      runResult: {
        success: true,
        output_json: {
          status: 'ok',
          data: { candidate_count: 1 },
          confidence: 0.9,
          warnings: [],
          metadata: { runtime: 'python_sandbox' },
        },
        logs_ref: null,
        duration_ms: 20,
        error: null,
        resource_usage: {},
      },
    })

    const execution = await service.executePrivateReadonly({
      tenantId,
      userId,
      capabilityId,
      capabilityVersionId: versionId,
      inputPayload: { raw_request: 'Find newsletters.' },
    })

    expect(sandboxService.runPython).toHaveBeenCalledWith(
      expect.objectContaining({
        inputJson: hydratedInput,
      })
    )
    expect(execution.result.output_json?.metadata).toMatchObject({
      real_data_source: {
        table: 'email_message',
        source_row_count: 2,
        synthetic_fixture: false,
      },
    })
    const usage = await db
      .selectFrom('capability_usages')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('capability_id', '=', capabilityId)
      .executeTakeFirstOrThrow()
    expect(usage.input_hash).toBe(sha256(JSON.stringify(hydratedInput)))
  })

  it('records failed usage when sandbox runtime execution fails', async () => {
    await seedExecutableCapability()
    const { service } = buildService({
      runResult: {
        success: false,
        output_json: null,
        logs_ref: null,
        duration_ms: 41,
        error: 'sandbox_exit_1',
        resource_usage: { sandbox: 'fake' },
      },
    })

    const execution = await service.executePrivateReadonly({
      tenantId,
      userId,
      capabilityId,
      inputPayload: { raw_request: 'fail this run', items: [] },
    })

    expect(execution.result).toMatchObject({
      success: false,
      error: 'sandbox_exit_1',
      duration_ms: 41,
    })
    const usages = await db
      .selectFrom('capability_usages')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('capability_id', '=', capabilityId)
      .execute()
    expect(usages).toHaveLength(1)
    expect(usages[0]).toMatchObject({
      success: false,
      error: 'sandbox_exit_1',
      latency_ms: 41,
    })
  })

  it('rejects inactive, non-promoted, and non-read-only capabilities without usage rows', async () => {
    const cases = [
      { seed: { capabilityStatus: 'draft' as const }, code: 'CAPABILITY_NOT_ACTIVE' },
      {
        seed: { versionStatus: 'promotion_candidate' as const },
        code: 'VERSION_NOT_PRIVATE_ACTIVE',
      },
      { seed: { sideEffectLevel: 'draft_only' as const }, code: 'VERSION_NOT_READ_ONLY' },
    ]

    for (const item of cases) {
      await cleanupCapabilityRows(tenantId)
      await seedExecutableCapability(item.seed)
      const { service } = buildService()

      await expect(
        service.executePrivateReadonly({
          tenantId,
          userId,
          capabilityId,
          inputPayload: { raw_request: 'should reject' },
        })
      ).rejects.toMatchObject({
        code: item.code,
        statusCode: 409,
      } satisfies Partial<CapabilityExecutionError>)
      expect(await countUsages()).toBe(0)
    }
  })

  it('rejects cross-tenant execution as not found', async () => {
    await seedExecutableCapability()
    const { service } = buildService()

    await expect(
      service.executePrivateReadonly({
        tenantId: otherTenantId,
        userId,
        capabilityId,
        inputPayload: { raw_request: 'cross tenant' },
      })
    ).rejects.toMatchObject({
      code: 'CAPABILITY_NOT_FOUND',
      statusCode: 404,
    } satisfies Partial<CapabilityExecutionError>)
    expect(await countUsages()).toBe(0)
  })
})
