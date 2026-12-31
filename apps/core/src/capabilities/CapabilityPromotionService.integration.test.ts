import { createHash } from 'crypto'
import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Kysely, sql } from 'kysely'
import { z } from 'zod'
import type { Database } from '../config/database'
import { cleanupTenant, createTestDb, ensureTenant, id } from '../tests/heartbeat/test-fixtures'
import { getToolDefinition } from '../tools/catalog'
import { capabilityArtifactService } from './CapabilityArtifactService'
import {
  CHAT_PROCEDURE_SELECTION_CAPABILITY_DESCRIPTION,
  CHAT_PROCEDURE_SELECTION_CAPABILITY_NAME,
  CHAT_PROCEDURE_SELECTION_DEACTIVATION_EVIDENCE_SCHEMA,
  CHAT_PROCEDURE_SELECTION_CAPABILITY_SLUG,
  CHAT_PROCEDURE_SELECTION_ENTRYPOINT,
  CHAT_PROCEDURE_SELECTION_PROMOTION_EVIDENCE_SCHEMA,
  CHAT_PROCEDURE_SELECTION_SCHEMA,
  CapabilityPromotionService,
  ChatProcedureSelectionPromotionError,
  serializeChatProcedureSelection,
} from './CapabilityPromotionService'
import { artifactRef } from './utils'

const tenantId = id()
const capabilityId = id()
const versionId = id()

let db: Kysely<Database>
let artifactDir: string
let priorArtifactDir: string | undefined

function jsonb(value: unknown) {
  return sql`${JSON.stringify(value)}::jsonb`
}

function schemaHash(value: unknown): string {
  return createHash('sha256')
    .update(typeof value === 'string' ? value : JSON.stringify(value))
    .digest('hex')
}

async function cleanupRows() {
  await db.deleteFrom('capability_promotions').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('capability_evaluations').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('capability_tests').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('capability_artifacts').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('capability_attempts').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('capability_versions').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('capabilities').where('tenant_id', '=', tenantId).execute()
}

async function seedTsCapability(input?: {
  sideEffectLevel?: Database['capability_versions']['side_effect_level']
}) {
  const now = new Date('2026-05-11T10:00:00.000Z')
  await db
    .insertInto('capabilities')
    .values({
      id: capabilityId,
      tenant_id: tenantId,
      slug: 'ts-candidate-test',
      name: 'TS Candidate Test',
      description: 'TS candidate test capability.',
      capability_type: 'tool',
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
      side_effect_level: input?.sideEffectLevel ?? 'read_only',
      autonomy_level: input?.sideEffectLevel === 'internal_write' ? 'dry_run_only' : 'analyze_only',
      execution_policy: jsonb({ coreengine_required_for_side_effects: true }),
      sandbox_policy: jsonb({ production_execution: false }),
      evaluator_policy: jsonb({ required: ['promotion_evaluator'] }),
      promotion_policy: jsonb({ allowed_levels: ['core_tool_candidate'] }),
      score_overall: 0.82,
      score_success: 0.8,
      score_safety: 0.9,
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

  await db
    .insertInto('capability_evaluations')
    .values({
      id: id(),
      tenant_id: tenantId,
      capability_id: capabilityId,
      capability_version_id: versionId,
      attempt_id: null,
      evaluator_type: 'promotion_evaluator',
      passed: true,
      score: 0.82,
      issues: jsonb([]),
      required_changes: jsonb([]),
      risk_flags: jsonb([]),
      promotion_recommendation: 'ts_core_candidate',
      created_at: now,
    })
    .execute()

  await db
    .insertInto('capability_tests')
    .values({
      id: id(),
      tenant_id: tenantId,
      capability_id: capabilityId,
      capability_version_id: versionId,
      attempt_id: null,
      test_type: 'unit_test',
      test_input: jsonb({ input: {} }),
      expected_output: jsonb({ status: 'ok' }),
      actual_output: jsonb({ status: 'ok', data: {}, confidence: 1, warnings: [], metadata: {} }),
      passed: true,
      score: 1,
      error: null,
      logs_ref: null,
      duration_ms: 1,
      cost_estimate_microcents: 0,
      created_at: now,
    })
    .execute()
}

async function seedSideEffectEvidence() {
  const now = new Date('2026-05-11T10:05:00.000Z')
  const dryRunTestId = id()
  await db
    .insertInto('capability_tests')
    .values({
      id: dryRunTestId,
      tenant_id: tenantId,
      capability_id: capabilityId,
      capability_version_id: versionId,
      attempt_id: null,
      test_type: 'side_effect_test',
      test_input: jsonb({ intent: 'tasks.update' }),
      expected_output: jsonb({ status: 'needs_input', mutation_count: 0 }),
      actual_output: jsonb({
        action_log_id: id(),
        rollback_metadata: {},
        verification_metadata: {},
      }),
      passed: true,
      score: 1,
      error: null,
      logs_ref: null,
      duration_ms: null,
      cost_estimate_microcents: 0,
      created_at: now,
    })
    .execute()
  await db
    .insertInto('capability_evaluations')
    .values({
      id: id(),
      tenant_id: tenantId,
      capability_id: capabilityId,
      capability_version_id: versionId,
      attempt_id: null,
      evaluator_type: 'side_effect_evaluator',
      passed: true,
      score: 0.9,
      issues: jsonb([]),
      required_changes: jsonb([]),
      risk_flags: jsonb(['side_effecting_capability_requires_human_review']),
      promotion_recommendation: 'human_review_required',
      created_at: now,
    })
    .execute()
  return dryRunTestId
}

interface SeedChatProcedureSelectorOptions {
  capabilityId?: string
  versionId?: string
  artifactId?: string
  slug?: string
  version?: number
  content?: string
  contentHash?: string
  executionPolicy?: Record<string, unknown>
  skipCapabilityInsert?: boolean
}

async function seedChatProcedureSelector(options: SeedChatProcedureSelectorOptions = {}): Promise<{
  capabilityId: string
  versionId: string
  artifactId: string
  content: string
  contentRef: string
}> {
  const now = new Date('2026-09-27T08:30:00.000Z')
  const selectedCapabilityId = options.capabilityId ?? id()
  const selectedVersionId = options.versionId ?? id()
  const selectedArtifactId = options.artifactId ?? id()
  const selectedVersion = options.version ?? 1
  const content =
    options.content ??
    serializeChatProcedureSelection([
      { skill_id: '11111111-1111-4111-8111-111111111111', version: 2 },
      { skill_id: '22222222-2222-4222-8222-222222222222', version: 4 },
    ])
  const contentRef = artifactRef({
    tenantId,
    capabilityId: selectedCapabilityId,
    version: selectedVersion,
    attemptNumber: 0,
    entrypoint: CHAT_PROCEDURE_SELECTION_ENTRYPOINT,
  })
  if (!options.skipCapabilityInsert) {
    await db
      .insertInto('capabilities')
      .values({
        id: selectedCapabilityId,
        tenant_id: tenantId,
        slug: options.slug ?? CHAT_PROCEDURE_SELECTION_CAPABILITY_SLUG,
        name: CHAT_PROCEDURE_SELECTION_CAPABILITY_NAME,
        description: CHAT_PROCEDURE_SELECTION_CAPABILITY_DESCRIPTION,
        capability_type: 'workflow',
        owner_scope: 'tenant_private',
        current_version_id: null,
        status: 'draft',
        created_from_demand_id: null,
        created_from_agent_run_id: null,
        created_by_principal_type: 'human',
        created_by_principal_id: '33333333-3333-4333-8333-333333333333',
        created_at: now,
        updated_at: now,
      })
      .execute()
  }
  await db
    .insertInto('capability_versions')
    .values({
      id: selectedVersionId,
      tenant_id: tenantId,
      capability_id: selectedCapabilityId,
      version: selectedVersion,
      status: 'promotion_candidate',
      runtime_type: 'workflow',
      artifact_type: 'prompt_template',
      input_schema: jsonb({}),
      output_schema: jsonb({}),
      required_tools: [],
      required_permissions: [],
      required_data_sources: [],
      risk_level: 'low',
      side_effect_level: 'none',
      autonomy_level: 'analyze_only',
      execution_policy: jsonb(
        options.executionPolicy ?? {
          artifact_contract: CHAT_PROCEDURE_SELECTION_SCHEMA,
          data_only: true,
          surface: 'chat',
          production_mutations: false,
          provisioning_path: 'capability_engine',
          provisioned_by_principal_type: 'human',
          provisioned_by_principal_id: '33333333-3333-4333-8333-333333333333',
        }
      ),
      sandbox_policy: jsonb({}),
      evaluator_policy: jsonb({}),
      promotion_policy: jsonb({ allowed_levels: ['tenant_private'] }),
      score_overall: null,
      score_success: null,
      score_safety: null,
      score_reusability: null,
      score_cost_efficiency: null,
      score_determinism: null,
      score_maintainability: null,
      created_at: now,
      updated_at: now,
    })
    .execute()
  await db
    .insertInto('capability_artifacts')
    .values({
      id: selectedArtifactId,
      tenant_id: tenantId,
      capability_id: selectedCapabilityId,
      capability_version_id: selectedVersionId,
      attempt_id: null,
      artifact_type: 'prompt_template',
      language: 'json',
      runtime: null,
      content_ref: contentRef,
      content_hash: options.contentHash ?? schemaHash(content),
      entrypoint: CHAT_PROCEDURE_SELECTION_ENTRYPOINT,
      dependencies: jsonb([]),
      input_schema: jsonb({}),
      output_schema: jsonb({}),
      permissions_requested: [],
      static_analysis_result: jsonb({ data_only: true }),
      created_at: now,
    })
    .execute()
  return {
    capabilityId: selectedCapabilityId,
    versionId: selectedVersionId,
    artifactId: selectedArtifactId,
    content,
    contentRef,
  }
}

function selectorService(contents: ReadonlyMap<string, string>) {
  return new CapabilityPromotionService({
    db,
    readArtifactContent: async (contentRef) => contents.get(contentRef) ?? null,
  })
}

describe('CapabilityPromotionService TypeScript core tool promotion', () => {
  beforeAll(async () => {
    priorArtifactDir = process.env.CAPABILITY_ARTIFACT_DIR
    artifactDir = await mkdtemp(join(tmpdir(), 'capability-promotion-selector-'))
    process.env.CAPABILITY_ARTIFACT_DIR = artifactDir
    db = createTestDb()
    await ensureTenant(db, tenantId)
  })

  beforeEach(async () => {
    await cleanupRows()
    await seedTsCapability()
  })

  afterAll(async () => {
    await cleanupRows()
    await cleanupTenant(db, tenantId)
    await db.destroy()
    if (priorArtifactDir === undefined) delete process.env.CAPABILITY_ARTIFACT_DIR
    else process.env.CAPABILITY_ARTIFACT_DIR = priorArtifactDir
    await rm(artifactDir, { recursive: true, force: true })
  })

  it('keeps core tool candidate promotion disabled by default', async () => {
    const service = new CapabilityPromotionService({
      db,
      tsCoreToolPromotionEnabled: false,
    })

    const promotion = await service.requestPromotion({
      tenantId,
      capabilityId,
      capabilityVersionId: versionId,
      toLevel: 'core_tool_candidate',
      reason: 'Candidate review.',
    })

    expect(promotion.status).toBe('rejected')
  })

  it('records a core tool candidate without creating an active catalog tool', async () => {
    const service = new CapabilityPromotionService({
      db,
      tsCoreToolPromotionEnabled: true,
    })

    const promotion = await service.requestPromotion({
      tenantId,
      capabilityId,
      capabilityVersionId: versionId,
      toLevel: 'core_tool_candidate',
      reason: 'Candidate review.',
    })
    const version = await db
      .selectFrom('capability_versions')
      .select(['status'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', versionId)
      .executeTakeFirstOrThrow()

    expect(promotion.status).toBe('applied')
    expect(version.status).toBe('promotion_candidate')
  })

  it('requires repo-backed registered tool evidence for active promotion', async () => {
    await cleanupRows()
    await seedTsCapability({ sideEffectLevel: 'internal_write' })
    const service = new CapabilityPromotionService({
      db,
      tsCoreToolPromotionEnabled: true,
    })
    const tool = getToolDefinition('coreengine_execute_intent')
    expect(tool).toBeDefined()
    const hash = schemaHash(z.toJSONSchema(tool!.schema))

    const rejected = await service.requestPromotion({
      tenantId,
      capabilityId,
      capabilityVersionId: versionId,
      toLevel: 'core_tool_active',
      reason: 'Missing reviewed evidence.',
      evidence: {
        core_tool_key: 'coreengine_execute_intent',
        schema_hash: hash,
      },
    })
    const dryRunTestId = await seedSideEffectEvidence()
    const applied = await service.requestPromotion({
      tenantId,
      capabilityId,
      capabilityVersionId: versionId,
      toLevel: 'core_tool_active',
      reason: 'Reviewed repo-backed active tool.',
      evidence: {
        core_tool_key: 'coreengine_execute_intent',
        schema_hash: hash,
        reviewed_repo_path: 'apps/core/src/tools/catalog.ts',
        dry_run_test_id: dryRunTestId,
        rollback_metadata: { inverse_intent: 'tasks.update' },
        verification_metadata: { check: 'task.status' },
      },
    })

    expect(rejected.status).toBe('rejected')
    expect(applied.status).toBe('applied')
  })

  it('keeps financial and legal side-effect levels out of live active promotion', async () => {
    await cleanupRows()
    await seedTsCapability({ sideEffectLevel: 'financial' })
    const service = new CapabilityPromotionService({
      db,
      tsCoreToolPromotionEnabled: true,
    })
    const tool = getToolDefinition('coreengine_execute_intent')
    const dryRunTestId = await seedSideEffectEvidence()
    const hash = schemaHash(z.toJSONSchema(tool!.schema))

    const promotion = await service.requestPromotion({
      tenantId,
      capabilityId,
      capabilityVersionId: versionId,
      toLevel: 'core_tool_active',
      reason: 'Financial side effect should stay manual.',
      evidence: {
        core_tool_key: 'coreengine_execute_intent',
        schema_hash: hash,
        reviewed_repo_path: 'apps/core/src/tools/catalog.ts',
        dry_run_test_id: dryRunTestId,
        rollback_metadata: { inverse_intent: 'billing.adjustment.reverse' },
        verification_metadata: { check: 'billing.ledger' },
      },
    })

    expect(promotion.status).toBe('rejected')
  })

  it('provisions, promotes, reads, and deactivates one exact Chat procedure selection', async () => {
    await cleanupRows()
    const service = new CapabilityPromotionService({ db })
    const approverId = id()
    const skillRefs = [
      { skill_id: '11111111-1111-4111-8111-111111111111', version: 2 },
      { skill_id: '22222222-2222-4222-8222-222222222222', version: 4 },
    ]
    const selector = await service.provisionChatProcedureSelection({
      tenantId,
      skillRefs,
      createdByPrincipalType: 'human',
      createdByPrincipalId: approverId,
    })
    const retry = await service.provisionChatProcedureSelection({
      tenantId,
      skillRefs,
      createdByPrincipalType: 'human',
      createdByPrincipalId: approverId,
    })

    expect(selector).toMatchObject({
      action: 'created',
      version: 1,
      skill_refs: skillRefs,
    })
    expect(retry).toEqual({ ...selector, action: 'unchanged' })
    const newerCandidate = await service.provisionChatProcedureSelection({
      tenantId,
      skillRefs: [{ ...skillRefs[0]!, version: 9 }, skillRefs[1]!],
      createdByPrincipalType: 'human',
      createdByPrincipalId: approverId,
    })
    expect(newerCandidate).toMatchObject({ action: 'created', version: 2 })
    expect(newerCandidate.capability_id).toBe(selector.capability_id)
    const candidate = await db
      .selectFrom('capabilities as c')
      .innerJoin('capability_versions as v', 'v.capability_id', 'c.id')
      .select([
        'c.status as capability_status',
        'c.current_version_id',
        'v.status as version_status',
      ])
      .where('c.tenant_id', '=', tenantId)
      .where('c.id', '=', selector.capability_id)
      .where('v.id', '=', selector.capability_version_id)
      .executeTakeFirstOrThrow()
    expect(candidate).toEqual({
      capability_status: 'draft',
      current_version_id: null,
      version_status: 'promotion_candidate',
    })
    const promotionsBeforeApproval = await db
      .selectFrom('capability_promotions')
      .select(({ fn }) => fn.countAll<number>().as('count'))
      .where('tenant_id', '=', tenantId)
      .executeTakeFirstOrThrow()
    expect(Number(promotionsBeforeApproval.count)).toBe(0)

    const promotion = await service.requestPromotion({
      tenantId,
      capabilityId: selector.capability_id,
      capabilityVersionId: selector.capability_version_id,
      toLevel: 'tenant_private',
      reason: 'Apply the reviewed Chat procedure selection.',
      approvedByPrincipalType: 'human',
      approvedByPrincipalId: approverId,
      evidence: {
        selector_artifact_id: id(),
        selector_content_hash: '0'.repeat(64),
        skill_refs: [],
      },
    })
    const active = await service.getActiveChatProcedureSelection(tenantId)
    const capability = await db
      .selectFrom('capabilities')
      .select(['status', 'current_version_id'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', selector.capability_id)
      .executeTakeFirstOrThrow()
    const version = await db
      .selectFrom('capability_versions')
      .select('status')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', selector.capability_version_id)
      .executeTakeFirstOrThrow()

    expect(promotion).toMatchObject({
      status: 'applied',
      to_level: 'tenant_private',
      approved_by_principal_type: 'human',
      approved_by_principal_id: approverId,
    })
    expect(promotion.evidence).toEqual({
      schema: CHAT_PROCEDURE_SELECTION_PROMOTION_EVIDENCE_SCHEMA,
      selection_schema: CHAT_PROCEDURE_SELECTION_SCHEMA,
      selector_artifact_id: selector.selector_artifact_id,
      selector_content_hash: selector.selector_content_hash,
      skill_refs: skillRefs,
    })
    expect(active).toEqual({
      promotion_id: promotion.id,
      capability_id: selector.capability_id,
      capability_version_id: selector.capability_version_id,
      selector_artifact_id: selector.selector_artifact_id,
      selector_content_hash: selector.selector_content_hash,
      skill_refs: skillRefs,
    })
    expect(capability).toEqual({
      status: 'active',
      current_version_id: selector.capability_version_id,
    })
    expect(version.status).toBe('private_active')

    const deactivation = await service.deactivateActiveChatProcedureSelection({
      tenantId,
      reason: 'End-to-end selector deactivation.',
      approvedByPrincipalType: 'human',
      approvedByPrincipalId: approverId,
    })
    expect(deactivation).toMatchObject({
      status: 'applied',
      from_level: 'tenant_private',
      to_level: 'demand_only',
    })
    await expect(service.getActiveChatProcedureSelection(tenantId)).resolves.toBeNull()
  })

  it('refuses to provision over a tenant-owned reserved slug collision', async () => {
    await cleanupRows()
    const now = new Date('2026-09-27T08:45:00.000Z')
    await db
      .insertInto('capabilities')
      .values({
        id: id(),
        tenant_id: tenantId,
        slug: CHAT_PROCEDURE_SELECTION_CAPABILITY_SLUG,
        name: 'Foreign workflow capability',
        description: 'This row does not own the selector contract.',
        capability_type: 'workflow',
        owner_scope: 'tenant_private',
        current_version_id: null,
        status: 'draft',
        created_from_demand_id: null,
        created_from_agent_run_id: null,
        created_by_principal_type: 'human',
        created_by_principal_id: id(),
        created_at: now,
        updated_at: now,
      })
      .execute()

    const service = new CapabilityPromotionService({ db })
    await expect(
      service.provisionChatProcedureSelection({
        tenantId,
        skillRefs: [{ skill_id: id(), version: 1 }],
        createdByPrincipalType: 'human',
        createdByPrincipalId: id(),
      })
    ).rejects.toMatchObject({ code: 'CHAT_PROCEDURE_SELECTION_INVALID' })
  })

  it('recovers from a rolled-back published file without overwriting its immutable bytes', async () => {
    await cleanupRows()
    const approverId = id()
    const service = new CapabilityPromotionService({ db })
    const first = await service.provisionChatProcedureSelection({
      tenantId,
      skillRefs: [{ skill_id: '11111111-1111-4111-8111-111111111111', version: 1 }],
      createdByPrincipalType: 'human',
      createdByPrincipalId: approverId,
    })
    const orphanedSkillRefs = [{ skill_id: '22222222-2222-4222-8222-222222222222', version: 2 }]
    const orphanedContent = serializeChatProcedureSelection(orphanedSkillRefs)
    const failingService = new CapabilityPromotionService({
      db,
      storeImmutableArtifactContent: async (input) => {
        await capabilityArtifactService.storeImmutableArtifactContent(input)
        throw new Error('simulated_post_publish_transaction_failure')
      },
    })

    await expect(
      failingService.provisionChatProcedureSelection({
        tenantId,
        skillRefs: orphanedSkillRefs,
        createdByPrincipalType: 'human',
        createdByPrincipalId: approverId,
      })
    ).rejects.toThrow('simulated_post_publish_transaction_failure')
    const orphanedRef = artifactRef({
      tenantId,
      capabilityId: first.capability_id,
      version: 2,
      attemptNumber: 0,
      entrypoint: CHAT_PROCEDURE_SELECTION_ENTRYPOINT,
    })
    await expect(capabilityArtifactService.readArtifactContent(orphanedRef)).resolves.toBe(
      orphanedContent
    )

    const recovered = await service.provisionChatProcedureSelection({
      tenantId,
      skillRefs: [{ skill_id: '33333333-3333-4333-8333-333333333333', version: 3 }],
      createdByPrincipalType: 'human',
      createdByPrincipalId: approverId,
    })
    const versions = await db
      .selectFrom('capability_versions')
      .select('version')
      .where('tenant_id', '=', tenantId)
      .where('capability_id', '=', first.capability_id)
      .orderBy('version', 'asc')
      .execute()

    expect(recovered).toMatchObject({ action: 'created', version: 3 })
    expect(versions.map((version) => Number(version.version))).toEqual([1, 3])
    await expect(capabilityArtifactService.readArtifactContent(orphanedRef)).resolves.toBe(
      orphanedContent
    )
  })

  it('rejects a selector-shaped artifact outside the reserved capability provenance', async () => {
    await cleanupRows()
    const selector = await seedChatProcedureSelector({ slug: 'foreign-chat-selector' })
    const service = selectorService(new Map([[selector.contentRef, selector.content]]))

    const promotion = await service.requestPromotion({
      tenantId,
      capabilityId: selector.capabilityId,
      capabilityVersionId: selector.versionId,
      toLevel: 'tenant_private',
      reason: 'Selector-shaped foreign capability must fail.',
      approvedByPrincipalType: 'human',
      approvedByPrincipalId: id(),
    })

    expect(promotion.status).toBe('rejected')
    await expect(service.getActiveChatProcedureSelection(tenantId)).resolves.toBeNull()
  })

  it('rejects selector-shaped artifacts unless the complete data-only policy and human approval hold', async () => {
    await cleanupRows()
    const selector = await seedChatProcedureSelector({
      executionPolicy: {
        artifact_contract: CHAT_PROCEDURE_SELECTION_SCHEMA,
        data_only: false,
        surface: 'chat',
        production_mutations: false,
      },
    })
    const service = selectorService(new Map([[selector.contentRef, selector.content]]))

    const invalidPolicy = await service.requestPromotion({
      tenantId,
      capabilityId: selector.capabilityId,
      capabilityVersionId: selector.versionId,
      toLevel: 'tenant_private',
      reason: 'Invalid data policy.',
      approvedByPrincipalType: 'human',
      approvedByPrincipalId: id(),
    })
    await db
      .updateTable('capability_versions')
      .set({
        execution_policy: jsonb({
          artifact_contract: CHAT_PROCEDURE_SELECTION_SCHEMA,
          data_only: true,
          surface: 'chat',
          production_mutations: false,
          provisioning_path: 'capability_engine',
          provisioned_by_principal_type: 'human',
          provisioned_by_principal_id: '33333333-3333-4333-8333-333333333333',
        }),
      })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', selector.versionId)
      .execute()
    const nonHuman = await service.requestPromotion({
      tenantId,
      capabilityId: selector.capabilityId,
      capabilityVersionId: selector.versionId,
      toLevel: 'tenant_private',
      reason: 'Agent cannot activate tenant selector.',
      approvedByPrincipalType: 'agent',
      approvedByPrincipalId: id(),
    })

    expect(invalidPolicy.status).toBe('rejected')
    expect(nonHuman.status).toBe('rejected')
    await expect(service.getActiveChatProcedureSelection(tenantId)).resolves.toBeNull()
  })

  it('deactivates through an audited transition and reactivates only through full promotion checks', async () => {
    await cleanupRows()
    const selector = await seedChatProcedureSelector()
    const service = selectorService(new Map([[selector.contentRef, selector.content]]))
    const firstPromotion = await service.requestPromotion({
      tenantId,
      capabilityId: selector.capabilityId,
      capabilityVersionId: selector.versionId,
      toLevel: 'tenant_private',
      reason: 'Initial reviewed selector.',
      approvedByPrincipalType: 'human',
      approvedByPrincipalId: id(),
    })

    const deactivation = await service.deactivateActiveChatProcedureSelection({
      tenantId,
      reason: 'Disable Chat procedures for this tenant.',
      approvedByPrincipalType: 'human',
      approvedByPrincipalId: id(),
    })
    const historical = await db
      .selectFrom('capability_promotions')
      .select(['status', 'approved_at'])
      .where('id', '=', firstPromotion.id)
      .executeTakeFirstOrThrow()

    expect(historical.status).toBe('approved')
    expect(historical.approved_at).not.toBeNull()
    expect(deactivation).toMatchObject({
      status: 'applied',
      from_level: 'tenant_private',
      to_level: 'demand_only',
      evidence: {
        schema: CHAT_PROCEDURE_SELECTION_DEACTIVATION_EVIDENCE_SCHEMA,
        selection_schema: CHAT_PROCEDURE_SELECTION_SCHEMA,
        deactivated_promotion_id: firstPromotion.id,
        selector_artifact_id: selector.artifactId,
        selector_content_hash: schemaHash(selector.content),
      },
    })
    await expect(service.getActiveChatProcedureSelection(tenantId)).resolves.toBeNull()

    const reactivated = await service.requestPromotion({
      tenantId,
      capabilityId: selector.capabilityId,
      capabilityVersionId: selector.versionId,
      toLevel: 'tenant_private',
      reason: 'Reactivate the same reviewed bytes.',
      approvedByPrincipalType: 'human',
      approvedByPrincipalId: id(),
    })
    await expect(service.getActiveChatProcedureSelection(tenantId)).resolves.toMatchObject({
      promotion_id: reactivated.id,
      selector_artifact_id: selector.artifactId,
      selector_content_hash: schemaHash(selector.content),
    })
  })

  it('rejects changed bytes and duplicate skill refs without replacing an active pointer', async () => {
    await cleanupRows()
    const activeSelector = await seedChatProcedureSelector()
    const invalidContent = JSON.stringify({
      schema: CHAT_PROCEDURE_SELECTION_SCHEMA,
      skills: [
        { skill_id: '33333333-3333-4333-8333-333333333333', version: 1 },
        { skill_id: '33333333-3333-4333-8333-333333333333', version: 2 },
      ],
    })
    const duplicateSelector = await seedChatProcedureSelector({
      capabilityId: activeSelector.capabilityId,
      content: invalidContent,
      version: 2,
      skipCapabilityInsert: true,
    })
    const contents = new Map([
      [activeSelector.contentRef, activeSelector.content],
      [duplicateSelector.contentRef, duplicateSelector.content],
    ])
    const service = selectorService(contents)
    const activePromotion = await service.requestPromotion({
      tenantId,
      capabilityId: activeSelector.capabilityId,
      capabilityVersionId: activeSelector.versionId,
      toLevel: 'tenant_private',
      reason: 'Initial selector.',
      approvedByPrincipalType: 'human',
      approvedByPrincipalId: id(),
    })
    const duplicatePromotion = await service.requestPromotion({
      tenantId,
      capabilityId: duplicateSelector.capabilityId,
      capabilityVersionId: duplicateSelector.versionId,
      toLevel: 'tenant_private',
      reason: 'Duplicate refs must fail.',
      approvedByPrincipalType: 'human',
      approvedByPrincipalId: id(),
    })
    contents.set(activeSelector.contentRef, `${activeSelector.content} `)

    expect(duplicatePromotion.status).toBe('rejected')
    await expect(service.getActiveChatProcedureSelection(tenantId)).rejects.toMatchObject({
      code: 'CHAT_PROCEDURE_SELECTION_CONTENT_HASH_MISMATCH',
    })
    const storedActive = await db
      .selectFrom('capability_promotions')
      .select('status')
      .where('id', '=', activePromotion.id)
      .executeTakeFirstOrThrow()
    expect(storedActive.status).toBe('applied')
  })

  it('serializes competing selector promotions to one APPLIED tenant pointer', async () => {
    await cleanupRows()
    const first = await seedChatProcedureSelector({ version: 3 })
    const second = await seedChatProcedureSelector({
      capabilityId: first.capabilityId,
      version: 5,
      skipCapabilityInsert: true,
    })
    const service = selectorService(
      new Map([
        [first.contentRef, first.content],
        [second.contentRef, second.content],
      ])
    )

    const outcomes = await Promise.all(
      [first, second].map((selector) =>
        service.requestPromotion({
          tenantId,
          capabilityId: selector.capabilityId,
          capabilityVersionId: selector.versionId,
          toLevel: 'tenant_private',
          reason: 'Concurrent selector activation.',
          approvedByPrincipalType: 'human',
          approvedByPrincipalId: id(),
        })
      )
    )
    const stored = await db
      .selectFrom('capability_promotions')
      .select(['id', 'status'])
      .where('tenant_id', '=', tenantId)
      .where('to_level', '=', 'tenant_private')
      .execute()
    const active = await service.getActiveChatProcedureSelection(tenantId)

    expect(outcomes.map((promotion) => promotion.status)).toEqual(['applied', 'applied'])
    expect(stored.filter((promotion) => promotion.status === 'applied')).toHaveLength(1)
    expect(stored.filter((promotion) => promotion.status === 'approved')).toHaveLength(1)
    expect([first.artifactId, second.artifactId]).toContain(active?.selector_artifact_id)
  })

  it('fails closed instead of choosing latest when multiple APPLIED pointers exist', async () => {
    await cleanupRows()
    const first = await seedChatProcedureSelector({ version: 7 })
    const second = await seedChatProcedureSelector({
      capabilityId: first.capabilityId,
      version: 8,
      skipCapabilityInsert: true,
    })
    const service = selectorService(
      new Map([
        [first.contentRef, first.content],
        [second.contentRef, second.content],
      ])
    )
    for (const selector of [first, second]) {
      await service.requestPromotion({
        tenantId,
        capabilityId: selector.capabilityId,
        capabilityVersionId: selector.versionId,
        toLevel: 'tenant_private',
        reason: 'Reviewed selector.',
        approvedByPrincipalType: 'human',
        approvedByPrincipalId: id(),
      })
    }
    await db
      .updateTable('capability_promotions')
      .set({ status: 'applied' })
      .where('tenant_id', '=', tenantId)
      .where('to_level', '=', 'tenant_private')
      .execute()

    await expect(service.getActiveChatProcedureSelection(tenantId)).rejects.toEqual(
      expect.objectContaining<Partial<ChatProcedureSelectionPromotionError>>({
        code: 'CHAT_PROCEDURE_SELECTION_ACTIVE_POINTER_AMBIGUOUS',
      })
    )
  })

  it('keeps a drifted APPLIED selector visible and refuses read, replacement, and deactivation', async () => {
    await cleanupRows()
    const first = await seedChatProcedureSelector({ version: 11 })
    const replacement = await seedChatProcedureSelector({
      capabilityId: first.capabilityId,
      version: 12,
      skipCapabilityInsert: true,
    })
    const service = selectorService(
      new Map([
        [first.contentRef, first.content],
        [replacement.contentRef, replacement.content],
      ])
    )
    await service.requestPromotion({
      tenantId,
      capabilityId: first.capabilityId,
      capabilityVersionId: first.versionId,
      toLevel: 'tenant_private',
      reason: 'Initial reviewed selector.',
      approvedByPrincipalType: 'human',
      approvedByPrincipalId: id(),
    })
    await db
      .updateTable('capability_versions')
      .set({ artifact_type: 'typescript_tool' })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', first.versionId)
      .execute()

    const invalidPointer = expect.objectContaining<Partial<ChatProcedureSelectionPromotionError>>({
      code: 'CHAT_PROCEDURE_SELECTION_INVALID',
    })
    await expect(service.getActiveChatProcedureSelection(tenantId)).rejects.toEqual(invalidPointer)
    await expect(
      service.requestPromotion({
        tenantId,
        capabilityId: replacement.capabilityId,
        capabilityVersionId: replacement.versionId,
        toLevel: 'tenant_private',
        reason: 'Must not replace malformed active authority silently.',
        approvedByPrincipalType: 'human',
        approvedByPrincipalId: id(),
      })
    ).rejects.toEqual(invalidPointer)
    await expect(
      service.deactivateActiveChatProcedureSelection({
        tenantId,
        reason: 'Must not treat malformed authority as a normal selector.',
        approvedByPrincipalType: 'human',
        approvedByPrincipalId: id(),
      })
    ).rejects.toEqual(invalidPointer)
  })

  it('uses promotion provenance to keep an APPLIED selector visible after capability identity drift', async () => {
    await cleanupRows()
    const selector = await seedChatProcedureSelector({ version: 15 })
    const service = selectorService(new Map([[selector.contentRef, selector.content]]))
    await service.requestPromotion({
      tenantId,
      capabilityId: selector.capabilityId,
      capabilityVersionId: selector.versionId,
      toLevel: 'tenant_private',
      reason: 'Initial reviewed selector.',
      approvedByPrincipalType: 'human',
      approvedByPrincipalId: id(),
    })
    await db
      .updateTable('capabilities')
      .set({ slug: 'drifted-chat-procedure-selection' })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', selector.capabilityId)
      .execute()

    await expect(service.getActiveChatProcedureSelection(tenantId)).rejects.toEqual(
      expect.objectContaining<Partial<ChatProcedureSelectionPromotionError>>({
        code: 'CHAT_PROCEDURE_SELECTION_INVALID',
      })
    )
  })

  it('counts a malformed APPLIED selector when a second valid APPLIED pointer exists', async () => {
    await cleanupRows()
    const first = await seedChatProcedureSelector({ version: 13 })
    const second = await seedChatProcedureSelector({
      capabilityId: first.capabilityId,
      version: 14,
      skipCapabilityInsert: true,
    })
    const service = selectorService(
      new Map([
        [first.contentRef, first.content],
        [second.contentRef, second.content],
      ])
    )
    const promotions = []
    for (const selector of [first, second]) {
      promotions.push(
        await service.requestPromotion({
          tenantId,
          capabilityId: selector.capabilityId,
          capabilityVersionId: selector.versionId,
          toLevel: 'tenant_private',
          reason: 'Reviewed selector.',
          approvedByPrincipalType: 'human',
          approvedByPrincipalId: id(),
        })
      )
    }
    await db
      .updateTable('capability_promotions')
      .set({ status: 'applied' })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', promotions[0]!.id)
      .execute()
    await db
      .updateTable('capability_versions')
      .set({ runtime_type: 'ts_core_tool' })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', first.versionId)
      .execute()

    await expect(service.getActiveChatProcedureSelection(tenantId)).rejects.toEqual(
      expect.objectContaining<Partial<ChatProcedureSelectionPromotionError>>({
        code: 'CHAT_PROCEDURE_SELECTION_ACTIVE_POINTER_AMBIGUOUS',
      })
    )
  })
})
