import { createHash, randomUUID } from 'node:crypto'
import type { Kysely } from 'kysely'
import { getDatabase, type MailboxIdentityRole } from '../config/database'
import { redactSensitiveErrorMessage } from '../services/logging/SensitiveLogRedaction'
import {
  OpportunityResearchService,
  type OpportunityResearchProfile,
  type OpportunityResearchBudgetProfile,
  type OpportunityResearchResult,
  MISSED_UNANSWERED_INBOUND_REQUESTS_PROFILE,
} from '../services/retrieval/OpportunityResearchService'
import { requireEmailMailboxOwner } from '../services/retrieval/EmailRetrievalGatewayService'
import {
  ToolBrokerRolloutService,
  toToolBrokerRolloutPolicyEvidence,
} from './rollout/ToolBrokerRolloutService'
import { ToolBrokerError } from './errors/ToolBrokerError'
import { hashCapabilityGraphValue } from './capabilities/CapabilityGraphContracts'
import { ToolBrokerRunService } from './ToolBrokerRunService'
import {
  buildToolBrokerSourceSetAuthorization,
  parseToolBrokerSourceSetAuthorization,
  type ToolBrokerEmailSourceScope,
  type ToolBrokerSourceSetAuthorization,
} from './ToolBrokerStoredSourceAuthorization'
import { toolBrokerRereadNotice } from './ToolBrokerFreshReplay'

export const OPPORTUNITY_RESEARCH_CAPABILITY_ID = 'opportunity.research'
export const OPPORTUNITY_RESEARCH_CAPABILITY_VERSION = '1.0.0'
export const OPPORTUNITY_RESEARCH_ADAPTER_ID = 'sara.email.opportunity_research'
export const OPPORTUNITY_RESEARCH_ADAPTER_VERSION = '1.0.0'
export const OPPORTUNITY_RESEARCH_NORMALIZED_SCHEMA_VERSION =
  'sara.toolbroker.opportunity-candidate-set.v2'

type ToolBrokerRereadNotice = ReturnType<typeof toolBrokerRereadNotice>

class StoredOpportunityReplayUnavailable extends Error {
  constructor(readonly runId: string) {
    super('Stored opportunity replay could not be authorized.')
  }
}

function freshOpportunityKey(runId: string): string {
  return `toolbroker:fresh:${createHash('sha256')
    .update(`opportunity\u0000${runId}\u0000${randomUUID()}`)
    .digest('hex')}`
}

export interface ExecuteOpportunityResearchInput {
  tenantId: string
  requestedBy?: string | null
  agentSessionId?: string | null
  agentSessionRunId?: string | null
  idempotencyKey?: string | null
  surface?: 'chat' | 'task' | 'chore' | 'api' | 'worker'
  profile?: OpportunityResearchProfile
  researchGoal?: string
  budgetProfile?: OpportunityResearchBudgetProfile
  startOffset?: number
  queryTerms?: string[]
  dateRange?: { from?: string; to?: string }
  mailboxRoles?: MailboxIdentityRole[]
  candidateLimit?: number
  resultLimit?: number
  shouldCancel?: () => Promise<boolean>
  onProgress?: (event: { progressKey: string; label: string }) => Promise<void> | void
}

interface DurableOpportunityCandidate {
  ref: string
  object_ref: string | null
  thread_ref: string | null
  reasons: string[]
  evidence_refs: string[]
}

export interface DurableOpportunityResearchResult {
  schema: typeof OPPORTUNITY_RESEARCH_NORMALIZED_SCHEMA_VERSION
  status: OpportunityResearchResult['status']
  capability: OpportunityResearchResult['capability']
  source_policy: OpportunityResearchResult['source_policy']
  decision_boundary: OpportunityResearchResult['decision_boundary']
  candidate_groups: Record<string, DurableOpportunityCandidate[]>
  counts: OpportunityResearchResult['counts']
  coverage: OpportunityResearchResult['coverage']
  limitations: string[]
  recommended_next_actions: OpportunityResearchResult['recommended_next_actions']
  fresh_reexecution?: ToolBrokerRereadNotice
}

export interface ExecuteOpportunityResearchOutput {
  broker_run_id: string
  trace_id: string
  capability: {
    id: typeof OPPORTUNITY_RESEARCH_CAPABILITY_ID
    version: typeof OPPORTUNITY_RESEARCH_CAPABILITY_VERSION
    adapter_id: typeof OPPORTUNITY_RESEARCH_ADAPTER_ID
    adapter_version: typeof OPPORTUNITY_RESEARCH_ADAPTER_VERSION
  }
  result: OpportunityResearchResult | DurableOpportunityResearchResult
  replayed_from_durable_candidate_set: boolean
  fresh_reexecution?: ToolBrokerRereadNotice
}

interface OpportunityResearchSourcePort {
  captureSourceAuthorization(input: {
    tenantId: string
    requestedBy?: string | null
  }): Promise<ToolBrokerEmailSourceScope>
  authorizeSourceAuthorization(input: {
    tenantId: string
    sourceAuthorization: ToolBrokerEmailSourceScope
  }): Promise<boolean>
  research(
    input: Parameters<OpportunityResearchService['research']>[0] & {
      sourceAuthorization: ToolBrokerEmailSourceScope
    }
  ): Promise<OpportunityResearchResult>
}

function idempotencyKey(input: ExecuteOpportunityResearchInput): string {
  if (input.idempotencyKey?.trim()) return input.idempotencyKey.trim()
  const stable = JSON.stringify({
    session_run_id: input.agentSessionRunId ?? randomUUID(),
    capability: OPPORTUNITY_RESEARCH_CAPABILITY_ID,
    profile: input.profile ?? MISSED_UNANSWERED_INBOUND_REQUESTS_PROFILE,
    research_goal: input.researchGoal ?? null,
    budget_profile: input.budgetProfile ?? 'balanced',
    start_offset: input.startOffset ?? 0,
    query_terms: input.queryTerms ?? [],
    date_range: input.dateRange ?? null,
    mailbox_roles: input.mailboxRoles ?? ['business'],
    candidate_limit: input.candidateLimit ?? null,
    result_limit: input.resultLimit ?? null,
  })
  return `toolbroker:${createHash('sha256').update(stable).digest('hex')}`
}

function opportunityResearchIntent(
  input: ExecuteOpportunityResearchInput
): Record<string, unknown> {
  return {
    profile: input.profile ?? MISSED_UNANSWERED_INBOUND_REQUESTS_PROFILE,
    research_goal: input.researchGoal ?? null,
    budget_profile: input.budgetProfile ?? 'balanced',
    start_offset: input.startOffset ?? 0,
    query_terms: input.queryTerms ?? [],
    date_range: input.dateRange ?? null,
    mailbox_roles: input.mailboxRoles ?? ['business'],
    candidate_limit: input.candidateLimit ?? null,
    result_limit: input.resultLimit ?? null,
  }
}

function durableResult(
  result: OpportunityResearchResult,
  rereadNotice?: ToolBrokerRereadNotice
): DurableOpportunityResearchResult {
  const groups = Object.fromEntries(
    Object.entries(result.candidate_groups).map(([group, candidates]) => [
      group,
      candidates.map((candidate) => ({
        ref: candidate.ref,
        object_ref: candidate.object_ref,
        thread_ref: candidate.thread_ref,
        reasons: candidate.reasons,
        evidence_refs: candidate.evidence_refs,
      })),
    ])
  ) as Record<string, DurableOpportunityCandidate[]>

  return {
    schema: OPPORTUNITY_RESEARCH_NORMALIZED_SCHEMA_VERSION,
    status: result.status,
    capability: result.capability,
    source_policy: result.source_policy,
    decision_boundary: result.decision_boundary,
    candidate_groups: groups,
    counts: result.counts,
    coverage: result.coverage,
    limitations: result.limitations,
    recommended_next_actions: result.recommended_next_actions,
    ...(rereadNotice ? { fresh_reexecution: rereadNotice } : {}),
  }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function parseRereadNotice(value: unknown): ToolBrokerRereadNotice | undefined {
  const candidate = record(value)
  if (typeof candidate.re_read_at !== 'string' || candidate.stored_result_reused !== false) {
    return undefined
  }
  try {
    const expected = toolBrokerRereadNotice(candidate.re_read_at)
    return candidate.message === expected.message ? expected : undefined
  } catch {
    return undefined
  }
}

function opportunityRunBindingMatches(input: {
  run: Record<string, any>
  requestedBy: string | null
  agentSessionRunId: string | null
  intent: Record<string, unknown>
}): boolean {
  return (
    (input.run.requested_by ?? null) === input.requestedBy &&
    (input.requestedBy !== null ||
      (input.run.agent_session_run_id ?? null) === input.agentSessionRunId) &&
    input.requestedBy !== null &&
    input.run.capability_id === OPPORTUNITY_RESEARCH_CAPABILITY_ID &&
    input.run.capability_version === OPPORTUNITY_RESEARCH_CAPABILITY_VERSION &&
    input.run.adapter_key === OPPORTUNITY_RESEARCH_ADAPTER_ID &&
    input.run.adapter_version === OPPORTUNITY_RESEARCH_ADAPTER_VERSION &&
    input.run.normalized_schema_version === OPPORTUNITY_RESEARCH_NORMALIZED_SCHEMA_VERSION &&
    hashCapabilityGraphValue(input.run.intent_json) === hashCapabilityGraphValue(input.intent)
  )
}

function errorPayload(error: unknown): Record<string, unknown> {
  if (error instanceof ToolBrokerError) return error.toJSON()
  const source = error instanceof Error ? error : new Error(String(error))
  return {
    code: 'OPPORTUNITY_RESEARCH_FAILED',
    message: redactSensitiveErrorMessage(source),
    retryable: true,
  }
}

function persistedSourceAuthorization(run: unknown): ToolBrokerSourceSetAuthorization | null {
  const snapshot =
    run && typeof run === 'object' && !Array.isArray(run)
      ? (run as Record<string, unknown>).execution_snapshot_json
      : null
  const source =
    snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot)
      ? (snapshot as Record<string, unknown>).source_authorization
      : null
  const parsed = parseToolBrokerSourceSetAuthorization(source)
  return parsed && parsed.email_scopes.length === 1 && parsed.connector_targets.length === 0
    ? parsed
    : null
}

/**
 * Records one semantic opportunity-research attempt in the Broker ledger.
 * The run stores only opaque candidate/source references, coverage, and
 * reasoning boundaries. Subject/sender previews are returned only for the
 * active tool call and are never persisted by this wrapper.
 */
export class OpportunityResearchBrokerService {
  constructor(
    db: Kysely<any> = getDatabase() as any,
    private readonly researchService: OpportunityResearchSourcePort = new OpportunityResearchService() as unknown as OpportunityResearchSourcePort,
    private readonly runs: ToolBrokerRunService = new ToolBrokerRunService(db),
    private readonly rollout: Pick<
      ToolBrokerRolloutService,
      'assertExecutionAllowed'
    > = new ToolBrokerRolloutService(db)
  ) {}

  async research(
    input: ExecuteOpportunityResearchInput
  ): Promise<ExecuteOpportunityResearchOutput> {
    try {
      return await this.researchOnce(input)
    } catch (error) {
      if (!(error instanceof StoredOpportunityReplayUnavailable)) throw error
      const rereadStartedAt = new Date().toISOString()
      try {
        return await this.researchOnce(
          { ...input, idempotencyKey: freshOpportunityKey(error.runId) },
          rereadStartedAt
        )
      } catch (freshError) {
        if (!(freshError instanceof StoredOpportunityReplayUnavailable)) throw freshError
      }
    }
    throw new ToolBrokerError({
      code: 'RESOURCE_UNAVAILABLE',
      message: 'The durable fresh opportunity-research result is no longer replayable.',
      retryable: false,
      entity: 'email',
    })
  }

  private async researchOnce(
    input: ExecuteOpportunityResearchInput,
    rereadStartedAt?: string
  ): Promise<ExecuteOpportunityResearchOutput> {
    const effectiveRollout = await this.rollout.assertExecutionAllowed(
      input.tenantId,
      OPPORTUNITY_RESEARCH_CAPABILITY_ID,
      OPPORTUNITY_RESEARCH_CAPABILITY_VERSION
    )
    // The research reads the requester's own mailboxes. Refused before a run row exists, so a
    // request without one never becomes a failed run that looks like a research outcome.
    try {
      requireEmailMailboxOwner(input.requestedBy)
    } catch {
      throw new ToolBrokerError({
        code: 'INVALID_EXECUTION_CONTEXT',
        message: "Opportunity research requires the requesting user's mailbox scope.",
        retryable: false,
      })
    }
    const intent = opportunityResearchIntent(input)
    const createRunInput: Parameters<ToolBrokerRunService['create']>[0] = {
      tenantId: input.tenantId,
      requestedBy: input.requestedBy ?? null,
      agentSessionId: input.agentSessionId ?? null,
      agentSessionRunId: input.agentSessionRunId ?? null,
      idempotencyKey: idempotencyKey(input),
      surface: input.surface ?? 'chat',
      capabilityId: OPPORTUNITY_RESEARCH_CAPABILITY_ID,
      capabilityVersion: OPPORTUNITY_RESEARCH_CAPABILITY_VERSION,
      adapterKey: OPPORTUNITY_RESEARCH_ADAPTER_ID,
      adapterVersion: OPPORTUNITY_RESEARCH_ADAPTER_VERSION,
      normalizedSchemaVersion: OPPORTUNITY_RESEARCH_NORMALIZED_SCHEMA_VERSION,
      intent,
      plan: {
        strategy: 'adaptive_indexed_retrieval_plus_exact_semantic_review',
        raw_source_inspected: true,
        semantic_business_verdict_produced: true,
        ...(rereadStartedAt ? { fresh_reexecution_started_at: rereadStartedAt } : {}),
      },
      policyDecision: {
        decision: 'read_allowed',
        mutation_allowed: false,
        rollout: toToolBrokerRolloutPolicyEvidence(effectiveRollout),
      },
    }
    const created = await this.runs.createOrReplay(createRunInput)
    const run = created.run

    if (
      !created.fresh &&
      !opportunityRunBindingMatches({
        run,
        requestedBy: input.requestedBy ?? null,
        agentSessionRunId: input.agentSessionRunId ?? null,
        intent,
      })
    ) {
      throw new ToolBrokerError({
        code: 'RESOURCE_UNAVAILABLE',
        message:
          'The persisted opportunity-research result is not available in this execution context.',
        retryable: false,
        entity: 'email',
      })
    }

    if (!created.fresh && run.status === 'created') {
      throw new ToolBrokerError({
        code: 'RUN_ALREADY_ACTIVE',
        message: 'Fresh opportunity research is being initialized.',
        retryable: true,
        entity: 'email',
        safe_details: { broker_run_id: run.id, status: run.status },
      })
    }

    if ((run.requested_by ?? null) !== (input.requestedBy ?? null)) {
      throw new ToolBrokerError({
        code: 'RESOURCE_UNAVAILABLE',
        message:
          'The persisted opportunity-research result is not available in this execution context.',
        retryable: false,
        entity: 'email',
      })
    }
    if (run.status === 'completed' || run.status === 'partial') {
      if (!run.result_json) {
        throw new StoredOpportunityReplayUnavailable(run.id)
      }
      const sourceAuthorization = persistedSourceAuthorization(run)
      if (
        !sourceAuthorization ||
        !(await this.researchService
          .authorizeSourceAuthorization({
            tenantId: input.tenantId,
            sourceAuthorization: sourceAuthorization.email_scopes[0]!,
          })
          .catch(() => false))
      ) {
        throw new StoredOpportunityReplayUnavailable(run.id)
      }
      const persistedResultRequest = {
        tenantId: input.tenantId,
        runId: run.id,
        requestedBy: input.requestedBy ?? null,
        serverRunLineage: input.agentSessionRunId
          ? ({ kind: 'agent_session_run', runId: input.agentSessionRunId } as const)
          : null,
        binding: {
          capability_id: OPPORTUNITY_RESEARCH_CAPABILITY_ID,
          capability_version: OPPORTUNITY_RESEARCH_CAPABILITY_VERSION,
          adapter_key: OPPORTUNITY_RESEARCH_ADAPTER_ID,
          adapter_version: OPPORTUNITY_RESEARCH_ADAPTER_VERSION,
          normalized_schema_version: OPPORTUNITY_RESEARCH_NORMALIZED_SCHEMA_VERSION,
          intent,
        },
        authorizeBeforeBackingRead: async (stored: unknown) => {
          const parsed = parseToolBrokerSourceSetAuthorization(stored)
          if (
            !parsed ||
            parsed.email_scopes.length !== 1 ||
            parsed.connector_targets.length !== 0
          ) {
            return false
          }
          return this.researchService.authorizeSourceAuthorization({
            tenantId: input.tenantId,
            sourceAuthorization: parsed.email_scopes[0]!,
          })
        },
      }
      const resolved = await this.runs.resolvePersistedResult(persistedResultRequest)
      if (!resolved || typeof resolved !== 'object' || Array.isArray(resolved)) {
        throw new StoredOpportunityReplayUnavailable(run.id)
      }
      const durable = resolved as DurableOpportunityResearchResult
      const storedRereadNotice =
        parseRereadNotice(durable.fresh_reexecution) ??
        parseRereadNotice(record(run.plan_json).fresh_reexecution)
      return {
        broker_run_id: run.id,
        trace_id: run.trace_id,
        capability: this.capability(),
        result: durable,
        replayed_from_durable_candidate_set: true,
        ...(storedRereadNotice ? { fresh_reexecution: storedRereadNotice } : {}),
      }
    }
    if (run.status !== 'created') {
      throw new ToolBrokerError({
        code:
          run.status === 'failed' || run.status === 'cancelled' || run.status === 'timed_out'
            ? 'PRIOR_RUN_TERMINAL'
            : 'RUN_ALREADY_ACTIVE',
        message:
          run.status === 'failed' || run.status === 'cancelled' || run.status === 'timed_out'
            ? `The idempotent opportunity research attempt already ended with status ${run.status}.`
            : 'The same opportunity research request is already running.',
        retryable: run.status !== 'failed',
        entity: 'email',
        safe_details: { broker_run_id: run.id, status: run.status },
      })
    }

    try {
      await this.runs.transition({
        tenantId: input.tenantId,
        runId: run.id,
        from: ['created'],
        to: 'planning',
        statusMessage: 'Resolving the email research scope.',
      })
      await this.reportProgress(
        input,
        run.id,
        'opportunity.scope.resolving',
        'Resolving business mailbox scope and owned reply identities.',
        { profile: input.profile ?? MISSED_UNANSWERED_INBOUND_REQUESTS_PROFILE }
      )

      if (await this.shouldCancel(input, run.id)) {
        throw new ToolBrokerError({
          code: 'CANCELLED',
          message: 'Opportunity research was cancelled before candidate retrieval.',
          entity: 'email',
        })
      }

      const capturedSourceAuthorization = await this.researchService.captureSourceAuthorization({
        tenantId: input.tenantId,
        requestedBy: input.requestedBy,
      })
      const capturedSourceSet = buildToolBrokerSourceSetAuthorization({
        emailScopes: [capturedSourceAuthorization],
      })

      await this.runs.transition({
        tenantId: input.tenantId,
        runId: run.id,
        from: ['planning'],
        to: 'executing',
        statusMessage: 'Loading prepared email coverage and candidate metadata.',
      })
      await this.reportProgress(
        input,
        run.id,
        'opportunity.signals.loading',
        'Loading email trust, reply coverage, and semantic hints.',
        {}
      )
      await this.reportProgress(
        input,
        run.id,
        'opportunity.candidates.narrowing',
        'Finding inbound request candidates through adaptive indexed pages.',
        {}
      )

      await this.rollout.assertExecutionAllowed(
        input.tenantId,
        OPPORTUNITY_RESEARCH_CAPABILITY_ID,
        OPPORTUNITY_RESEARCH_CAPABILITY_VERSION
      )
      const result = await this.researchService.research({
        tenantId: input.tenantId,
        profile: input.profile,
        researchGoal: input.researchGoal,
        requestedBy: input.requestedBy,
        // The broker run is the genuine job identity for every model-backed stage below it.
        researchRunId: run.id,
        budgetProfile: input.budgetProfile,
        startOffset: input.startOffset,
        queryTerms: input.queryTerms,
        dateRange: input.dateRange,
        mailboxRoles: input.mailboxRoles,
        candidateLimit: input.candidateLimit,
        resultLimit: input.resultLimit,
        sourceAuthorization: capturedSourceAuthorization,
        shouldCancel: async () => this.shouldCancel(input, run.id),
        onProgress: async (event) =>
          this.reportProgress(input, run.id, event.progressKey, event.label, {}),
      })

      await this.rollout.assertExecutionAllowed(
        input.tenantId,
        OPPORTUNITY_RESEARCH_CAPABILITY_ID,
        OPPORTUNITY_RESEARCH_CAPABILITY_VERSION
      )

      if (await this.shouldCancel(input, run.id)) {
        throw new ToolBrokerError({
          code: 'CANCELLED',
          message: 'Opportunity research was cancelled while preparing candidates.',
          entity: 'email',
        })
      }

      await this.reportProgress(
        input,
        run.id,
        'opportunity.candidates.grouping',
        'Preparing semantically reviewed opportunity candidates and coverage.',
        {
          qualified_count: result.counts.qualified_candidates,
          demoted_count: result.counts.demoted,
          excluded_count: result.counts.excluded,
          unknown_count: result.counts.unknown,
        }
      )

      const completedRereadNotice = rereadStartedAt
        ? toolBrokerRereadNotice(new Date().toISOString())
        : undefined
      const persisted = durableResult(result, completedRereadNotice)
      const output: ExecuteOpportunityResearchOutput = {
        broker_run_id: run.id,
        trace_id: run.trace_id,
        capability: this.capability(),
        result,
        replayed_from_durable_candidate_set: false,
        ...(completedRereadNotice ? { fresh_reexecution: completedRereadNotice } : {}),
      }
      const terminalStatus = result.status === 'partial' ? 'partial' : 'completed'
      const terminalTransition: Parameters<ToolBrokerRunService['transition']>[0] = {
        tenantId: input.tenantId,
        runId: run.id,
        from: ['executing'],
        to: terminalStatus,
        statusMessage:
          terminalStatus === 'partial'
            ? 'Opportunity research completed with explicit coverage limits.'
            : 'Opportunity research completed with exact semantic review.',
        result: persisted as unknown as Record<string, unknown>,
        coverage: result.coverage as unknown as Record<string, unknown>,
        metrics: {
          candidate_count: result.retrieval.candidates_screened,
          qualified_count: result.counts.qualified_candidates,
          screened_count: result.retrieval.candidates_screened,
          demoted_count: result.counts.demoted,
          excluded_count: result.counts.excluded,
          unknown_count: result.counts.unknown,
        },
        sourceAuthorization: capturedSourceSet,
      }
      // Research may outlive a mailbox grant. Revalidate the exact captured scope after all
      // model work and immediately before publishing the first-run result to the durable run.
      if (
        !(await this.researchService
          .authorizeSourceAuthorization({
            tenantId: input.tenantId,
            sourceAuthorization: capturedSourceAuthorization,
          })
          .catch(() => false))
      ) {
        throw new ToolBrokerError({
          code: 'RESOURCE_UNAVAILABLE',
          message:
            'The opportunity-research source is no longer available in this execution context.',
          retryable: false,
          entity: 'email',
        })
      }
      await this.runs.transition(terminalTransition)
      await this.appendEventBestEffort({
        tenantId: input.tenantId,
        runId: run.id,
        category: 'terminal',
        eventType: 'opportunity.research.completed',
        phase: 'completed',
        status: result.status,
        safeDetail: {
          qualified_count: result.counts.qualified_candidates,
          screened_count: result.retrieval.candidates_screened,
          demoted_count: result.counts.demoted,
          excluded_count: result.counts.excluded,
          unknown_count: result.counts.unknown,
        },
        coverage: result.coverage as unknown as Record<string, unknown>,
      })
      return output
    } catch (error) {
      const cancelled =
        (error instanceof ToolBrokerError && error.code === 'CANCELLED') ||
        (error instanceof Error && error.name === 'AbortError')
      const payload = errorPayload(error)
      await this.finalizeFailure({
        tenantId: input.tenantId,
        runId: run.id,
        cancelled,
        payload,
      })
      throw error
    }
  }

  private capability(): ExecuteOpportunityResearchOutput['capability'] {
    return {
      id: OPPORTUNITY_RESEARCH_CAPABILITY_ID,
      version: OPPORTUNITY_RESEARCH_CAPABILITY_VERSION,
      adapter_id: OPPORTUNITY_RESEARCH_ADAPTER_ID,
      adapter_version: OPPORTUNITY_RESEARCH_ADAPTER_VERSION,
    }
  }

  private async shouldCancel(
    input: ExecuteOpportunityResearchInput,
    runId: string
  ): Promise<boolean> {
    if (await this.runs.isCancellationRequested(input.tenantId, runId)) return true
    return input.shouldCancel ? input.shouldCancel() : false
  }

  private async reportProgress(
    input: ExecuteOpportunityResearchInput,
    runId: string,
    eventType: string,
    label: string,
    safeDetail: Record<string, unknown>
  ): Promise<void> {
    await this.appendEventBestEffort({
      tenantId: input.tenantId,
      runId,
      category: 'semantic_progress',
      eventType,
      phase: 'executing',
      status: 'running',
      safeDetail,
    })
    try {
      await input.onProgress?.({ progressKey: `tool_broker:${runId}:${eventType}`, label })
    } catch {
      // UI progress delivery must never turn a recoverable read into a failed candidate set.
    }
  }

  private async appendEventBestEffort(
    input: Parameters<ToolBrokerRunService['appendEvent']>[0]
  ): Promise<void> {
    try {
      await this.runs.appendEvent(input)
    } catch {
      // Broker telemetry cannot invalidate an otherwise safe read result.
    }
  }

  private async finalizeFailure(input: {
    tenantId: string
    runId: string
    cancelled: boolean
    payload: Record<string, unknown>
  }): Promise<void> {
    const status = input.cancelled ? 'cancelled' : 'failed'
    try {
      await this.runs.transition({
        tenantId: input.tenantId,
        runId: input.runId,
        from: ['created', 'planning', 'executing', 'cancel_requested'],
        to: status,
        statusMessage: input.cancelled
          ? 'Opportunity research was cancelled.'
          : 'Opportunity research failed.',
        error: input.payload,
      })
    } catch {
      // Preserve the original error if terminal telemetry is unavailable.
    }
    await this.appendEventBestEffort({
      tenantId: input.tenantId,
      runId: input.runId,
      category: 'terminal',
      eventType: input.cancelled ? 'opportunity.research.cancelled' : 'opportunity.research.failed',
      phase: status,
      status,
      safeDetail: input.payload,
    })
  }
}
