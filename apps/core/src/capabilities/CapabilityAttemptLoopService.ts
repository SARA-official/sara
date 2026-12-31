import type { Kysely } from 'kysely'
import { getDatabase, type Database } from '../config/database'
import { capabilityArtifactService } from './CapabilityArtifactService'
import {
  attachRealDataSourceToSandboxResult,
  capabilityDataSourceService,
  capabilityRequiresEmailSource,
  type CapabilityDataSourceService,
  type CapabilityHydratedInput,
} from './CapabilityDataSourceService'
import {
  capabilityEvaluatorService,
  evaluateCapabilityTaskEvidence,
} from './CapabilityEvaluatorService'
import {
  capabilityReasoningService,
  type CapabilityReasoningService,
} from './CapabilityReasoningService'
import { capabilitySandboxService } from './CapabilitySandboxService'
import { capabilityTypeScriptToolRuntime } from './CapabilityTypeScriptToolRuntime'
import type {
  CapabilityBuildContext,
  CapabilityDataPlan,
  CapabilitySideEffectLevel,
  CapabilityTestType,
  SandboxExecutionResult,
  StaticAnalysisResult,
} from './types'
import { jsonb } from './utils'

function ensureObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? { ...(value as Record<string, unknown>) }
    : {}
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map((item) => String(item)).filter(Boolean) : []
}

function arrayFrom(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function stringFrom(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null
}

function numberFromEnv(name: string, fallback: number): number {
  const value = Number(process.env[name])
  return Number.isFinite(value) && value >= 0 ? value : fallback
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function maxCapabilityAttemptsForSideEffectLevel(
  sideEffectLevel: CapabilitySideEffectLevel
): number {
  if (sideEffectLevel === 'read_only' || sideEffectLevel === 'none') return 8
  if (
    sideEffectLevel === 'internal_write' ||
    sideEffectLevel === 'external_write' ||
    sideEffectLevel === 'external_send' ||
    sideEffectLevel === 'delete' ||
    sideEffectLevel === 'financial' ||
    sideEffectLevel === 'legal'
  ) {
    return 3
  }
  return 5
}

export function shouldRetryCapabilityAttempt(input: {
  passed: boolean
  attemptNumber: number
  maxAttempts: number
}): boolean {
  return !input.passed && input.attemptNumber < input.maxAttempts
}

const NEWSLETTER_DISCOVERY_TEMPLATE = 'email_newsletter_discovery_v1'
const GENERIC_ITEM_SCANNER_TEMPLATE = 'generic_item_scanner_v1'

function genericRepairItems(rawRequest: string): Array<Record<string, unknown>> {
  return [
    {
      id: 'representative-positive-1',
      title: rawRequest,
      body: `Representative positive item for the requested capability: ${rawRequest}`,
      tags: ['representative_positive', 'capability_repair'],
    },
    {
      id: 'representative-negative-1',
      title: 'Unrelated operational note',
      body: 'This item is deliberately unrelated and must not be returned as a candidate.',
      tags: ['representative_negative', 'capability_repair'],
    },
  ]
}

function newsletterRepairItems(): Array<Record<string, unknown>> {
  return [
    {
      id: 'email-newsletter-weekly',
      sender: 'Acme Weekly <newsletter@acme.example>',
      subject: 'Acme Weekly: May product updates',
      body_preview:
        'You are receiving this weekly newsletter because you subscribed to Acme updates. Unsubscribe or manage preferences at any time.',
      headers: {
        'List-Unsubscribe':
          '<mailto:unsubscribe@acme.example>, <https://acme.example/unsubscribe?id=weekly>',
        'List-ID': 'Acme Weekly <weekly.acme.example>',
      },
    },
    {
      id: 'email-newsletter-weekly-2',
      sender: 'Acme Weekly <newsletter@acme.example>',
      subject: 'Acme Weekly: second May update',
      body_preview:
        'Another weekly newsletter from Acme with product updates and an unsubscribe link.',
      headers: {
        'List-Unsubscribe':
          '<mailto:unsubscribe@acme.example>, <https://acme.example/unsubscribe?id=weekly>',
        'List-ID': 'Acme Weekly <weekly.acme.example>',
      },
    },
    {
      id: 'email-newsletter-digest',
      from: 'Design Digest <updates@design.example>',
      subject: 'Design Digest: tools and articles for the week',
      snippet:
        'A weekly digest of articles, links, and product notes. Click unsubscribe to stop receiving this digest.',
      headers: {
        'list-unsubscribe': '<https://design.example/preferences/unsubscribe>',
        'list-id': 'Design Digest <digest.design.example>',
      },
    },
    {
      id: 'email-transactional-password',
      sender: 'Security <security@example.test>',
      subject: 'Your password reset code',
      body_preview:
        'Use this one-time code to reset your password. If you did not request this, ignore this email.',
      headers: {},
    },
  ]
}

function repairIssues(repairContext: Record<string, unknown>): string[] {
  return [
    ...stringArray(repairContext.task_evidence_issues),
    ...stringArray(repairContext.static_analysis_issues),
    ...arrayFrom(repairContext.failed_evaluations).flatMap((item) => {
      const record = ensureObject(item)
      return [...stringArray(record.issues), ...stringArray(record.required_changes)]
    }),
    stringFrom(repairContext.sandbox_error),
    stringFrom(repairContext.retry_reason),
  ].filter((item): item is string => Boolean(item))
}

function templateForRepair(
  context: CapabilityBuildContext,
  assertions: Record<string, unknown>
): string {
  const policyTemplate = context.spec.execution_policy.capability_template
  if (typeof policyTemplate === 'string' && policyTemplate.trim()) return policyTemplate
  if (assertions.candidate_array_key === 'newsletter_candidates')
    return NEWSLETTER_DISCOVERY_TEMPLATE
  return GENERIC_ITEM_SCANNER_TEMPLATE
}

export function repairCapabilityTestPlan(input: {
  context: CapabilityBuildContext
  testPlan: unknown[]
  repairContext: Record<string, unknown>
  rawRequest: string
}): Array<Record<string, unknown>> {
  const sourcePlan = input.testPlan.length > 0 ? input.testPlan : input.context.spec.test_plan
  const issues = repairIssues(input.repairContext)
  const issueText = issues.join('\n').toLowerCase()

  return sourcePlan.map((test, index) => {
    const testRecord = ensureObject(test)
    const testInput = ensureObject(testRecord.input)
    const assertions = ensureObject(testRecord.assertions)
    const expectedOutput = ensureObject(testRecord.expected_output)
    const items = arrayFrom(testInput.items)
    const template = templateForRepair(input.context, assertions)
    const needsRepresentativeInput =
      index === 0 &&
      items.length === 0 &&
      (assertions.require_non_empty_items === true ||
        issueText.includes('representative_test_items_missing') ||
        issueText.includes('no_items_supplied') ||
        issueText.includes('no_email_items_supplied') ||
        issueText.includes('generic_placeholder_output') ||
        issueText.includes('candidate_count_below_expected'))

    if (!needsRepresentativeInput) {
      return testRecord
    }

    if (template === NEWSLETTER_DISCOVERY_TEMPLATE) {
      return {
        ...testRecord,
        input: {
          raw_request: input.rawRequest,
          ...testInput,
          items: newsletterRepairItems(),
        },
        expected_output: {
          status: 'ok',
          min_candidate_count: 2,
          max_candidate_count: 2,
          ...expectedOutput,
        },
        assertions: {
          require_non_empty_items: true,
          min_candidate_count: 2,
          max_candidate_count: 2,
          min_confidence: 0.75,
          candidate_array_key: 'newsletter_candidates',
          unique_candidate_key: 'sender_key',
          expected_candidate_ids: [
            'newsletter-sender-newsletter@acme.example',
            'newsletter-sender-updates@design.example',
          ],
          expected_unique_candidate_values: ['newsletter@acme.example', 'updates@design.example'],
          rejected_unique_candidate_values: ['security@example.test'],
          required_data_keys: ['newsletter_candidates', 'candidate_count', 'candidate_ids'],
          disallow_warnings: ['no_items_supplied', 'no_email_items_supplied'],
          require_metadata: {
            capability_template: NEWSLETTER_DISCOVERY_TEMPLATE,
            side_effects: 'none',
            network: false,
          },
          ...assertions,
        },
      }
    }

    return {
      ...testRecord,
      input: {
        raw_request: input.rawRequest,
        ...testInput,
        items: genericRepairItems(input.rawRequest),
      },
      expected_output: {
        status: 'ok',
        min_candidate_count: 1,
        ...expectedOutput,
      },
      assertions: {
        reject_generic_placeholder: true,
        require_non_empty_items: true,
        min_candidate_count: 1,
        min_confidence: 0.45,
        expected_candidate_ids: ['representative-positive-1'],
        rejected_candidate_ids: ['representative-negative-1'],
        required_data_keys: ['candidates', 'candidate_count', 'candidate_ids'],
        disallow_warnings: ['no_items_supplied'],
        require_metadata: {
          capability_template: GENERIC_ITEM_SCANNER_TEMPLATE,
          side_effects: 'none',
          network: false,
        },
        ...assertions,
      },
    }
  })
}

export type CapabilityAttemptEvaluation = Awaited<
  ReturnType<typeof capabilityEvaluatorService.evaluateAttempt>
>
type TaskEvidence = ReturnType<typeof evaluateCapabilityTaskEvidence>

export interface CapabilityBuildAttemptResult {
  context: CapabilityBuildContext
  artifact: Database['capability_artifacts']
  staticAnalysis: StaticAnalysisResult
  sandbox: SandboxExecutionResult
  taskEvidence: TaskEvidence
  sandboxTest: Database['capability_tests']
  realDataTest: Database['capability_tests'] | null
  realDataEvidence: TaskEvidence | null
  evaluation: CapabilityAttemptEvaluation
  testInput: Record<string, unknown>
  expectedOutput: Record<string, unknown>
}

export interface CapabilityAttemptLoopResult {
  final_attempt: CapabilityBuildAttemptResult
  attempts: CapabilityBuildAttemptResult[]
  status: 'passed' | 'blocked'
  max_attempts: number
  sleep_ms: number
  blocked_reason: string | null
}

export class CapabilityAttemptLoopService {
  private db: Kysely<Database>
  private defaultSleepMs: number
  private dataSourceService: Pick<
    CapabilityDataSourceService,
    'hydrateInputForSpec' | 'executeDataPlanForSpec'
  >
  private reasoningService: Pick<CapabilityReasoningService, 'buildDataPlan'>

  constructor(input?: {
    db?: Kysely<Database>
    defaultSleepMs?: number
    dataSourceService?: Pick<
      CapabilityDataSourceService,
      'hydrateInputForSpec' | 'executeDataPlanForSpec'
    >
    reasoningService?: Pick<CapabilityReasoningService, 'buildDataPlan'>
  }) {
    this.db = input?.db ?? getDatabase()
    this.defaultSleepMs =
      input?.defaultSleepMs ?? numberFromEnv('CAPABILITY_ATTEMPT_LOOP_DELAY_MS', 0)
    this.dataSourceService = input?.dataSourceService ?? capabilityDataSourceService
    this.reasoningService = input?.reasoningService ?? capabilityReasoningService
  }

  private plannedTestFor(context: CapabilityBuildContext): Record<string, unknown> {
    const plan = ensureObject(context.attempt.plan_json)
    const testPlan = Array.isArray(plan.test_plan) ? plan.test_plan : context.spec.test_plan
    return ensureObject(testPlan[0])
  }

  private async insertSandboxTest(input: {
    context: CapabilityBuildContext
    testInput: Record<string, unknown>
    expectedOutput?: Record<string, unknown>
    sandbox: SandboxExecutionResult
    testType?: CapabilityTestType
    passed?: boolean
    score?: number
    error?: string | null
  }) {
    const passed = input.passed ?? input.sandbox.success
    return this.db
      .insertInto('capability_tests')
      .values({
        id: crypto.randomUUID(),
        tenant_id: input.context.capability.tenant_id,
        capability_id: input.context.capability.id,
        capability_version_id: input.context.version.id,
        attempt_id: input.context.attempt.id,
        test_type: input.testType ?? 'sandbox_execution',
        test_input: jsonb(input.testInput),
        expected_output: jsonb(input.expectedOutput ?? { status: 'ok' }),
        actual_output: input.sandbox.output_json ? jsonb(input.sandbox.output_json) : null,
        passed,
        score: input.score ?? (passed ? 1 : 0),
        error: input.error ?? input.sandbox.error,
        logs_ref: input.sandbox.logs_ref,
        duration_ms: input.sandbox.duration_ms,
        cost_estimate_microcents: 0,
        created_at: new Date(),
      })
      .returningAll()
      .executeTakeFirstOrThrow()
  }

  private contextWithSingleTest(
    context: CapabilityBuildContext,
    test: Record<string, unknown>
  ): CapabilityBuildContext {
    const plan = ensureObject(context.attempt.plan_json)
    return {
      ...context,
      attempt: {
        ...context.attempt,
        plan_json: {
          ...plan,
          test_plan: [test],
        },
      },
    }
  }

  private realEmailEvidenceTest(input: {
    context: CapabilityBuildContext
    rawRequest: string
    hydrated: CapabilityHydratedInput
    dataPlan: CapabilityDataPlan
  }): Record<string, unknown> {
    const template = stringFrom(input.context.spec.execution_policy.capability_template)
    const newsletter = template === NEWSLETTER_DISCOVERY_TEMPLATE
    return {
      test_type: 'golden_case',
      input: {
        raw_request: input.rawRequest,
        data_plan: input.dataPlan,
        ...input.hydrated.inputPayload,
      },
      expected_output: {
        status: 'ok',
        min_source_row_count: 1,
        ...(newsletter ? { min_candidate_count: 1 } : {}),
      },
      assertions: {
        require_non_empty_items: true,
        require_data_plan: true,
        require_real_data_source: 'email_message',
        min_source_row_count: 1,
        reject_sample_strategy: 'recent_email_message_sample',
        require_complete_coverage: true,
        reject_synthetic_domains: ['.example', '.test', '.invalid'],
        required_data_keys: newsletter
          ? ['newsletter_candidates', 'candidate_count', 'candidate_ids']
          : ['candidates', 'candidate_count', 'candidate_ids'],
        ...(newsletter
          ? {
              min_candidate_count: 1,
              min_confidence: 0.45,
              candidate_array_key: 'newsletter_candidates',
              unique_candidate_key: 'sender_key',
              allow_candidate_truncation: true,
              disallow_warnings: ['no_email_items_supplied'],
            }
          : {
              disallow_warnings: ['no_items_supplied'],
            }),
        require_metadata: {
          ...(template ? { capability_template: template } : {}),
          side_effects: 'none',
          network: false,
        },
      },
    }
  }

  private failedRealDataSandbox(input: {
    provenance: NonNullable<CapabilityHydratedInput['provenance']> | null
  }): SandboxExecutionResult {
    return {
      success: false,
      output_json: {
        status: 'error',
        data: {
          candidate_count: 0,
          candidate_ids: [],
          newsletter_candidates: [],
        },
        confidence: 0,
        warnings: ['real_email_rows_unavailable'],
        metadata: {
          real_data_source: input.provenance,
        },
      },
      logs_ref: null,
      duration_ms: 0,
      error: 'real_email_rows_unavailable',
      resource_usage: { source: 'email_message' },
    }
  }

  private combineTaskEvidence(items: TaskEvidence[]): TaskEvidence {
    return {
      passed: items.every((item) => item.passed),
      issues: Array.from(new Set(items.flatMap((item) => item.issues))),
      requiredChanges: Array.from(new Set(items.flatMap((item) => item.requiredChanges))),
    }
  }

  private async attachDataPlanToContext(input: {
    context: CapabilityBuildContext
    rawRequest: string
  }): Promise<CapabilityBuildContext> {
    const dataPlan = await this.reasoningService.buildDataPlan({
      tenantId: input.context.capability.tenant_id,
      userId: input.context.capability.created_by_principal_id,
      rawRequest: input.rawRequest,
      spec: input.context.spec,
    })
    const attemptPlan = ensureObject(input.context.attempt.plan_json)
    const canonicalAgentxecutionPolicy = ensureObject(input.context.version.execution_policy)
    const specExecutionPolicy = ensureObject(input.context.spec.execution_policy)
    const now = new Date()

    await this.db
      .updateTable('capability_attempts')
      .set({
        plan_json: jsonb({
          ...attemptPlan,
          data_plan: dataPlan,
        }),
      })
      .where('tenant_id', '=', input.context.capability.tenant_id)
      .where('id', '=', input.context.attempt.id)
      .execute()

    await this.db
      .updateTable('capability_versions')
      .set({
        execution_policy: jsonb({
          ...canonicalAgentxecutionPolicy,
          data_plan: dataPlan,
        }),
        updated_at: now,
      })
      .where('tenant_id', '=', input.context.capability.tenant_id)
      .where('id', '=', input.context.version.id)
      .execute()

    return {
      ...input.context,
      attempt: {
        ...input.context.attempt,
        plan_json: {
          ...attemptPlan,
          data_plan: dataPlan,
        },
      },
      version: {
        ...input.context.version,
        execution_policy: {
          ...canonicalAgentxecutionPolicy,
          data_plan: dataPlan,
        },
        updated_at: now,
      },
      spec: {
        ...input.context.spec,
        execution_policy: {
          ...specExecutionPolicy,
          data_plan: dataPlan,
        },
      },
    }
  }

  private async executeAttempt(input: {
    context: CapabilityBuildContext
    rawRequest: string
    ownerUserId: string | null
    demandUserId?: string | null
  }): Promise<CapabilityBuildAttemptResult> {
    const context = await this.attachDataPlanToContext({
      context: input.context,
      rawRequest: input.rawRequest,
    })
    const dataPlan = ensureObject(ensureObject(context.attempt.plan_json).data_plan) as
      | CapabilityDataPlan
      | Record<string, never>
    const generatedArtifact = capabilityArtifactService.generateArtifact(context)
    const staticAnalysis =
      context.version.runtime_type === 'ts_core_tool'
        ? capabilityTypeScriptToolRuntime.analyzeTypeScript({
            content: generatedArtifact.content,
            sideEffectLevel: context.version.side_effect_level,
          })
        : capabilitySandboxService.analyzePython(generatedArtifact.content)
    const artifact = await capabilityArtifactService.storeArtifact({
      context,
      artifact: generatedArtifact,
      staticAnalysis,
    })

    let sandbox: SandboxExecutionResult
    const plannedTest = this.plannedTestFor(context)
    const plannedInput = ensureObject(plannedTest.input)
    const expectedOutput = ensureObject(plannedTest.expected_output)
    const testInput = {
      raw_request: input.rawRequest,
      items: [],
      ...plannedInput,
    }

    if (context.version.runtime_type === 'ts_core_tool') {
      sandbox = capabilityTypeScriptToolRuntime.validateTypeScriptTool({
        artifact: generatedArtifact,
        staticAnalysis,
      })
    } else if (staticAnalysis.passed) {
      sandbox = await capabilitySandboxService.runPython({
        content: generatedArtifact.content,
        inputJson: testInput,
        timeoutMs: Number(context.spec.sandbox_policy.timeout_ms || 30000),
        maxOutputBytes: Number(context.spec.sandbox_policy.max_output_bytes || 500000),
      })
    } else {
      sandbox = {
        success: false,
        output_json: null,
        logs_ref: null,
        duration_ms: 0,
        error: staticAnalysis.issues.join(','),
        resource_usage: { skipped: 'static_analysis_failed' },
      }
    }

    const representativeEvidence = evaluateCapabilityTaskEvidence(context, sandbox)
    let taskEvidence = representativeEvidence
    let realDataTest: Database['capability_tests'] | null = null
    let realDataEvidence: TaskEvidence | null = null

    const testPassed = sandbox.success && representativeEvidence.passed
    const sandboxTest = await this.insertSandboxTest({
      context,
      testInput,
      expectedOutput,
      sandbox,
      testType:
        typeof plannedTest.test_type === 'string'
          ? (plannedTest.test_type as CapabilityTestType)
          : context.version.runtime_type === 'ts_core_tool'
            ? 'unit_test'
            : 'sandbox_execution',
      passed: testPassed,
      score: testPassed ? 1 : 0,
      error:
        sandbox.error ??
        (representativeEvidence.passed
          ? null
          : representativeEvidence.issues.join(', ') || 'task_evidence_failed'),
    })

    if (
      context.version.runtime_type === 'python_sandbox' &&
      capabilityRequiresEmailSource(context.spec) &&
      staticAnalysis.passed
    ) {
      const typedDataPlan = dataPlan as CapabilityDataPlan
      // Real-data tests read only the demand owner's own mailbox rows, never the whole tenant.
      const hydrated = await this.dataSourceService.executeDataPlanForSpec({
        tenantId: context.capability.tenant_id,
        userId: input.ownerUserId,
        demandUserId: input.demandUserId,
        spec: context.spec,
        dataPlan: typedDataPlan,
        inputPayload: {
          raw_request: input.rawRequest,
          use_real_email_data: true,
          data_plan: typedDataPlan,
        },
        force: true,
      })
      const realTest = this.realEmailEvidenceTest({
        context,
        rawRequest: input.rawRequest,
        hydrated,
        dataPlan: typedDataPlan,
      })
      const realContext = this.contextWithSingleTest(context, realTest)
      const realTestInput = ensureObject(realTest.input)
      const realExpectedOutput = ensureObject(realTest.expected_output)
      const realSandbox =
        hydrated.provenance && hydrated.provenance.source_row_count > 0
          ? attachRealDataSourceToSandboxResult(
              await capabilitySandboxService.runPython({
                content: generatedArtifact.content,
                inputJson: realTestInput,
                timeoutMs: Number(context.spec.sandbox_policy.timeout_ms || 30000),
                maxOutputBytes: Number(context.spec.sandbox_policy.max_output_bytes || 500000),
              }),
              hydrated.provenance,
              typedDataPlan
            )
          : this.failedRealDataSandbox({ provenance: hydrated.provenance })
      realDataEvidence = evaluateCapabilityTaskEvidence(realContext, realSandbox)
      const realPassed = realSandbox.success && realDataEvidence.passed
      realDataTest = await this.insertSandboxTest({
        context,
        testInput: realTestInput,
        expectedOutput: realExpectedOutput,
        sandbox: realSandbox,
        testType: 'golden_case',
        passed: realPassed,
        score: realPassed ? 1 : 0,
        error:
          realSandbox.error ??
          (realDataEvidence.passed
            ? null
            : realDataEvidence.issues.join(', ') || 'real_data_evidence_failed'),
      })
      taskEvidence = this.combineTaskEvidence([representativeEvidence, realDataEvidence])
    }

    const evaluation = await capabilityEvaluatorService.evaluateAttempt({
      context,
      staticAnalysis,
      sandbox,
      taskEvidence,
    })

    return {
      context,
      artifact,
      staticAnalysis,
      sandbox,
      taskEvidence,
      sandboxTest,
      realDataTest,
      realDataEvidence,
      evaluation,
      testInput,
      expectedOutput,
    }
  }

  private repairContextFrom(result: CapabilityBuildAttemptResult): Record<string, unknown> {
    const failedEvaluations = result.evaluation.evaluations
      .filter((item) => !item.passed)
      .map((item) => ({
        evaluator_type: item.evaluator_type,
        issues: item.issues,
        required_changes: item.required_changes,
        risk_flags: item.risk_flags,
        promotion_recommendation: item.promotion_recommendation,
      }))

    return {
      previous_attempt_id: result.context.attempt.id,
      previous_artifact_id: result.artifact.id,
      previous_artifact_hash: result.artifact.content_hash,
      previous_test_id: result.sandboxTest.id,
      previous_attempt_number: result.context.attempt.attempt_number,
      failed_evaluations: failedEvaluations,
      task_evidence_issues: result.taskEvidence.issues,
      task_evidence_required_changes: result.taskEvidence.requiredChanges,
      static_analysis_issues: result.staticAnalysis.issues,
      static_analysis_risk_flags: result.staticAnalysis.risk_flags,
      sandbox_error: result.sandbox.error,
      retry_reason:
        failedEvaluations[0]?.issues?.[0] ??
        result.taskEvidence.issues[0] ??
        result.sandbox.error ??
        'attempt_failed',
    }
  }

  private async createNextAttempt(input: {
    context: CapabilityBuildContext
    previousResult: CapabilityBuildAttemptResult
    rawRequest: string
  }): Promise<CapabilityBuildContext> {
    const previousPlan = ensureObject(input.context.attempt.plan_json)
    const previousHistory = Array.isArray(previousPlan.attempt_history)
      ? previousPlan.attempt_history
      : []
    const repairContext = this.repairContextFrom(input.previousResult)
    const previousTestPlan = Array.isArray(previousPlan.test_plan)
      ? previousPlan.test_plan
      : input.context.spec.test_plan
    const testPlan = repairCapabilityTestPlan({
      context: input.context,
      testPlan: previousTestPlan,
      repairContext,
      rawRequest: input.rawRequest,
    })
    const nextAttemptNumber = input.context.attempt.attempt_number + 1
    const now = new Date()

    const attempt = await this.db
      .insertInto('capability_attempts')
      .values({
        id: crypto.randomUUID(),
        tenant_id: input.context.capability.tenant_id,
        capability_id: input.context.capability.id,
        capability_version_id: input.context.version.id,
        agent_run_id: input.context.attempt.agent_run_id,
        attempt_number: nextAttemptNumber,
        objective: input.context.attempt.objective,
        hypothesis: `Repair attempt ${nextAttemptNumber}: apply evaluator feedback from attempt ${input.context.attempt.attempt_number}.`,
        plan_json: jsonb({
          ...previousPlan,
          test_plan: testPlan,
          repair_context: repairContext,
          attempt_history: [
            ...previousHistory,
            {
              attempt_id: input.context.attempt.id,
              attempt_number: input.context.attempt.attempt_number,
              status: input.context.attempt.status,
              score: input.previousResult.evaluation.score_overall,
              issues: failedIssueList(input.previousResult),
            },
          ],
        }),
        generated_artifact_id: null,
        status: 'draft',
        failure_reason: null,
        evaluator_result: jsonb({ repair_context: repairContext }),
        score: null,
        created_at: now,
      })
      .returningAll()
      .executeTakeFirstOrThrow()

    return {
      capability: input.context.capability,
      version: input.context.version,
      spec: input.context.spec,
      attempt,
    }
  }

  private async blockAfterMaxAttempts(result: CapabilityBuildAttemptResult) {
    const now = new Date()
    await this.db
      .updateTable('capability_attempts')
      .set({
        failure_reason: 'max_attempts_exhausted',
        evaluator_result: jsonb({
          ...ensureObject(result.context.attempt.evaluator_result),
          blocked_reason: 'max_attempts_exhausted',
          final_issues: failedIssueList(result),
        }),
      })
      .where('tenant_id', '=', result.context.capability.tenant_id)
      .where('id', '=', result.context.attempt.id)
      .execute()

    await this.db
      .updateTable('capability_versions')
      .set({
        status: 'blocked',
        updated_at: now,
      })
      .where('tenant_id', '=', result.context.capability.tenant_id)
      .where('id', '=', result.context.version.id)
      .execute()
  }

  async runAttemptLoop(input: {
    context: CapabilityBuildContext
    rawRequest: string
    /** The run starter: the only mailbox real-data tests may read. */
    ownerUserId: string | null
    /** The demand's requesting user, recorded in provenance when it differs from the starter. */
    demandUserId?: string | null
    maxAttempts?: number
    sleepMs?: number
  }): Promise<CapabilityAttemptLoopResult> {
    const maxAttempts =
      input.maxAttempts ??
      maxCapabilityAttemptsForSideEffectLevel(input.context.version.side_effect_level)
    const sleepMs = input.sleepMs ?? this.defaultSleepMs
    const attempts: CapabilityBuildAttemptResult[] = []
    let context = input.context

    for (;;) {
      const result = await this.executeAttempt({
        context,
        rawRequest: input.rawRequest,
        ownerUserId: input.ownerUserId,
        demandUserId: input.demandUserId,
      })
      attempts.push(result)

      if (
        !shouldRetryCapabilityAttempt({
          passed: result.evaluation.passed,
          attemptNumber: context.attempt.attempt_number,
          maxAttempts,
        })
      ) {
        if (!result.evaluation.passed && context.attempt.attempt_number >= maxAttempts) {
          await this.blockAfterMaxAttempts(result)
          result.evaluation.version_status = 'blocked'
          return {
            final_attempt: result,
            attempts,
            status: 'blocked',
            max_attempts: maxAttempts,
            sleep_ms: sleepMs,
            blocked_reason: 'max_attempts_exhausted',
          }
        }

        return {
          final_attempt: result,
          attempts,
          status: result.evaluation.passed ? 'passed' : 'blocked',
          max_attempts: maxAttempts,
          sleep_ms: sleepMs,
          blocked_reason: result.evaluation.passed ? null : 'retry_not_recommended',
        }
      }

      if (sleepMs > 0) {
        await sleep(sleepMs)
      }

      context = await this.createNextAttempt({
        context,
        previousResult: result,
        rawRequest: input.rawRequest,
      })
    }
  }
}

function failedIssueList(result: CapabilityBuildAttemptResult): string[] {
  return [
    ...result.evaluation.evaluations.flatMap((item) => stringArray(item.issues)),
    ...result.taskEvidence.issues,
    ...result.staticAnalysis.issues,
    ...(result.sandbox.error ? [result.sandbox.error] : []),
  ]
}

export const capabilityAttemptLoopService = new CapabilityAttemptLoopService()
