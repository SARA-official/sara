import { agentSessionScope, getProviderAttemptRunIngressDetails, getProviderAttemptRunUsageDetails } from '../../db/repositories/agentSession'
import type { Kysely } from 'kysely'

import type { Database } from '../../config/database'
import type { RuntimeEnvironment } from '../../config/runtimeEnvironment'
import type { ProviderAttemptTerminalStatus, ProviderUsageQuality } from './providerAttempt'

export const PROVIDER_ATTEMPT_CHAIN_ROLLUP_SCHEMA = 'sara.provider-attempt-chain-rollup.v1' as const

export interface EvidenceResearchUsageChain {
  tenantId: string
  evidenceResearchRunId: string
  threadId: string | null
  messageId: string | null
  chatTurnId: string | null
  toolBrokerRunId: string | null
  workPlannerRunId: string | null
  workPlannerNodeIds: string[]
  agentSessionRunIds: string[]
  traceIds: string[]
  provenance: Array<{
    source: 'chat_turn' | 'agent_session_run' | 'tool_broker_run' | 'workplanner_run'
    ingress_environment: RuntimeEnvironment | null
    ingress_release_sha: string | null
    worker_environment: RuntimeEnvironment | null
    worker_release_sha: string | null
  }>
}

export interface ProviderAttemptRollupRow {
  attemptId: string
  logicalRequestId: string
  runId: string | null
  threadId: string | null
  messageId: string | null
  traceId: string | null
  workload: string
  lane: string
  bindingId: string | null
  requestedProvider: string
  resolvedProvider: string
  requestedModel: string
  resolvedModel: string
  terminalStatus: ProviderAttemptTerminalStatus | null
  reportedModel: string | null
  usageQuality: ProviderUsageQuality | null
  inputTokens: number | null
  cachedInputTokens: number | null
  cacheWriteInputTokens: number | null
  outputTokens: number | null
  reasoningTokens: number | null
  totalTokens: number | null
  startedAt: Date
  endedAt: Date | null
}

export interface ProviderAttemptCostRow {
  attemptId: string
  currency: string | null
  amountMicros: string | null
  quality: 'estimated' | 'provider_reported' | 'reconciled' | 'unknown'
  unknownEventCount: number
}

export interface AgentRunCounterRow {
  runId: string
  promptTokens: number
  completionTokens: number
}

export interface ProviderAttemptChainRollupRepository {
  loadChain(tenantId: string, evidenceResearchRunId: string): Promise<EvidenceResearchUsageChain>
  listAttempts(chain: EvidenceResearchUsageChain): Promise<ProviderAttemptRollupRow[]>
  listCosts(tenantId: string, attemptIds: string[]): Promise<ProviderAttemptCostRow[]>
  listAgentRunCounters(tenantId: string, runIds: string[]): Promise<AgentRunCounterRow[]>
}

export interface ProviderAttemptCausalSelectors {
  runIds: string[]
  messageIds: string[]
  jobIds: string[]
  traceIds: string[]
}

export function providerAttemptCausalSelectors(
  chain: EvidenceResearchUsageChain
): ProviderAttemptCausalSelectors {
  return {
    runIds: [
      chain.evidenceResearchRunId,
      chain.toolBrokerRunId,
      chain.workPlannerRunId,
      ...chain.agentSessionRunIds,
    ].filter(isString),
    messageIds: chain.messageId ? [chain.messageId] : [],
    jobIds: [...new Set(chain.workPlannerNodeIds)],
    traceIds: [...new Set(chain.traceIds)],
  }
}

type TokenField =
  | 'inputTokens'
  | 'cachedInputTokens'
  | 'cacheWriteInputTokens'
  | 'outputTokens'
  | 'reasoningTokens'
  | 'totalTokens'

const tokenFields: TokenField[] = [
  'inputTokens',
  'cachedInputTokens',
  'cacheWriteInputTokens',
  'outputTokens',
  'reasoningTokens',
  'totalTokens',
]

export class ProviderAttemptChainRollupService {
  constructor(private readonly repository: ProviderAttemptChainRollupRepository) {}

  async read(input: { tenantId: string; evidenceResearchRunId: string }) {
    const chain = await this.repository.loadChain(input.tenantId, input.evidenceResearchRunId)
    const attempts = await this.repository.listAttempts(chain)
    const [costRows, counters] = await Promise.all([
      this.repository.listCosts(
        input.tenantId,
        attempts.map((attempt) => attempt.attemptId)
      ),
      this.repository.listAgentRunCounters(input.tenantId, chain.agentSessionRunIds),
    ])
    const costsByAttempt = new Map<string, ProviderAttemptCostRow[]>()
    for (const row of costRows) {
      const rows = costsByAttempt.get(row.attemptId) ?? []
      rows.push(row)
      costsByAttempt.set(row.attemptId, rows)
    }

    const projectedAttempts = attempts.map((attempt) => {
      const costs = costsByAttempt.get(attempt.attemptId) ?? []
      const costKnown =
        costs.length > 0 &&
        costs.every(
          (cost) =>
            cost.currency !== null &&
            cost.amountMicros !== null &&
            cost.quality !== 'unknown' &&
            cost.unknownEventCount === 0
        )
      return {
        attempt_id: attempt.attemptId,
        logical_request_id: attempt.logicalRequestId,
        links: {
          run_id: attempt.runId,
          thread_id: attempt.threadId,
          message_id: attempt.messageId,
          trace_id: attempt.traceId,
        },
        workload: attempt.workload,
        lane: attempt.lane,
        binding_id: attempt.bindingId,
        providers: {
          requested: attempt.requestedProvider,
          effective: attempt.resolvedProvider,
          resolved: attempt.resolvedProvider,
          reported: null,
        },
        models: {
          requested: attempt.requestedModel,
          effective: attempt.resolvedModel,
          resolved: attempt.resolvedModel,
          reported: attempt.reportedModel,
          diverged:
            attempt.requestedModel !== attempt.resolvedModel ||
            (attempt.reportedModel !== null && attempt.reportedModel !== attempt.resolvedModel),
        },
        terminal_status: attempt.terminalStatus ?? 'unknown',
        started_at: attempt.startedAt.toISOString(),
        ended_at: attempt.endedAt?.toISOString() ?? null,
        usage: {
          quality: attempt.usageQuality ?? 'unknown',
          known: attempt.usageQuality !== null && attempt.usageQuality !== 'unknown',
          input_tokens: attempt.inputTokens,
          cached_input_tokens: attempt.cachedInputTokens,
          cache_write_input_tokens: attempt.cacheWriteInputTokens,
          output_tokens: attempt.outputTokens,
          reasoning_tokens: attempt.reasoningTokens,
          total_tokens: attempt.totalTokens,
        },
        cost: {
          known: costKnown,
          rows: costs.map((cost) => ({
            currency: cost.currency,
            amount_micros: cost.amountMicros,
            quality: cost.quality,
            unknown_event_count: cost.unknownEventCount,
          })),
        },
      }
    })

    const tokenTotals = Object.fromEntries(
      tokenFields.map((field) => {
        const values = attempts.flatMap((attempt) =>
          attempt.usageQuality !== null &&
          attempt.usageQuality !== 'unknown' &&
          attempt[field] !== null
            ? [attempt[field]]
            : []
        )
        const unknownAttemptCount = attempts.length - values.length
        const knownValue = values.reduce((sum, value) => sum + value, 0)
        return [
          tokenOutputKey(field),
          {
            known_value: knownValue,
            complete_value: unknownAttemptCount === 0 ? knownValue : null,
            known_attempt_count: values.length,
            unknown_attempt_count: unknownAttemptCount,
          },
        ]
      })
    )
    const costTotals = aggregateCosts(
      costRows,
      attempts.map((attempt) => attempt.attemptId)
    )
    const providerInput = attempts.reduce((sum, attempt) => sum + (attempt.inputTokens ?? 0), 0)
    const providerOutput = attempts.reduce((sum, attempt) => sum + (attempt.outputTokens ?? 0), 0)
    const agentPrompt = counters.reduce((sum, row) => sum + row.promptTokens, 0)
    const agentCompletion = counters.reduce((sum, row) => sum + row.completionTokens, 0)
    const providerCounterCoverageComplete = attempts.every(
      (attempt) =>
        attempt.usageQuality !== null &&
        attempt.usageQuality !== 'unknown' &&
        attempt.inputTokens !== null &&
        attempt.outputTokens !== null
    )
    const counterStatus =
      counters.length === 0
        ? 'unknown'
        : !providerCounterCoverageComplete
          ? 'unknown'
          : providerInput !== agentPrompt || providerOutput !== agentCompletion
            ? 'mismatch'
            : 'matched'

    return {
      schema: PROVIDER_ATTEMPT_CHAIN_ROLLUP_SCHEMA,
      chain: {
        evidence_research_run_id: chain.evidenceResearchRunId,
        thread_id: chain.threadId,
        message_id: chain.messageId,
        chat_turn_id: chain.chatTurnId,
        tool_broker_run_id: chain.toolBrokerRunId,
        workplanner_run_id: chain.workPlannerRunId,
        workplanner_node_ids: chain.workPlannerNodeIds,
        agent_session_run_ids: chain.agentSessionRunIds,
      },
      provenance: chain.provenance,
      attempts: projectedAttempts,
      totals: {
        attempt_count: attempts.length,
        terminal_known_count: attempts.filter((attempt) => attempt.terminalStatus !== null).length,
        usage_known_count: attempts.filter(
          (attempt) => attempt.usageQuality !== null && attempt.usageQuality !== 'unknown'
        ).length,
        usage_unknown_count: attempts.filter(
          (attempt) => attempt.usageQuality === null || attempt.usageQuality === 'unknown'
        ).length,
        usage_state:
          attempts.length === 0
            ? 'no_provider_work'
            : attempts.every(
                  (attempt) => attempt.usageQuality !== null && attempt.usageQuality !== 'unknown'
                )
              ? 'known'
              : attempts.some(
                    (attempt) => attempt.usageQuality !== null && attempt.usageQuality !== 'unknown'
                  )
                ? 'partial'
                : 'unknown',
        tokens: tokenTotals,
        costs: costTotals,
      },
      counter_comparison: {
        status: counterStatus,
        provider_input_tokens_known: providerInput,
        provider_output_tokens_known: providerOutput,
        provider_counter_coverage_complete: providerCounterCoverageComplete,
        agent_prompt_tokens: counters.length > 0 ? agentPrompt : null,
        agent_completion_tokens: counters.length > 0 ? agentCompletion : null,
        diagnostic_code:
          counterStatus === 'mismatch' ? 'PROVIDER_USAGE_AGENT_COUNTER_MISMATCH' : null,
      },
    }
  }
}

function tokenOutputKey(field: TokenField): string {
  return field.replace(/[A-Z]/g, (value) => `_${value.toLowerCase()}`)
}

function aggregateCosts(rows: ProviderAttemptCostRow[], attemptIds: string[]) {
  const currencies = new Map<
    string,
    { known: bigint; knownAttempts: Set<string>; unknownAttempts: Set<string> }
  >()
  const rowsByAttempt = new Map<string, ProviderAttemptCostRow[]>()
  for (const row of rows) {
    const attemptRows = rowsByAttempt.get(row.attemptId) ?? []
    attemptRows.push(row)
    rowsByAttempt.set(row.attemptId, attemptRows)
  }
  for (const attemptId of attemptIds) {
    const attemptRows = rowsByAttempt.get(attemptId) ?? []
    if (attemptRows.length === 0) {
      const summary = currencies.get('unknown') ?? {
        known: 0n,
        knownAttempts: new Set<string>(),
        unknownAttempts: new Set<string>(),
      }
      summary.unknownAttempts.add(attemptId)
      currencies.set('unknown', summary)
      continue
    }
    for (const row of attemptRows) {
      const key = row.currency ?? 'unknown'
      const summary = currencies.get(key) ?? {
        known: 0n,
        knownAttempts: new Set<string>(),
        unknownAttempts: new Set<string>(),
      }
      if (
        row.currency &&
        row.amountMicros !== null &&
        row.quality !== 'unknown' &&
        row.unknownEventCount === 0
      ) {
        summary.known += BigInt(row.amountMicros)
        summary.knownAttempts.add(attemptId)
      } else {
        summary.unknownAttempts.add(attemptId)
      }
      currencies.set(key, summary)
    }
  }
  return [...currencies.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([currency, summary]) => ({
      currency: currency === 'unknown' ? null : currency,
      known_amount_micros: summary.known.toString(),
      known_attempt_count: summary.knownAttempts.size,
      unknown_attempt_count: summary.unknownAttempts.size,
    }))
}

export class KyselyProviderAttemptChainRollupRepository implements ProviderAttemptChainRollupRepository {
  constructor(private readonly db: Kysely<Database>) {}

  async loadChain(
    tenantId: string,
    evidenceResearchRunId: string
  ): Promise<EvidenceResearchUsageChain> {
    const evidence = await this.db
      .selectFrom('evidence_research_run')
      .select([
        'id',
        'thread_id',
        'source_message_id',
        'chat_turn_id',
        'tool_broker_run_id',
        'workplanner_run_id',
      ])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', evidenceResearchRunId)
      .executeTakeFirstOrThrow()
    const broker = evidence.tool_broker_run_id
      ? await this.db
          .selectFrom('tool_broker_run')
          .select([
            'id',
            'trace_id',
            'agent_session_run_id',
            'ingress_environment',
            'ingress_release_sha',
            'last_worker_environment',
            'last_worker_release_sha',
          ])
          .where('tenant_id', '=', tenantId)
          .where('id', '=', evidence.tool_broker_run_id)
          .executeTakeFirst()
      : undefined
    const planner = evidence.workplanner_run_id
      ? await this.db
          .selectFrom('workplanner_run')
          .select([
            'id',
            'trace_id',
            'ingress_environment',
            'ingress_release_sha',
            'last_worker_environment',
            'last_worker_release_sha',
          ])
          .where('tenant_id', '=', tenantId)
          .where('id', '=', evidence.workplanner_run_id)
          .executeTakeFirst()
      : undefined
    const chatTurn = evidence.chat_turn_id
      ? await this.db
          .selectFrom('chat_turn')
          .select([
            'active_run_id',
            'ingress_environment',
            'ingress_release_sha',
            'last_worker_environment',
            'last_worker_release_sha',
          ])
          .where('tenant_id', '=', tenantId)
          .where('id', '=', evidence.chat_turn_id)
          .executeTakeFirst()
      : undefined
    const agentSessionRunIds = [
      ...new Set(
        [broker?.agent_session_run_id, chatTurn?.active_run_id].filter((value): value is string =>
          Boolean(value)
        )
      ),
    ]
    const agentRuns =
      agentSessionRunIds.length > 0
        ? await getProviderAttemptRunIngressDetails(agentSessionScope(tenantId, this.db), { runIds: agentSessionRunIds })
        : []
    const workPlannerNodeIds = evidence.workplanner_run_id
      ? (
          await this.db
            .selectFrom('workplanner_node')
            .select('id')
            .where('tenant_id', '=', tenantId)
            .where('run_id', '=', evidence.workplanner_run_id)
            .execute()
        ).map((row) => row.id)
      : []
    const provenance: EvidenceResearchUsageChain['provenance'] = []
    if (chatTurn) provenance.push(provenanceRow('chat_turn', chatTurn))
    if (broker) provenance.push(provenanceRow('tool_broker_run', broker))
    if (planner) provenance.push(provenanceRow('workplanner_run', planner))
    for (const run of agentRuns) provenance.push(provenanceRow('agent_session_run', run))

    return {
      tenantId,
      evidenceResearchRunId,
      threadId: evidence.thread_id,
      messageId: evidence.source_message_id,
      chatTurnId: evidence.chat_turn_id,
      toolBrokerRunId: evidence.tool_broker_run_id,
      workPlannerRunId: evidence.workplanner_run_id,
      workPlannerNodeIds,
      agentSessionRunIds,
      traceIds: [...new Set([broker?.trace_id, planner?.trace_id].filter(isString))],
      provenance,
    }
  }

  async listAttempts(chain: EvidenceResearchUsageChain): Promise<ProviderAttemptRollupRow[]> {
    const selectors = providerAttemptCausalSelectors(chain)
    let query = this.db
      .selectFrom('ai_provider_attempt as attempt')
      .leftJoin('ai_provider_attempt_outcome as outcome', (join) =>
        join
          .onRef('outcome.tenant_id', '=', 'attempt.tenant_id')
          .onRef('outcome.attempt_id', '=', 'attempt.id')
      )
      .select([
        'attempt.id as attempt_id',
        'attempt.logical_request_id',
        'attempt.run_id',
        'attempt.thread_id',
        'attempt.message_id',
        'attempt.trace_id',
        'attempt.workload',
        'attempt.lane',
        'attempt.binding_id',
        'attempt.provider',
        'attempt.resolved_provider',
        'attempt.requested_model',
        'attempt.resolved_model',
        'attempt.started_at',
        'outcome.terminal_status',
        'outcome.reported_model',
        'outcome.usage_quality',
        'outcome.input_tokens',
        'outcome.cached_input_tokens',
        'outcome.cache_write_input_tokens',
        'outcome.output_tokens',
        'outcome.reasoning_tokens',
        'outcome.total_tokens',
        'outcome.ended_at',
      ])
      .where('attempt.tenant_id', '=', chain.tenantId)

    query = query.where((expression) =>
      expression.or([
        expression('attempt.run_id', 'in', selectors.runIds),
        ...(selectors.messageIds.length > 0
          ? [expression('attempt.message_id', 'in', selectors.messageIds)]
          : []),
        ...(selectors.jobIds.length > 0
          ? [expression('attempt.job_id', 'in', selectors.jobIds)]
          : []),
        ...(selectors.traceIds.length > 0
          ? [expression('attempt.trace_id', 'in', selectors.traceIds)]
          : []),
      ])
    )
    const rows = await query.orderBy('attempt.started_at').orderBy('attempt.id').execute()
    return rows.map((row) => ({
      attemptId: row.attempt_id,
      logicalRequestId: row.logical_request_id,
      runId: row.run_id,
      threadId: row.thread_id,
      messageId: row.message_id,
      traceId: row.trace_id,
      workload: row.workload,
      lane: row.lane,
      bindingId: row.binding_id,
      requestedProvider: row.provider,
      resolvedProvider: row.resolved_provider,
      requestedModel: row.requested_model,
      resolvedModel: row.resolved_model,
      terminalStatus: row.terminal_status,
      reportedModel: row.reported_model,
      usageQuality: row.usage_quality,
      inputTokens: row.input_tokens,
      cachedInputTokens: row.cached_input_tokens,
      cacheWriteInputTokens: row.cache_write_input_tokens,
      outputTokens: row.output_tokens,
      reasoningTokens: row.reasoning_tokens,
      totalTokens: row.total_tokens,
      startedAt: row.started_at,
      endedAt: row.ended_at,
    }))
  }

  async listCosts(tenantId: string, attemptIds: string[]): Promise<ProviderAttemptCostRow[]> {
    if (attemptIds.length === 0) return []
    const rows = await this.db
      .selectFrom('ai_usage_cost_projection_v1')
      .select([
        'attempt_id',
        'currency',
        'effective_amount_micros',
        'effective_quality',
        'unknown_event_count',
      ])
      .where('tenant_id', '=', tenantId)
      .where('attempt_id', 'in', attemptIds)
      .execute()
    return rows.map((row) => ({
      attemptId: row.attempt_id,
      currency: row.currency,
      amountMicros: row.effective_amount_micros,
      quality: row.effective_quality,
      unknownEventCount: Number(row.unknown_event_count),
    }))
  }

  async listAgentRunCounters(tenantId: string, runIds: string[]): Promise<AgentRunCounterRow[]> {
    if (runIds.length === 0) return []
    const rows = await getProviderAttemptRunUsageDetails(agentSessionScope(tenantId, this.db), { runIds: runIds })
    return rows.map((row) => ({
      runId: row.id,
      promptTokens: row.cumulative_prompt_tokens,
      completionTokens: row.cumulative_completion_tokens,
    }))
  }
}

function isString(value: string | null | undefined): value is string {
  return Boolean(value)
}

function provenanceRow(
  source: EvidenceResearchUsageChain['provenance'][number]['source'],
  row: {
    ingress_environment: RuntimeEnvironment | null
    ingress_release_sha: string | null
    last_worker_environment: RuntimeEnvironment | null
    last_worker_release_sha: string | null
  }
): EvidenceResearchUsageChain['provenance'][number] {
  return {
    source,
    ingress_environment: row.ingress_environment,
    ingress_release_sha: row.ingress_release_sha,
    worker_environment: row.last_worker_environment,
    worker_release_sha: row.last_worker_release_sha,
  }
}
