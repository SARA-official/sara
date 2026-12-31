import { getDatabase, type Database } from '../config/database'
import {
  capabilityAttemptLoopService,
  maxCapabilityAttemptsForSideEffectLevel,
  type CapabilityAttemptLoopResult,
  type CapabilityBuildAttemptResult,
} from './CapabilityAttemptLoopService'
import { capabilityBuilderSettingsService } from './CapabilityBuilderSettingsService'
import { CapabilityDataSourceError } from './CapabilityDataSourceService'
import { capabilityDemandService } from './CapabilityDemandService'
import { capabilityGapEvaluator } from './CapabilityGapEvaluator'
import { capabilityProcedureSkillService } from './CapabilityProcedureSkillService'
import { capabilityRegistryService } from './CapabilityRegistryService'
import type {
  CapabilityBuildContext,
  CapabilityBuildPlan,
  CapabilityDataPlan,
  CapabilityGapEvaluatorInput,
  CapabilityRetrievalEvidence,
  CapabilityRunSummary,
} from './types'
import { jsonb } from './utils'
import { tenantAccessService } from '../services/TenantAccessService'

/**
 * Typed refusal for a build whose mailbox owner cannot be established: no recorded starter, or a
 * starter who is neither the demand's owner nor a Labs holder in the run's tenant.
 */
export class CapabilityBuildOwnerError extends Error {
  constructor(
    public readonly code: 'CAPABILITY_BUILD_STARTER_REQUIRED' | 'CAPABILITY_BUILD_OWNER_MISMATCH',
    message: string
  ) {
    super(message)
    this.name = 'CapabilityBuildOwnerError'
  }
}

type LabsAccessCheck = (input: { tenantId: string; userId: string }) => Promise<boolean>

/** The same rule as the workspace Labs gate (`workspaceCapabilityGranted`), for a stored user. */
async function starterHasLabsAccess(input: { tenantId: string; userId: string }) {
  const context = await tenantAccessService.resolveTenantContext({
    userId: input.userId,
    requestedTenantId: input.tenantId,
  })
  return context.isPlatformAdmin || context.tenantRole === 'admin'
}

function ensureObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? { ...(value as Record<string, unknown>) }
    : {}
}

function contextRefDemandId(memory: Record<string, unknown>): string | null {
  if (typeof memory.capability_demand_id === 'string') return memory.capability_demand_id
  const refs = Array.isArray(memory.context_refs) ? memory.context_refs : []
  for (const ref of refs) {
    if (!ref || typeof ref !== 'object') continue
    const item = ref as Record<string, unknown>
    if (item.type === 'capability_demand' && typeof item.id === 'string') return item.id
  }
  return null
}

function contextRefHasType(memory: Record<string, unknown>, type: string): boolean {
  const refs = Array.isArray(memory.context_refs) ? memory.context_refs : []
  return refs.some((ref) => {
    if (!ref || typeof ref !== 'object') return false
    return (ref as Record<string, unknown>).type === type
  })
}

function summarizeAttemptLoop(
  loop: CapabilityAttemptLoopResult
): NonNullable<CapabilityRunSummary['attempt_loop']> {
  return {
    status: loop.status,
    attempt_count: loop.attempts.length,
    max_attempts: loop.max_attempts,
    sleep_ms: loop.sleep_ms,
    blocked_reason: loop.blocked_reason,
    attempts: loop.attempts.map((attempt) => {
      const failedEvaluations = attempt.evaluation.evaluations.filter((item) => !item.passed)
      return {
        attempt_id: attempt.context.attempt.id,
        attempt_number: attempt.context.attempt.attempt_number,
        status: attempt.evaluation.version_status,
        test_id: attempt.sandboxTest.id,
        test_passed: attempt.sandboxTest.passed && (attempt.realDataTest?.passed ?? true),
        evaluator_score: attempt.evaluation.score_overall,
        issues: Array.from(
          new Set([
            ...failedEvaluations.flatMap((item) => item.issues),
            ...attempt.taskEvidence.issues,
            ...attempt.staticAnalysis.issues,
            ...(attempt.sandbox.error ? [attempt.sandbox.error] : []),
          ])
        ),
        required_changes: Array.from(
          new Set([
            ...failedEvaluations.flatMap((item) => item.required_changes),
            ...attempt.taskEvidence.requiredChanges,
          ])
        ),
      }
    }),
  }
}

function dataPlanFromAttempt(result: CapabilityBuildAttemptResult): CapabilityDataPlan | null {
  const plan = ensureObject(result.context.attempt.plan_json)
  const dataPlan = ensureObject(plan.data_plan)
  return dataPlan.version === '2026-05-13.v1' ? (dataPlan as unknown as CapabilityDataPlan) : null
}

function retrievalEvidenceFromTest(
  test: Database['capability_tests'] | null
): CapabilityRetrievalEvidence | null {
  if (!test?.actual_output) return null
  const output = ensureObject(test.actual_output)
  const metadata = ensureObject(output.metadata)
  const source = ensureObject(metadata.real_data_source)
  if (source.sample_strategy !== 'data_plan_predicate_scan') return null
  return source as unknown as CapabilityRetrievalEvidence
}

function capabilityRoleFromContext(context: CapabilityBuildContext): string {
  const policy = ensureObject(context.spec.execution_policy)
  if (typeof policy.capability_role === 'string' && policy.capability_role.trim()) {
    return policy.capability_role
  }
  if (typeof policy.lifecycle_role === 'string' && policy.lifecycle_role.trim()) {
    return policy.lifecycle_role
  }
  return 'extract'
}

function outputBuildState(value: unknown): CapabilityRunSummary['build_state'] | null {
  return ['pending', 'running', 'completed', 'failed', 'stale_failed', 'missing_summary'].includes(
    String(value)
  )
    ? (String(value) as CapabilityRunSummary['build_state'])
    : null
}

export class CapabilityEngineService {
  private db = getDatabase()
  private labsAccess: LabsAccessCheck

  constructor(deps?: { labsAccess?: LabsAccessCheck }) {
    this.labsAccess = deps?.labsAccess ?? starterHasLabsAccess
  }

  /**
   * The mailbox a build's real-data tests may read is always the run starter's own, persisted on
   * the run as `created_by`, so every pass (route, forced process, worker requeue) resolves the
   * same owner. A starter other than the demand's owner must hold Labs access in the run's tenant,
   * and still reads only their own mailbox; anything else is refused.
   */
  private async resolveBuildMailboxOwner(input: {
    tenantId: string
    starterUserId: string | null | undefined
    demandUserId: string | null
  }): Promise<{ ownerUserId: string; demandUserId: string | null }> {
    const starter = input.starterUserId
    if (!starter) {
      throw new CapabilityBuildOwnerError(
        'CAPABILITY_BUILD_STARTER_REQUIRED',
        'Capability build run has no recorded starter'
      )
    }
    if (starter !== input.demandUserId) {
      let granted = false
      try {
        granted = await this.labsAccess({ tenantId: input.tenantId, userId: starter })
      } catch {
        granted = false
      }
      if (!granted) {
        throw new CapabilityBuildOwnerError(
          'CAPABILITY_BUILD_OWNER_MISMATCH',
          "Capability build run was started by someone who is neither the demand's owner nor a Labs holder"
        )
      }
    }
    return { ownerUserId: starter, demandUserId: input.demandUserId }
  }

  /** Versioned procedural skills: exact-version load, profile validation, pins and replay. */
  readonly procedureSkills = capabilityProcedureSkillService

  assessDemand(input: CapabilityGapEvaluatorInput) {
    return capabilityGapEvaluator.evaluate(input)
  }

  async createDemand(input: Parameters<typeof capabilityDemandService.createDemand>[0]) {
    return capabilityDemandService.createDemand(input)
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error || 'capability_build_failed')
  }

  private async failCapabilityRun(input: {
    tenantId: string
    runId: string
    demandId?: string | null
    code: string
    error: unknown
  }) {
    const message = this.errorMessage(input.error)
    const failedAt = new Date()
    await Promise.all([
      this.db
        .updateTable('agent_todos')
        .set({ status: 'failed', updated_at: failedAt })
        .where('run_id', '=', input.runId)
        .where('status', 'in', ['pending', 'in_progress'])
        .execute(),
      this.db
        .updateTable('agent_runs')
        .set({
          status: 'failed',
          outputs_summary: jsonb({
            status: 'failed',
            build_state: 'failed',
            failure_code: input.code,
            failure_message: message,
            demand_id: input.demandId ?? null,
          }),
          updated_at: failedAt,
        })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.runId)
        .execute(),
    ])
    return {
      status: 'failed' as const,
      run_id: input.runId,
      error: input.code,
      message,
    }
  }

  private async selectBuilderAgentId(tenantId: string): Promise<string> {
    const builderAgent = await this.db
      .selectFrom('agent')
      .select(['id'])
      .where('tenant_id', '=', tenantId)
      .where('agent_key', '=', 'capability-builder')
      .where('status', '=', 'active')
      .executeTakeFirst()
    if (builderAgent?.id) return builderAgent.id

    const agent = await this.db
      .selectFrom('agent')
      .select(['id'])
      .where('tenant_id', '=', tenantId)
      .where('status', '=', 'active')
      .orderBy('created_at', 'asc')
      .executeTakeFirst()
    if (agent?.id) return agent.id

    const now = new Date()
    const created = await this.db
      .insertInto('agent')
      .values({
        id: crypto.randomUUID(),
        tenant_id: tenantId,
        agent_key: 'capability-builder',
        name: 'Capability Builder',
        display_name: 'Capability Builder',
        role: 'planner',
        capabilities: jsonb({ capability_engine: true }),
        active_projects: jsonb([]),
        status: 'active',
        default_role_id: null,
        policy_id: null,
        personality_profile_id: null,
        llm_profile_id: null,
        created_by: 'system',
        hat_id: null,
        avatar_url: null,
        prompt_fragment: null,
        department: 'System',
        role_name: 'Capability Builder',
        reports_to_role_name: null,
        presence: null,
        created_at: now,
        updated_at: now,
      })
      .onConflict((oc) =>
        oc.columns(['tenant_id', 'agent_key']).doUpdateSet({
          status: 'active',
          updated_at: now,
        })
      )
      .returning(['id'])
      .executeTakeFirstOrThrow()
    return created.id
  }

  private async writeStep(input: {
    runId: string
    stepNumber: number
    phase: 'observe' | 'plan' | 'act' | 'reflect'
    agentId: string
    hatId?: string | null
    reasoning: string
    intentKey: string
    intentPayload?: unknown
    intentResult?: unknown
  }) {
    await this.db
      .insertInto('agent_steps')
      .values({
        id: crypto.randomUUID(),
        run_id: input.runId,
        step_number: input.stepNumber,
        phase: input.phase,
        agent_id: input.agentId,
        hat_id: input.hatId ?? null,
        reasoning_summary: input.reasoning,
        intent_key: input.intentKey,
        intent_payload: input.intentPayload ?? null,
        intent_result: input.intentResult ?? null,
        action_log_id: null,
        token_usage_input: 0,
        token_usage_output: 0,
        model_used: 'capability-engine-v1',
        cost_estimate_microcents: 0,
        injection_hash: null,
        hat_injection_hash: null,
        created_at: new Date(),
      })
      .onConflict((oc) => oc.columns(['run_id', 'step_number']).doNothing())
      .execute()

    await this.db
      .updateTable('agent_runs')
      .set({
        current_step: input.stepNumber,
        updated_at: new Date(),
      })
      .where('id', '=', input.runId)
      .where('current_step', '<', input.stepNumber)
      .execute()
  }

  async advanceRun(input: { tenantId: string; runId: string }) {
    const run = await this.db
      .selectFrom('agent_runs')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.runId)
      .executeTakeFirst()
    if (!run) return { status: 'not_found' as const, run_id: input.runId }
    if (run.run_type !== 'capability_build') {
      return { status: 'not_capability_run' as const, run_id: run.id, run_type: run.run_type }
    }
    if (run.status === 'completed' || run.status === 'failed') {
      return { status: 'terminal' as const, run_id: run.id, run_status: run.status }
    }

    const memory = ensureObject(run.memory_context)
    if (ensureObject(memory.capability_summary).status === 'completed') {
      await this.db
        .updateTable('agent_runs')
        .set({ status: 'completed', updated_at: new Date() })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', run.id)
        .execute()
      return { status: 'completed' as const, run_id: run.id }
    }

    const demandId = contextRefDemandId(memory)
    if (!demandId) {
      await this.db
        .updateTable('agent_runs')
        .set({
          status: 'failed',
          outputs_summary: jsonb({
            error: 'capability_demand_id_missing',
          }),
          updated_at: new Date(),
        })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', run.id)
        .execute()
      return { status: 'failed' as const, run_id: run.id, error: 'capability_demand_id_missing' }
    }

    const demand = await capabilityDemandService.getDemand(input.tenantId, demandId)
    if (!demand) {
      await this.db
        .updateTable('agent_runs')
        .set({
          status: 'failed',
          outputs_summary: jsonb({ error: 'capability_demand_not_found', demand_id: demandId }),
          updated_at: new Date(),
        })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', run.id)
        .execute()
      return { status: 'failed' as const, run_id: run.id, error: 'capability_demand_not_found' }
    }

    let mailbox: { ownerUserId: string; demandUserId: string | null }
    try {
      mailbox = await this.resolveBuildMailboxOwner({
        tenantId: input.tenantId,
        starterUserId: run.created_by,
        demandUserId: demand.user_id,
      })
    } catch (error) {
      if (!(error instanceof CapabilityBuildOwnerError)) throw error
      return this.failCapabilityRun({
        tenantId: input.tenantId,
        runId: run.id,
        demandId: demand.id,
        code: error.code,
        error,
      })
    }

    const agentId = await this.selectBuilderAgentId(input.tenantId)
    const activeBuilderSetting = await capabilityBuilderSettingsService.getActiveSetting(
      input.tenantId
    )
    const builderSettingAudit = capabilityBuilderSettingsService.auditSummary(activeBuilderSetting)
    const reuseExistingCapability = contextRefHasType(memory, 'capability_rebuild')
    const observeStep = run.current_step + 1
    const planStep = observeStep + 1
    const actStep = planStep + 1
    const reflectStep = actStep + 1

    if (run.status !== 'planning') {
      return {
        status: 'not_ready' as const,
        run_id: run.id,
        run_status: run.status,
      }
    }

    const claimed = await this.db
      .updateTable('agent_runs')
      .set({
        status: 'running',
        acting_agent_id: agentId,
        memory_context: {
          ...memory,
          mode: 'capability_build',
          capability_demand_id: demandId,
          capability_builder_setting: builderSettingAudit,
        },
        updated_at: new Date(),
      })
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', run.id)
      .where('status', '=', 'planning')
      .returning(['id'])
      .executeTakeFirst()

    if (!claimed) {
      const current = await this.db
        .selectFrom('agent_runs')
        .select(['status'])
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', run.id)
        .executeTakeFirst()
      return {
        status: 'claim_not_acquired' as const,
        run_id: run.id,
        run_status: current?.status ?? run.status,
      }
    }

    try {
      await this.writeStep({
        runId: run.id,
        stepNumber: observeStep,
        phase: 'observe',
        agentId,
        hatId: run.hat_id,
        reasoning: `Loaded capability demand ${demand.id} and classified it for safe build.`,
        intentKey: 'capability.observe_demand',
        intentPayload: {
          demand_id: demand.id,
          raw_request: demand.raw_request,
          missing_capabilities: demand.missing_capabilities,
        },
      })

      const buildPlan: CapabilityBuildPlan = capabilityRegistryService.buildPlanFromDemand({
        demand,
      })
      const buildEntries: Array<{
        step: CapabilityBuildPlan['steps'][number]
        context: CapabilityBuildContext
      }> = []
      for (const [index, step] of buildPlan.steps.entries()) {
        const context = await capabilityRegistryService.createBuildContext({
          tenantId: input.tenantId,
          demandId: demand.id,
          runId: run.id,
          createdByPrincipalType: 'human',
          createdByPrincipalId: run.created_by,
          spec: step.spec,
          linkAsPrimary: index === 0,
          reuseExistingCapability,
        })
        buildEntries.push({ step, context })
      }
      const buildContexts = buildEntries.map((entry) => entry.context)
      for (const entry of buildEntries) {
        const dependency = entry.step.depends_on
          .map((stepId) => buildEntries.find((candidate) => candidate.step.id === stepId))
          .find(Boolean)
        if (!dependency) continue
        const promotionPolicy = ensureObject(entry.context.version.promotion_policy)
        const executionPolicy = ensureObject(entry.context.version.execution_policy)
        const updatedPromotionPolicy = {
          ...promotionPolicy,
          requires_capability_id: dependency.context.capability.id,
          requires_capability_version_id: dependency.context.version.id,
          requires_lifecycle_role:
            promotionPolicy.requires_lifecycle_role ??
            dependency.context.spec.execution_policy.lifecycle_role,
        }
        const updatedExecutionPolicy = {
          ...executionPolicy,
          depends_on_capability_id: dependency.context.capability.id,
          depends_on_capability_version_id: dependency.context.version.id,
        }
        await this.db
          .updateTable('capability_versions')
          .set({
            execution_policy: jsonb(updatedExecutionPolicy),
            promotion_policy: jsonb(updatedPromotionPolicy),
            updated_at: new Date(),
          })
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', entry.context.version.id)
          .execute()
        entry.context.version.execution_policy = updatedExecutionPolicy
        entry.context.version.promotion_policy = updatedPromotionPolicy
      }

      await capabilityDemandService.markRunCreated({
        tenantId: input.tenantId,
        demandId: demand.id,
        sourceAgentRunId: run.id,
      })

      await this.writeStep({
        runId: run.id,
        stepNumber: planStep,
        phase: 'plan',
        agentId,
        hatId: run.hat_id,
        reasoning: `Generated capability build plan ${buildPlan.workflow_id} with ${buildContexts.length} capability step(s).`,
        intentKey: 'capability.generate_build_plan',
        intentPayload: buildPlan,
        intentResult: {
          workflow_id: buildPlan.workflow_id,
          strategy: buildPlan.strategy,
          builder_setting: builderSettingAudit,
          capabilities: buildContexts.map((context) => ({
            capability_id: context.capability.id,
            capability_version_id: context.version.id,
            attempt_id: context.attempt.id,
            slug: context.capability.slug,
            role: context.spec.execution_policy.capability_role ?? null,
          })),
        },
      })

      const buildResults: Array<
        CapabilityBuildAttemptResult & {
          attemptLoop: CapabilityAttemptLoopResult
          builderControls: ReturnType<typeof capabilityBuilderSettingsService.controlsFor>
          builderRole: string
        }
      > = []
      for (const context of buildContexts) {
        const builderRole = capabilityRoleFromContext(context)
        const baselineMaxAttempts = maxCapabilityAttemptsForSideEffectLevel(
          context.version.side_effect_level
        )
        const builderControls = capabilityBuilderSettingsService.controlsFor({
          setting: activeBuilderSetting,
          role: builderRole,
          sideEffectLevel: context.version.side_effect_level,
          baselineMaxAttempts,
        })
        const attemptLoop = await capabilityAttemptLoopService.runAttemptLoop({
          context,
          rawRequest: demand.raw_request,
          ownerUserId: mailbox.ownerUserId,
          demandUserId: mailbox.demandUserId,
          maxAttempts: builderControls.maxAttempts,
          sleepMs: builderControls.sleepMs,
        })
        buildResults.push({
          ...attemptLoop.final_attempt,
          attemptLoop,
          builderControls,
          builderRole,
        })
      }

      await this.writeStep({
        runId: run.id,
        stepNumber: actStep,
        phase: 'act',
        agentId,
        hatId: run.hat_id,
        reasoning: `Generated, analyzed, and sandbox-tested ${buildResults.length} planned capability artifact(s).`,
        intentKey: 'capability.test_build_plan',
        intentPayload: {
          workflow_id: buildPlan.workflow_id,
          capability_count: buildResults.length,
        },
        intentResult: {
          results: buildResults.map((result) => ({
            capability_id: result.context.capability.id,
            capability_version_id: result.context.version.id,
            artifact_id: result.artifact.id,
            sandbox_test_id: result.sandboxTest.id,
            real_data_test_id: result.realDataTest?.id ?? null,
            data_plan: dataPlanFromAttempt(result),
            retrieval_evidence: retrievalEvidenceFromTest(result.realDataTest),
            static_analysis: result.staticAnalysis,
            sandbox: result.sandbox,
            task_evidence: result.taskEvidence,
            test_passed: result.sandboxTest.passed && (result.realDataTest?.passed ?? true),
            real_data_test_passed: result.realDataTest?.passed ?? null,
            attempt_loop: summarizeAttemptLoop(result.attemptLoop),
            builder_controls: result.builderControls,
            builder_role: result.builderRole,
          })),
        },
      })

      const primaryResult =
        buildResults.find((result) => result.context.version.side_effect_level === 'read_only') ??
        buildResults[0]
      if (!primaryResult) {
        await this.db
          .updateTable('agent_runs')
          .set({
            status: 'failed',
            outputs_summary: jsonb({ error: 'capability_build_plan_empty', demand_id: demand.id }),
            updated_at: new Date(),
          })
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', run.id)
          .execute()
        return { status: 'failed' as const, run_id: run.id, error: 'capability_build_plan_empty' }
      }

      const passedTests = primaryResult.attemptLoop.attempts.reduce(
        (count, attempt) =>
          count + (attempt.sandboxTest.passed ? 1 : 0) + (attempt.realDataTest?.passed ? 1 : 0),
        0
      )
      const failedTests = primaryResult.attemptLoop.attempts.reduce(
        (count, attempt) =>
          count +
          (attempt.sandboxTest.passed ? 0 : 1) +
          (attempt.realDataTest ? (attempt.realDataTest.passed ? 0 : 1) : 0),
        0
      )
      const nextActionFor = (result: (typeof buildResults)[number]) =>
        result.evaluation.canPromoteReadonly
          ? 'approve_private_readonly_promotion'
          : result.evaluation.canPromoteTsCandidate
            ? 'approve_core_tool_candidate_promotion'
            : result.context.version.side_effect_level === 'read_only'
              ? 'review_failed_evaluators'
              : 'create_visible_dry_run_and_record_user_decision'
      const nextAction = nextActionFor(primaryResult)
      const capabilityChain = buildResults.map((result) => ({
        capability_id: result.context.capability.id,
        capability_version_id: result.context.version.id,
        attempt_id: result.context.attempt.id,
        attempt_count: result.attemptLoop.attempts.length,
        max_attempts: result.attemptLoop.max_attempts,
        capability_name: result.context.capability.name,
        capability_slug: result.context.capability.slug,
        role: result.builderRole,
        side_effect_level: result.context.version.side_effect_level,
        status: result.evaluation.version_status,
        next_action: nextActionFor(result),
        builder_setting_id: builderSettingAudit?.setting_id ?? null,
        builder_config_hash: builderSettingAudit?.config_hash ?? null,
        builder_step_id: result.builderControls.matched_step_id ?? null,
        builder_loop_id: result.builderControls.matched_loop_id ?? null,
      }))
      const summary: CapabilityRunSummary & { status: 'completed' } = {
        status: 'completed',
        capability_id: primaryResult.context.capability.id,
        capability_version_id: primaryResult.context.version.id,
        attempt_id: primaryResult.context.attempt.id,
        capability_name: primaryResult.context.capability.name,
        capability_slug: primaryResult.context.capability.slug,
        runtime_type: primaryResult.context.version.runtime_type,
        risk_level: primaryResult.context.version.risk_level,
        side_effect_level: primaryResult.context.version.side_effect_level,
        autonomy_level: primaryResult.context.version.autonomy_level,
        tests_passed: passedTests,
        tests_failed: failedTests,
        evaluator_score: primaryResult.evaluation.score_overall,
        promotion_status:
          primaryResult.evaluation.canPromoteReadonly ||
          primaryResult.evaluation.canPromoteTsCandidate
            ? 'candidate'
            : 'not_ready',
        last_failure_reason: buildResults.every((result) => result.evaluation.passed)
          ? null
          : 'one_or_more_evaluators_failed',
        next_action: nextAction,
        data_plan: dataPlanFromAttempt(primaryResult),
        retrieval_evidence: retrievalEvidenceFromTest(primaryResult.realDataTest),
        capability_build_plan: buildPlan,
        builder_setting: builderSettingAudit,
        attempt_loop: summarizeAttemptLoop(primaryResult.attemptLoop),
        capability_chain: capabilityChain,
      }

      await this.writeStep({
        runId: run.id,
        stepNumber: reflectStep,
        phase: 'reflect',
        agentId,
        hatId: run.hat_id,
        reasoning: `Evaluation finished for ${buildResults.length} planned capability step(s). Primary score ${primaryResult.evaluation.score_overall.toFixed(2)}.`,
        intentKey: 'capability.evaluate_attempt',
        intentPayload: {
          workflow_id: buildPlan.workflow_id,
          capability_chain: capabilityChain,
        },
        intentResult: summary,
      })

      await this.db
        .updateTable('agent_todos')
        .set({
          status: 'done',
          updated_at: new Date(),
        })
        .where('run_id', '=', run.id)
        .where('status', '!=', 'done')
        .execute()

      await this.db
        .updateTable('agent_runs')
        .set({
          status: 'completed',
          acting_agent_id: agentId,
          current_step: reflectStep,
          memory_context: jsonb({
            ...memory,
            mode: 'capability_build',
            capability_demand_id: demand.id,
            capability_id: primaryResult.context.capability.id,
            capability_version_id: primaryResult.context.version.id,
            capability_attempt_id: primaryResult.context.attempt.id,
            capability_build_plan: buildPlan,
            capability_builder_setting: builderSettingAudit,
            capability_chain: capabilityChain,
            capability_summary: summary,
          }),
          outputs_summary: jsonb(summary),
          updated_at: new Date(),
        })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', run.id)
        .execute()

      return {
        status: 'completed' as const,
        run_id: run.id,
        capability_id: primaryResult.context.capability.id,
        capability_version_id: primaryResult.context.version.id,
        attempt_id: primaryResult.context.attempt.id,
        promotion_status: summary.promotion_status,
      }
    } catch (error) {
      return this.failCapabilityRun({
        tenantId: input.tenantId,
        runId: run.id,
        demandId: demand.id,
        code: error instanceof CapabilityDataSourceError ? error.code : 'capability_build_failed',
        error,
      })
    }
  }

  /** State, result and error text of a run are for the member who created it, as its detail is. */
  async getRunSummary(input: {
    tenantId: string
    runId: string
    userId: string
  }): Promise<CapabilityRunSummary | null> {
    const run = await this.db
      .selectFrom('agent_runs')
      .select([
        'id',
        'run_type',
        'status',
        'current_step',
        'max_steps',
        'memory_context',
        'outputs_summary',
        'updated_at',
      ])
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.runId)
      .where('created_by', '=', input.userId)
      .executeTakeFirst()
    if (!run) return null

    const memory = ensureObject(run.memory_context)
    const demandId = contextRefDemandId(memory)
    const summary = ensureObject(memory.capability_summary)
    const outputsSummary = ensureObject(run.outputs_summary)
    const recordedBuildState = outputBuildState(outputsSummary.build_state)
    if (summary.capability_id) {
      return {
        ...(summary as unknown as CapabilityRunSummary),
        run_id: run.id,
        run_status: run.status,
        demand_id: demandId,
        build_state: recordedBuildState ?? (run.status === 'completed' ? 'completed' : 'running'),
      }
    }

    if (outputsSummary.capability_id) {
      return {
        ...(outputsSummary as unknown as CapabilityRunSummary),
        run_id: run.id,
        run_status: run.status,
        demand_id: demandId,
        build_state: recordedBuildState ?? (run.status === 'completed' ? 'completed' : 'running'),
      }
    }

    const capabilityVersionId =
      typeof memory.capability_version_id === 'string' ? memory.capability_version_id : null
    const failureCode =
      typeof outputsSummary.failure_code === 'string'
        ? outputsSummary.failure_code
        : typeof outputsSummary.error === 'string'
          ? outputsSummary.error
          : null
    const failureMessage =
      typeof outputsSummary.failure_message === 'string'
        ? outputsSummary.failure_message
        : failureCode
    if (!capabilityVersionId) {
      return {
        run_id: run.id,
        run_status: run.status,
        demand_id: demandId,
        build_state:
          recordedBuildState ??
          (run.status === 'failed'
            ? 'failed'
            : run.status === 'completed'
              ? 'missing_summary'
              : 'running'),
        failure_code: failureCode,
        failure_message: failureMessage,
        capability_id: null,
        capability_version_id: null,
        attempt_id:
          typeof memory.capability_attempt_id === 'string' ? memory.capability_attempt_id : null,
        capability_name: null,
        capability_slug: null,
        runtime_type: null,
        risk_level: null,
        side_effect_level: null,
        autonomy_level: null,
        tests_passed: 0,
        tests_failed: 0,
        evaluator_score: null,
        promotion_status: run.status === 'failed' ? 'failed' : 'pending',
        last_failure_reason: failureMessage,
        next_action: run.status === 'failed' ? 'review_build_failure' : 'wait_for_build_completion',
      }
    }

    const version = await this.db
      .selectFrom('capability_versions')
      .innerJoin('capabilities', 'capabilities.id', 'capability_versions.capability_id')
      .select([
        'capabilities.id as capability_id',
        'capabilities.name',
        'capabilities.slug',
        'capability_versions.id as version_id',
        'capability_versions.runtime_type',
        'capability_versions.risk_level',
        'capability_versions.side_effect_level',
        'capability_versions.autonomy_level',
        'capability_versions.score_overall',
        'capability_versions.status',
      ])
      .where('capability_versions.tenant_id', '=', input.tenantId)
      .where('capability_versions.id', '=', capabilityVersionId)
      .executeTakeFirst()
    if (!version) return null

    const tests = await this.db
      .selectFrom('capability_tests')
      .select(({ fn }) => [fn.count<number>('id').as('count'), 'passed'])
      .where('tenant_id', '=', input.tenantId)
      .where('capability_version_id', '=', capabilityVersionId)
      .groupBy('passed')
      .execute()

    return {
      run_id: run.id,
      run_status: run.status,
      demand_id: demandId,
      build_state:
        recordedBuildState ??
        (run.status === 'failed'
          ? 'failed'
          : run.status === 'completed'
            ? 'missing_summary'
            : 'running'),
      failure_code: failureCode,
      failure_message: failureMessage,
      capability_id: version.capability_id,
      capability_version_id: version.version_id,
      attempt_id:
        typeof memory.capability_attempt_id === 'string' ? memory.capability_attempt_id : null,
      capability_name: version.name,
      capability_slug: version.slug,
      runtime_type: version.runtime_type,
      risk_level: version.risk_level,
      side_effect_level: version.side_effect_level,
      autonomy_level: version.autonomy_level,
      tests_passed: Number(tests.find((item) => item.passed)?.count || 0),
      tests_failed: Number(tests.find((item) => !item.passed)?.count || 0),
      evaluator_score: version.score_overall,
      promotion_status: version.status,
      last_failure_reason: null,
      next_action:
        run.status === 'failed'
          ? 'review_build_failure'
          : version.status === 'promotion_candidate'
            ? 'approve_private_readonly_promotion'
            : null,
    }
  }

  async repairStaleBuildRun(input: {
    tenantId: string
    runId: string
    olderThanMs?: number
  }): Promise<{ repaired: boolean; reason: string | null }> {
    const olderThanMs = Math.max(60_000, input.olderThanMs ?? 10 * 60 * 1000)
    const run = await this.db
      .selectFrom('agent_runs')
      .select(['id', 'run_type', 'status', 'updated_at', 'outputs_summary', 'memory_context'])
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.runId)
      .executeTakeFirst()
    if (!run || run.run_type !== 'capability_build') {
      return { repaired: false, reason: 'not_capability_build' }
    }
    if (run.status !== 'planning' && run.status !== 'running') {
      return { repaired: false, reason: 'terminal_or_paused' }
    }
    const updatedAt = run.updated_at instanceof Date ? run.updated_at : new Date(run.updated_at)
    if (Date.now() - updatedAt.getTime() < olderThanMs) {
      return { repaired: false, reason: 'not_stale' }
    }
    const outputsSummary = ensureObject(run.outputs_summary)
    if (outputsSummary.capability_id || outputsSummary.failure_code) {
      return { repaired: false, reason: 'summary_exists' }
    }
    const memory = ensureObject(run.memory_context)
    const now = new Date()
    await Promise.all([
      this.db
        .updateTable('agent_todos')
        .set({ status: 'failed', updated_at: now })
        .where('run_id', '=', run.id)
        .where('status', 'in', ['pending', 'in_progress'])
        .execute(),
      this.db
        .updateTable('agent_runs')
        .set({
          status: 'failed',
          outputs_summary: jsonb({
            status: 'failed',
            build_state: 'stale_failed',
            failure_code: 'capability_build_interrupted',
            failure_message:
              'Capability build was interrupted before it wrote a complete run summary.',
            demand_id: contextRefDemandId(memory),
          }),
          updated_at: now,
        })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', run.id)
        .execute(),
    ])
    return { repaired: true, reason: 'capability_build_interrupted' }
  }
}

export const capabilityEngineService = new CapabilityEngineService()
