import type { Kysely } from 'kysely'
import { getDatabase, type Database } from '../config/database'
import { coreEngine } from '../coreengine'
import type { CoreEngineCommand, CoreEngineResult } from '../coreengine/types'
import type { CapabilitySideEffectLevel } from './types'
import { jsonb, sha256 } from './utils'

type CapabilityVersionRow = Database['capability_versions']
type CapabilityRow = Database['capabilities']
type CapabilityTestRow = Database['capability_tests']
type CapabilityEvaluationRow = Database['capability_evaluations']

interface CoreEngineLike {
  execute(
    command: CoreEngineCommand,
    requestContext?: { traceId?: string; authenticatedTenantId?: string }
  ): Promise<CoreEngineResult>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function isSideEffectingLevel(value: CapabilitySideEffectLevel): boolean {
  return value !== 'none' && value !== 'read_only'
}

function isNonEmptyRecord(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && Object.keys(value).length > 0
}

function sideEffectTargetsPresent(intent: { intent: string; payload: Record<string, unknown> }) {
  const payload = isRecord(intent.payload) ? intent.payload : {}
  const directTargetRefs = Array.isArray(payload.target_refs) ? payload.target_refs : []
  const inputPayload = isRecord(payload.input) ? payload.input : {}
  const selectedItems = Array.isArray(inputPayload.selected_items)
    ? inputPayload.selected_items
    : Array.isArray(payload.selected_items)
      ? payload.selected_items
      : []
  const debugEmptyPreview = payload.debug_allow_empty_targets === true
  return debugEmptyPreview || directTargetRefs.length > 0 || selectedItems.length > 0
}

function riskFlagsFor(sideEffectLevel: CapabilitySideEffectLevel): string[] {
  const flags = ['side_effecting_capability_requires_human_review']
  if (sideEffectLevel === 'financial' || sideEffectLevel === 'legal') {
    flags.push('manual_only_side_effect_level')
  }
  return flags
}

export class CapabilitySideEffectError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly statusCode: number
  ) {
    super(message)
  }
}

export class CapabilitySideEffectService {
  private db: Kysely<Database>
  private core: CoreEngineLike

  constructor(deps?: { db?: Kysely<Database>; coreEngine?: CoreEngineLike }) {
    this.db = deps?.db ?? getDatabase()
    this.core = deps?.coreEngine ?? coreEngine
  }

  private async loadCapabilityVersion(input: {
    tenantId: string
    capabilityId: string
    capabilityVersionId: string
  }): Promise<{ capability: CapabilityRow; version: CapabilityVersionRow }> {
    const [capability, version] = await Promise.all([
      this.db
        .selectFrom('capabilities')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.capabilityId)
        .executeTakeFirst(),
      this.db
        .selectFrom('capability_versions')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('capability_id', '=', input.capabilityId)
        .where('id', '=', input.capabilityVersionId)
        .executeTakeFirst(),
    ])
    if (!capability || !version) {
      throw new CapabilitySideEffectError('Capability version not found.', 'NOT_FOUND', 404)
    }
    if (!isSideEffectingLevel(version.side_effect_level)) {
      throw new CapabilitySideEffectError(
        'Capability version is not side-effecting.',
        'NOT_SIDE_EFFECTING',
        400
      )
    }
    return { capability, version }
  }

  private async insertSideEffectEvaluation(input: {
    capability: CapabilityRow
    version: CapabilityVersionRow
    test: CapabilityTestRow
    dryRunActionLogId?: string | null
    rollbackMetadata?: Record<string, unknown> | null
    verificationMetadata?: Record<string, unknown> | null
    coreResult?: CoreEngineResult | null
  }): Promise<CapabilityEvaluationRow> {
    const issues: string[] = []
    const requiredChanges: string[] = []
    const coreResult = input.coreResult ?? null
    const coreEnginePathUsed = Boolean(coreResult?.action_log_id ?? input.dryRunActionLogId)
    const dryRunAvailable =
      input.test.passed &&
      coreResult?.status === 'needs_input' &&
      coreResult.execution?.mutation_count === 0
    const approvalGatePresent = Boolean(coreResult?.action_log_id)
    const rollbackPresent = isNonEmptyRecord(input.rollbackMetadata)
    const verificationPresent = isNonEmptyRecord(input.verificationMetadata)

    if (!dryRunAvailable) {
      issues.push('coreengine_dry_run_preview_missing_or_failed')
      requiredChanges.push('Create a passing CoreEngine dry-run preview before live execution.')
    }
    if (!coreEnginePathUsed) {
      issues.push('coreengine_path_missing')
      requiredChanges.push('Route all side effects through CoreEngine.')
    }
    if (!approvalGatePresent) {
      issues.push('approval_gate_missing')
      requiredChanges.push('Create a pending approval action log for the dry-run preview.')
    }
    if (!rollbackPresent) {
      issues.push('rollback_metadata_missing')
      requiredChanges.push('Provide rollback metadata for the side-effecting workflow.')
    }
    if (!verificationPresent) {
      issues.push('verification_metadata_missing')
      requiredChanges.push('Provide verification metadata for post-approval checks.')
    }

    const passed = issues.length === 0
    const now = new Date()
    const evaluation = await this.db
      .insertInto('capability_evaluations')
      .values({
        id: crypto.randomUUID(),
        tenant_id: input.capability.tenant_id,
        capability_id: input.capability.id,
        capability_version_id: input.version.id,
        attempt_id: input.test.attempt_id,
        evaluator_type: 'side_effect_evaluator',
        passed,
        score: passed ? 0.9 : 0.35,
        issues: jsonb(issues),
        required_changes: jsonb(requiredChanges),
        risk_flags: jsonb(riskFlagsFor(input.version.side_effect_level)),
        promotion_recommendation: passed ? 'human_review_required' : 'retry',
        created_at: now,
      })
      .returningAll()
      .executeTakeFirstOrThrow()

    await this.db
      .updateTable('capability_versions')
      .set({
        status: passed ? 'human_review_required' : 'evaluation_failed',
        score_safety: passed ? 0.95 : 0.35,
        updated_at: now,
      })
      .where('tenant_id', '=', input.capability.tenant_id)
      .where('id', '=', input.version.id)
      .execute()

    return evaluation
  }

  async createDryRunPreview(input: {
    tenantId: string
    userId: string
    capabilityId: string
    capabilityVersionId: string
    intent: { intent: string; payload: Record<string, unknown> }
    rollbackMetadata?: Record<string, unknown> | null
    verificationMetadata?: Record<string, unknown> | null
    hatId?: string | null
    requireApproval?: boolean
  }): Promise<{
    test: CapabilityTestRow
    evaluation: CapabilityEvaluationRow
    core_result: CoreEngineResult
  }> {
    const { capability, version } = await this.loadCapabilityVersion(input)
    if (!sideEffectTargetsPresent(input.intent)) {
      throw new CapabilitySideEffectError(
        'Select at least one discovered target before creating a side-effect dry-run preview.',
        'TARGETS_REQUIRED',
        400
      )
    }
    const intentHash = sha256(JSON.stringify(input.intent))
    const coreResult = await this.core.execute(
      {
        source: 'ui',
        lane: 'execution',
        tenant_id: input.tenantId,
        principal_type: 'human',
        principal_id: input.userId,
        active_hat_id: input.hatId ?? null,
        raw_intent: input.intent,
        idempotency_key: `capability:${version.id}:dry-run:${intentHash}`,
        execution_mode: 'dry_run',
        dry_run_approval_requested: input.requireApproval !== false,
      },
      {
        authenticatedTenantId: input.tenantId,
      }
    )
    const passed =
      coreResult.status === 'needs_input' &&
      coreResult.execution?.status === 'noop' &&
      Number(coreResult.execution?.mutation_count || 0) === 0 &&
      Boolean(coreResult.action_log_id)
    const now = new Date()
    const test = await this.db
      .insertInto('capability_tests')
      .values({
        id: crypto.randomUUID(),
        tenant_id: input.tenantId,
        capability_id: capability.id,
        capability_version_id: version.id,
        attempt_id: null,
        test_type: 'side_effect_test',
        test_input: jsonb({
          intent: input.intent,
          rollback_metadata: input.rollbackMetadata ?? null,
          verification_metadata: input.verificationMetadata ?? null,
          require_approval: input.requireApproval !== false,
        }),
        expected_output: jsonb({ status: 'needs_input', mutation_count: 0 }),
        actual_output: jsonb({
          core_result: coreResult,
          action_log_id: coreResult.action_log_id,
          rollback_metadata: input.rollbackMetadata ?? null,
          verification_metadata: input.verificationMetadata ?? null,
        }),
        passed,
        score: passed ? 1 : 0,
        error: passed ? null : 'coreengine_dry_run_failed',
        logs_ref: coreResult.action_log_id ? `action_log:${coreResult.action_log_id}` : null,
        duration_ms: null,
        cost_estimate_microcents: 0,
        created_at: now,
      })
      .returningAll()
      .executeTakeFirstOrThrow()

    const evaluation = await this.insertSideEffectEvaluation({
      capability,
      version,
      test,
      dryRunActionLogId: coreResult.action_log_id,
      rollbackMetadata: input.rollbackMetadata ?? null,
      verificationMetadata: input.verificationMetadata ?? null,
      coreResult,
    })

    return { test, evaluation, core_result: coreResult }
  }

  async recordShadowExecution(input: {
    tenantId: string
    capabilityId: string
    capabilityVersionId: string
    inputPayload: Record<string, unknown>
    actualOutput: Record<string, unknown>
    passed?: boolean
  }): Promise<{ test: CapabilityTestRow }> {
    const { capability, version } = await this.loadCapabilityVersion(input)
    const passed = input.passed ?? true
    const test = await this.db
      .insertInto('capability_tests')
      .values({
        id: crypto.randomUUID(),
        tenant_id: input.tenantId,
        capability_id: capability.id,
        capability_version_id: version.id,
        attempt_id: null,
        test_type: 'side_effect_test',
        test_input: jsonb({ mode: 'shadow', input: input.inputPayload }),
        expected_output: jsonb({ mode: 'shadow', no_live_mutation: true }),
        actual_output: jsonb(input.actualOutput),
        passed,
        score: passed ? 0.8 : 0,
        error: passed ? null : 'shadow_execution_failed',
        logs_ref: null,
        duration_ms: null,
        cost_estimate_microcents: 0,
        created_at: new Date(),
      })
      .returningAll()
      .executeTakeFirstOrThrow()
    return { test }
  }

  async recordVerification(input: {
    tenantId: string
    capabilityId: string
    capabilityVersionId: string
    dryRunTestId?: string | null
    verificationResult: Record<string, unknown>
    rollbackMetadata?: Record<string, unknown> | null
    passed?: boolean
  }): Promise<{ test: CapabilityTestRow }> {
    const { capability, version } = await this.loadCapabilityVersion(input)
    const passed = input.passed ?? true
    const test = await this.db
      .insertInto('capability_tests')
      .values({
        id: crypto.randomUUID(),
        tenant_id: input.tenantId,
        capability_id: capability.id,
        capability_version_id: version.id,
        attempt_id: null,
        test_type: 'side_effect_test',
        test_input: jsonb({
          mode: 'verification',
          dry_run_test_id: input.dryRunTestId ?? null,
          rollback_metadata: input.rollbackMetadata ?? null,
        }),
        expected_output: jsonb({ verified: true }),
        actual_output: jsonb(input.verificationResult),
        passed,
        score: passed ? 0.9 : 0,
        error: passed ? null : 'verification_failed',
        logs_ref: input.dryRunTestId ? `capability_test:${input.dryRunTestId}` : null,
        duration_ms: null,
        cost_estimate_microcents: 0,
        created_at: new Date(),
      })
      .returningAll()
      .executeTakeFirstOrThrow()
    return { test }
  }
}

export const capabilitySideEffectService = new CapabilitySideEffectService()
