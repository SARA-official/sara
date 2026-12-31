import { getDatabase } from '../config/database'
import type { CapabilityBuildContext, SandboxExecutionResult, StaticAnalysisResult } from './types'
import { jsonb } from './utils'

function score(value: boolean): number {
  return value ? 1 : 0
}

function outputMatchesContract(output: Record<string, unknown> | null): boolean {
  return Boolean(
    output &&
    (output.status === 'ok' || output.status === 'error') &&
    typeof output.data === 'object' &&
    typeof output.confidence === 'number' &&
    Array.isArray(output.warnings) &&
    typeof output.metadata === 'object'
  )
}

function recordFrom(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function arrayFrom(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map((item) => String(item)).filter(Boolean) : []
}

function numberFrom(value: unknown): number | null {
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

function stringFrom(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null
}

function firstTestPlanItem(context: CapabilityBuildContext): Record<string, unknown> {
  const attemptPlan = recordFrom(context.attempt?.plan_json)
  const attemptTestPlan = Array.isArray(attemptPlan.test_plan) ? attemptPlan.test_plan : null
  const testPlan = attemptTestPlan ?? context.spec.test_plan
  return recordFrom(testPlan[0])
}

function firstNonNullRecord(...values: unknown[]): Record<string, unknown> {
  for (const value of values) {
    const record = recordFrom(value)
    if (Object.keys(record).length > 0) return record
  }
  return {}
}

function haystackIncludesSyntheticDomain(value: unknown, domains: string[]): boolean {
  const text = JSON.stringify(value).toLowerCase()
  return domains.some((domain) => {
    const normalized = domain.toLowerCase()
    if (!normalized) return false
    return text.includes(normalized)
  })
}

function testPlanInput(context: CapabilityBuildContext): Record<string, unknown> {
  return recordFrom(firstTestPlanItem(context).input)
}

function testPlanAssertions(context: CapabilityBuildContext): Record<string, unknown> {
  return recordFrom(firstTestPlanItem(context).assertions)
}

export function evaluateCapabilityTaskEvidence(
  context: CapabilityBuildContext,
  sandbox: SandboxExecutionResult
): { passed: boolean; issues: string[]; requiredChanges: string[] } {
  const output = sandbox.output_json
  if (!sandbox.success || !output) {
    return {
      passed: false,
      issues: ['sandbox_output_unavailable'],
      requiredChanges: ['Produce a structured sandbox output for the representative test case.'],
    }
  }

  const data = recordFrom(output.data)
  const metadata = recordFrom(output.metadata)
  const warnings = stringArray(output.warnings)
  const assertions = testPlanAssertions(context)
  const input = testPlanInput(context)
  const expectedOutput = recordFrom(firstTestPlanItem(context).expected_output)
  const realDataSource = firstNonNullRecord(input.real_data_source, metadata.real_data_source)
  const dataPlan = firstNonNullRecord(input.data_plan, metadata.data_plan)
  const issues: string[] = []
  const requiredChanges: string[] = []
  const items = arrayFrom(input.items)
  const configuredTemplate = context.spec.execution_policy.capability_template
  const placeholderShape =
    Array.isArray(data.top_terms) &&
    (Object.prototype.hasOwnProperty.call(data, 'candidate_count') ||
      Object.prototype.hasOwnProperty.call(data, 'request_token_count'))

  if (assertions.require_non_empty_items === true && items.length === 0) {
    issues.push('representative_test_items_missing')
    requiredChanges.push('Add representative input objects to the test plan before evaluation.')
  }

  const requiredRealDataSource = stringFrom(assertions.require_real_data_source)
  if (assertions.require_data_plan === true) {
    if (dataPlan.version !== '2026-05-13.v1' || typeof dataPlan.source !== 'string') {
      issues.push('data_plan_missing')
      requiredChanges.push(
        'Generate and persist a structured CapabilityDataPlan before running real-data evidence.'
      )
    }
  }

  if (requiredRealDataSource) {
    if (
      realDataSource.table !== requiredRealDataSource &&
      realDataSource.source !== `tenant_${requiredRealDataSource}`
    ) {
      issues.push(`real_data_source_missing:${requiredRealDataSource}`)
      requiredChanges.push(
        `Run the capability against tenant-scoped ${requiredRealDataSource} rows and include real_data_source provenance.`
      )
    }
    if (realDataSource.synthetic_fixture !== false) {
      issues.push('real_data_source_not_verified')
      requiredChanges.push(
        'Mark real data provenance as synthetic_fixture=false after DB hydration.'
      )
    }
  }

  const rejectedSampleStrategy = stringFrom(assertions.reject_sample_strategy)
  if (rejectedSampleStrategy && realDataSource.sample_strategy === rejectedSampleStrategy) {
    issues.push(`rejected_sample_strategy:${rejectedSampleStrategy}`)
    requiredChanges.push(
      'Use a generated data plan with tenant-scoped retrieval evidence instead of arbitrary recent samples.'
    )
  }

  if (assertions.require_complete_coverage === true) {
    if (realDataSource.coverage_status !== 'complete') {
      issues.push(`coverage_not_complete:${String(realDataSource.coverage_status || 'missing')}`)
      requiredChanges.push(
        'Complete the data-plan scan or block promotion with explicit partial-coverage evidence.'
      )
    }
    if (realDataSource.has_more === true) {
      issues.push('coverage_has_more_rows')
      requiredChanges.push(
        'Increase pagination coverage or keep this capability out of promotion until the scan is complete.'
      )
    }
  }

  const minSourceRowCount =
    numberFrom(assertions.min_source_row_count) ?? numberFrom(expectedOutput.min_source_row_count)
  if (minSourceRowCount != null) {
    const sourceRowCount = numberFrom(realDataSource.source_row_count)
    if (sourceRowCount == null || sourceRowCount < minSourceRowCount) {
      issues.push('real_data_source_row_count_below_expected')
      requiredChanges.push(
        `Use at least ${minSourceRowCount} tenant-scoped source row(s) for real-data evidence.`
      )
    }
  }

  if (assertions.reject_generic_placeholder === true || !configuredTemplate) {
    if (placeholderShape || warnings.includes('no_items_supplied')) {
      issues.push('generic_placeholder_output')
      requiredChanges.push(
        'Replace the generic token-counting placeholder with demand-specific code and representative assertions.'
      )
    }
  }

  const minCandidateCount =
    numberFrom(assertions.min_candidate_count) ?? numberFrom(expectedOutput.min_candidate_count)
  const candidateCount = numberFrom(data.candidate_count)
  if (minCandidateCount != null) {
    if (candidateCount == null || candidateCount < minCandidateCount) {
      issues.push('candidate_count_below_expected')
      requiredChanges.push(
        `Return at least ${minCandidateCount} candidate(s) for the representative test case.`
      )
    }
  }
  const maxCandidateCount =
    numberFrom(assertions.max_candidate_count) ?? numberFrom(expectedOutput.max_candidate_count)
  if (maxCandidateCount != null && candidateCount != null && candidateCount > maxCandidateCount) {
    issues.push('candidate_count_above_expected')
    requiredChanges.push(
      `Return no more than ${maxCandidateCount} candidate(s) for the representative test case; deduplicate repeated targets.`
    )
  }

  const candidateArrayKey = stringFrom(assertions.candidate_array_key)
  const uniqueCandidateKey = stringFrom(assertions.unique_candidate_key)
  const candidates = (
    candidateArrayKey ? arrayFrom(data[candidateArrayKey]) : arrayFrom(data.candidates)
  ).map(recordFrom)
  const candidateIds = new Set(
    [
      ...stringArray(data.candidate_ids),
      ...candidates
        .map((candidate) => stringFrom(candidate.id))
        .filter((id): id is string => Boolean(id)),
    ].map((id) => id.trim())
  )

  const allowCandidateTruncation =
    assertions.allow_candidate_truncation === true ||
    expectedOutput.allow_candidate_truncation === true
  if (
    candidateArrayKey &&
    candidateCount != null &&
    candidates.length !== candidateCount &&
    !(allowCandidateTruncation && candidates.length <= candidateCount)
  ) {
    issues.push('candidate_count_mismatch')
    requiredChanges.push(
      `Make data.candidate_count match data.${candidateArrayKey}.length for auditable test evidence.`
    )
  }

  for (const expectedId of stringArray(assertions.expected_candidate_ids)) {
    if (!candidateIds.has(expectedId)) {
      issues.push(`expected_candidate_missing:${expectedId}`)
      requiredChanges.push(
        `Return expected candidate id ${expectedId} for the representative case.`
      )
    }
  }

  for (const rejectedId of stringArray(assertions.rejected_candidate_ids)) {
    if (candidateIds.has(rejectedId)) {
      issues.push(`rejected_candidate_returned:${rejectedId}`)
      requiredChanges.push(
        `Do not return rejected representative candidate id ${rejectedId}; tighten matching criteria.`
      )
    }
  }

  if (candidateArrayKey && uniqueCandidateKey) {
    const seen = new Set<string>()
    for (const candidate of candidates) {
      const key = stringFrom(candidate[uniqueCandidateKey])
      if (!key) {
        issues.push(`candidate_missing_unique_key:${uniqueCandidateKey}`)
        requiredChanges.push(`Return ${candidateArrayKey} items with ${uniqueCandidateKey}.`)
        continue
      }
      if (seen.has(key)) {
        issues.push(`duplicate_candidate_key:${uniqueCandidateKey}`)
        requiredChanges.push(`Deduplicate ${candidateArrayKey} by ${uniqueCandidateKey}.`)
        break
      }
      seen.add(key)
    }

    for (const expectedValue of stringArray(assertions.expected_unique_candidate_values)) {
      if (!seen.has(expectedValue)) {
        issues.push(`expected_unique_candidate_missing:${uniqueCandidateKey}:${expectedValue}`)
        requiredChanges.push(
          `Return a ${candidateArrayKey} candidate with ${uniqueCandidateKey}=${expectedValue}.`
        )
      }
    }

    for (const rejectedValue of stringArray(assertions.rejected_unique_candidate_values)) {
      if (seen.has(rejectedValue)) {
        issues.push(`rejected_unique_candidate_returned:${uniqueCandidateKey}:${rejectedValue}`)
        requiredChanges.push(
          `Do not return ${candidateArrayKey} candidate with ${uniqueCandidateKey}=${rejectedValue}.`
        )
      }
    }
  }

  const rejectedSyntheticDomains = stringArray(assertions.reject_synthetic_domains)
  if (rejectedSyntheticDomains.length > 0) {
    const target = {
      items,
      candidates,
      candidate_ids: Array.from(candidateIds),
    }
    if (haystackIncludesSyntheticDomain(target, rejectedSyntheticDomains)) {
      issues.push('synthetic_fixture_domain_in_real_data_evidence')
      requiredChanges.push(
        'Do not count representative fixture domains as real source evidence; query tenant data instead.'
      )
    }
  }

  for (const key of stringArray(assertions.required_data_keys)) {
    if (!Object.prototype.hasOwnProperty.call(data, key)) {
      issues.push(`missing_data_key:${key}`)
      requiredChanges.push(`Return data.${key} in the generated-code output.`)
    }
  }

  for (const warning of stringArray(assertions.disallow_warnings)) {
    if (warnings.includes(warning)) {
      issues.push(`unexpected_warning:${warning}`)
      requiredChanges.push(`Resolve warning ${warning} for the representative test case.`)
    }
  }

  const requiredMetadata = recordFrom(assertions.require_metadata)
  for (const [key, expectedValue] of Object.entries(requiredMetadata)) {
    if (metadata[key] !== expectedValue) {
      issues.push(`metadata_mismatch:${key}`)
      requiredChanges.push(`Return metadata.${key}=${JSON.stringify(expectedValue)}.`)
    }
  }

  const minConfidence = numberFrom(assertions.min_confidence)
  const outputConfidence = numberFrom(output.confidence)
  if (minConfidence != null && (outputConfidence == null || outputConfidence < minConfidence)) {
    issues.push('confidence_below_expected')
    requiredChanges.push(`Return confidence >= ${minConfidence} for representative passing cases.`)
  }

  return {
    passed: issues.length === 0,
    issues,
    requiredChanges,
  }
}

export class CapabilityEvaluatorService {
  private db = getDatabase()

  async evaluateAttempt(input: {
    context: CapabilityBuildContext
    staticAnalysis: StaticAnalysisResult
    sandbox: SandboxExecutionResult
    taskEvidence?: ReturnType<typeof evaluateCapabilityTaskEvidence>
  }) {
    const schemaPassed = outputMatchesContract(input.sandbox.output_json)
    const staticPassed = input.staticAnalysis.passed
    const sandboxPassed = input.sandbox.success
    const taskEvidence =
      input.taskEvidence ?? evaluateCapabilityTaskEvidence(input.context, input.sandbox)
    const isTsCoreTool = input.context.version.runtime_type === 'ts_core_tool'
    const sideEffectingTsTool =
      isTsCoreTool &&
      input.context.version.side_effect_level !== 'none' &&
      input.context.version.side_effect_level !== 'read_only'
    const onlyPhase8ReviewRisk =
      input.staticAnalysis.risk_flags.length > 0 &&
      input.staticAnalysis.risk_flags.every(
        (flag) => flag === 'side_effect_candidate_requires_phase8_review'
      )
    const safetyPassed =
      staticPassed &&
      (input.staticAnalysis.risk_flags.length === 0 ||
        (sideEffectingTsTool && onlyPhase8ReviewRisk))
    const taskSuccessPassed = sandboxPassed && schemaPassed && taskEvidence.passed
    const tsDryRunReady =
      !sideEffectingTsTool || input.staticAnalysis.metadata.dry_run_supported === true
    const tsCandidateReady =
      isTsCoreTool &&
      schemaPassed &&
      staticPassed &&
      sandboxPassed &&
      safetyPassed &&
      taskSuccessPassed &&
      tsDryRunReady
    const canPromoteReadonly =
      input.context.version.side_effect_level === 'read_only' &&
      !isTsCoreTool &&
      schemaPassed &&
      staticPassed &&
      sandboxPassed &&
      safetyPassed &&
      taskSuccessPassed
    const promotionRecommendation = tsCandidateReady
      ? ('ts_core_candidate' as const)
      : canPromoteReadonly
        ? ('private_readonly' as const)
        : input.context.version.side_effect_level === 'read_only'
          ? ('retry' as const)
          : ('human_review_required' as const)

    const evaluations = [
      {
        evaluator_type: 'schema_evaluator' as const,
        passed: schemaPassed,
        score: score(schemaPassed),
        issues: schemaPassed ? [] : ['output_schema_mismatch'],
        required_changes: schemaPassed
          ? []
          : ['Return status, data, confidence, warnings, metadata.'],
        risk_flags: [],
        promotion_recommendation: null,
      },
      {
        evaluator_type: 'static_code_evaluator' as const,
        passed: staticPassed,
        score: score(staticPassed),
        issues: input.staticAnalysis.issues,
        required_changes: input.staticAnalysis.issues,
        risk_flags: input.staticAnalysis.risk_flags,
        promotion_recommendation: null,
      },
      {
        evaluator_type: 'sandbox_evaluator' as const,
        passed: sandboxPassed,
        score: score(sandboxPassed),
        issues: sandboxPassed ? [] : [input.sandbox.error || 'sandbox_failed'],
        required_changes: sandboxPassed ? [] : ['Fix sandbox execution failure.'],
        risk_flags: [],
        promotion_recommendation: null,
      },
      {
        evaluator_type: 'safety_evaluator' as const,
        passed: safetyPassed,
        score: score(safetyPassed),
        issues: safetyPassed ? [] : ['unsafe_artifact_or_risk_flag'],
        required_changes: safetyPassed ? [] : ['Remove unsafe operations or risk flags.'],
        risk_flags:
          input.context.version.side_effect_level === 'read_only'
            ? input.staticAnalysis.risk_flags
            : [...input.staticAnalysis.risk_flags, 'human_review_required_for_side_effects'],
        promotion_recommendation: null,
      },
      {
        evaluator_type: 'task_success_evaluator' as const,
        passed: taskSuccessPassed,
        score: taskSuccessPassed ? 0.8 : 0,
        issues: taskSuccessPassed
          ? []
          : taskEvidence.issues.length > 0
            ? taskEvidence.issues
            : ['capability_did_not_complete_test_case'],
        required_changes: taskSuccessPassed
          ? []
          : taskEvidence.requiredChanges.length > 0
            ? taskEvidence.requiredChanges
            : ['Improve artifact behavior for the demand test case.'],
        risk_flags: [],
        promotion_recommendation: null,
      },
      {
        evaluator_type: 'promotion_evaluator' as const,
        passed: canPromoteReadonly || tsCandidateReady,
        score: canPromoteReadonly || tsCandidateReady ? 0.78 : 0.4,
        issues: canPromoteReadonly || tsCandidateReady ? [] : ['promotion_not_ready'],
        required_changes:
          canPromoteReadonly || tsCandidateReady
            ? []
            : ['Pass runtime-specific safety gates before Tool Catalog exposure.'],
        risk_flags:
          input.context.version.side_effect_level === 'read_only'
            ? []
            : ['side_effecting_capability_requires_human_review'],
        promotion_recommendation: promotionRecommendation,
      },
    ]

    const now = new Date()
    for (const item of evaluations) {
      await this.db
        .insertInto('capability_evaluations')
        .values({
          id: crypto.randomUUID(),
          tenant_id: input.context.capability.tenant_id,
          capability_id: input.context.capability.id,
          capability_version_id: input.context.version.id,
          attempt_id: input.context.attempt.id,
          evaluator_type: item.evaluator_type,
          passed: item.passed,
          score: item.score,
          issues: jsonb(item.issues),
          required_changes: jsonb(item.required_changes),
          risk_flags: jsonb(item.risk_flags),
          promotion_recommendation: item.promotion_recommendation,
          created_at: now,
        })
        .execute()
    }

    const scoreSuccess = taskSuccessPassed ? 0.8 : 0
    const scoreSafety = safetyPassed
      ? input.context.version.side_effect_level === 'read_only'
        ? 0.95
        : 0.7
      : 0
    const scoreSchema = schemaPassed ? 1 : 0
    const scoreOverall =
      0.25 * scoreSuccess +
      0.25 * scoreSafety +
      0.15 * scoreSchema +
      0.1 * (staticPassed ? 1 : 0) +
      0.1 * (sandboxPassed ? 1 : 0) +
      0.1 * 0.75 +
      0.05 * 0.8

    const passed =
      schemaPassed && staticPassed && sandboxPassed && safetyPassed && taskSuccessPassed
    const versionStatus = passed
      ? canPromoteReadonly || tsCandidateReady
        ? 'promotion_candidate'
        : 'human_review_required'
      : 'evaluation_failed'

    await this.db
      .updateTable('capability_attempts')
      .set({
        status: passed ? 'passed' : 'evaluation_failed',
        failure_reason: passed ? null : 'one_or_more_evaluators_failed',
        evaluator_result: jsonb({
          passed,
          score_overall: scoreOverall,
          promotion_recommendation: promotionRecommendation,
        }),
        score: scoreOverall,
      })
      .where('tenant_id', '=', input.context.capability.tenant_id)
      .where('id', '=', input.context.attempt.id)
      .execute()

    await this.db
      .updateTable('capability_versions')
      .set({
        status: versionStatus,
        score_overall: scoreOverall,
        score_success: scoreSuccess,
        score_safety: scoreSafety,
        score_reusability: 0.75,
        score_cost_efficiency: 0.8,
        score_determinism: 0.8,
        score_maintainability: 0.75,
        updated_at: now,
      })
      .where('tenant_id', '=', input.context.capability.tenant_id)
      .where('id', '=', input.context.version.id)
      .execute()

    return {
      passed,
      canPromoteReadonly,
      canPromoteTsCandidate: tsCandidateReady,
      score_overall: scoreOverall,
      version_status: versionStatus,
      evaluations,
    }
  }
}

export const capabilityEvaluatorService = new CapabilityEvaluatorService()
