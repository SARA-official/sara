import type { Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { ConcurrentWrites } from './ConcurrentWrites'
import { redactProviderErrorMessage } from './providerErrorMessage'

export const PROVIDER_USAGE_PARSER_VERSION = 'provider-usage-v2'
export const MAX_RAW_PROVIDER_USAGE_BYTES = 8 * 1024

export type ProviderUsageQuality = 'provider_reported' | 'estimated' | 'unknown'
export type ProviderAttemptTerminalStatus =
  | 'succeeded'
  | 'failed'
  | 'timed_out'
  | 'cancelled'
  | 'unknown'

export type ProviderRoute = 'token_plan' | 'typesafe' | 'direct'

/**
 * Route by provider name alone. A credential named `qwen` can point at the Token Plan, so callers that
 * know the address use `classifyAttemptRoute` or `configuredProviderRoute` in `providerRoute.ts`.
 */
export function classifyProviderRoute(resolvedProvider: string | null | undefined): ProviderRoute {
  const provider = typeof resolvedProvider === 'string' ? resolvedProvider.trim().toLowerCase() : ''
  if (provider === 'tokenplan') return 'token_plan'
  if (provider === 'typesafe') return 'typesafe'
  return 'direct'
}

/** Anthropic reports cache reads and writes outside the input counter. */
export function providerInputExcludesCache(provider: string, protocol: string): boolean {
  return provider === 'anthropic' || protocol.toLowerCase().includes('anthropic')
}

export interface NormalizedProviderUsage {
  inputTokens?: number
  cachedInputTokens?: number
  cacheWriteInputTokens?: number
  outputTokens?: number
  reasoningTokens?: number
  totalTokens?: number
  audioInputTokens?: number
  audioOutputTokens?: number
  otherUnits?: Record<string, number>
}

export interface ParsedProviderUsage {
  normalized: NormalizedProviderUsage
  quality: ProviderUsageQuality
  raw: Record<string, unknown> | null
  parserVersion: string
}

export interface ProviderAttemptStart {
  attemptId: string
  idempotencyKey: string
  tenantId: string
  actorKind: 'user' | 'service' | 'system'
  actorUserId?: string | null
  servicePrincipal?: string | null
  logicalRequestId: string
  traceId?: string | null
  runId?: string | null
  /** The run requested this work but does not execute it or own its lifetime. */
  runAttributionOnly?: boolean
  threadId?: string | null
  jobId?: string | null
  messageId?: string | null
  batchItemId?: string | null
  toolRound?: number | null
  retryNumber: number
  parentAttemptId?: string | null
  workload: string
  runtimeKey: string
  lane: string
  agentId?: string | null
  hatId?: string | null
  profileId?: string | null
  bindingId?: string | null
  provider: string
  resolvedProvider: string
  requestedModel: string
  resolvedModel: string
  credentialId?: string | null
  protocol: string
  endpointFingerprint: string
  streamRequested: boolean
  requestMaxOutputTokens?: number | null
  startedAt: Date
  deadlineAt?: Date | null
}

export interface ProviderAttemptOutcome {
  attemptId: string
  tenantId: string
  terminalStatus: ProviderAttemptTerminalStatus
  endedAt: Date
  latencyMs: number
  firstChunkMs?: number
  streamCompleted?: boolean | null
  httpStatus?: number | null
  providerRequestId?: string | null
  reportedModel?: string | null
  usage?: NormalizedProviderUsage
  usageQuality?: ProviderUsageQuality
  rawProviderUsage?: Record<string, unknown> | null
  usageParserVersion?: string
  providerErrorType?: string | null
  providerErrorCode?: string | null
  providerErrorMessage?: string | null
  errorClass?: string | null
  errorCode?: string | null
}

/** Mandatory ledger boundary. A start-write error must propagate before provider egress. */
export interface ProviderAttemptLedger {
  start(
    input: ProviderAttemptStart
  ): Promise<{ attemptId: string; duplicate: boolean; startedAt?: Date }>
  finish(input: ProviderAttemptOutcome): Promise<{ duplicate: boolean }>
}

export interface MissingProviderAttempt {
  attemptId: string
  tenantId: string
  logicalRequestId: string
  provider: string
  resolvedModel: string
  startedAt: Date
}

const RAW_USAGE_KEYS = new Set([
  'accepted_prediction_tokens',
  'audio_tokens',
  'cache_creation',
  'cache_creation_input_tokens',
  'cache_read_input_tokens',
  'cached_tokens',
  'completion_tokens',
  'completion_tokens_details',
  'cost',
  'currency',
  'ephemeral_1h_input_tokens',
  'ephemeral_5m_input_tokens',
  'finish_reason',
  'input_audio_tokens',
  'input_tokens',
  'input_tokens_details',
  'num_requests',
  'output_audio_tokens',
  'output_tokens',
  'output_tokens_details',
  'prompt_tokens',
  'prompt_cache_hit_tokens',
  'prompt_cache_miss_tokens',
  'prompt_tokens_details',
  'reasoning_tokens',
  'rejected_prediction_tokens',
  'service_tier',
  'stop_reason',
  'total_tokens',
  'truncated',
  'web_search_requests',
])
const SENSITIVE_TOKEN_PATTERN =
  /(?:^|[-_.:/])(api[-_]?key|authorization|bearer|password|secret|sk|token)(?:[-_.:/]|$)/i

function finiteNonNegativeNumber(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined
  if (value > Number.MAX_SAFE_INTEGER) return undefined
  return value
}

function usageNumber(root: Record<string, unknown>, paths: string[][]): number | undefined {
  for (const path of paths) {
    let current: unknown = root
    for (const segment of path) {
      if (!current || typeof current !== 'object' || Array.isArray(current)) {
        current = undefined
        break
      }
      current = (current as Record<string, unknown>)[segment]
    }
    const value = finiteNonNegativeNumber(current)
    if (value !== undefined) return value
  }
  return undefined
}

function sanitizeUsageNode(value: unknown, depth: number, budget: { entries: number }): unknown {
  if (budget.entries >= 64 || depth > 4) return undefined
  const numeric = finiteNonNegativeNumber(value)
  if (numeric !== undefined) {
    budget.entries += 1
    return numeric
  }
  if (typeof value === 'boolean') {
    budget.entries += 1
    return value
  }
  if (typeof value === 'string') {
    if (!/^[A-Za-z0-9._:/-]{1,64}$/.test(value)) return undefined
    if (SENSITIVE_TOKEN_PATTERN.test(value)) return undefined
    budget.entries += 1
    return value
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined

  const result: Record<string, unknown> = {}
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    if (!RAW_USAGE_KEYS.has(key) || budget.entries >= 64) continue
    const sanitized = sanitizeUsageNode((value as Record<string, unknown>)[key], depth + 1, budget)
    if (sanitized !== undefined) result[key] = sanitized
  }
  return result
}

/** Whitelists usage units and bounded terminal reasons; content, URLs, and secrets are discarded. */
export function sanitizeRawProviderUsage(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const sanitized = sanitizeUsageNode(value, 0, { entries: 0 })
  if (!sanitized || typeof sanitized !== 'object' || Array.isArray(sanitized)) return null
  const result = sanitized as Record<string, unknown>
  if (Object.keys(result).length === 0) return null
  if (Buffer.byteLength(JSON.stringify(result), 'utf8') > MAX_RAW_PROVIDER_USAGE_BYTES) {
    return { truncated: true }
  }
  return result
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

export function parseProviderUsage(payload: unknown): ParsedProviderUsage {
  const root = asRecord(payload)
  const usage = asRecord(root?.usage)
  const choices = Array.isArray(root?.choices) ? root.choices : []
  const firstChoice = asRecord(choices[0])
  const delta = asRecord(root?.delta)
  const message = asRecord(root?.message)
  const finishReason = safeProviderIdentifier(firstChoice?.finish_reason ?? root?.finish_reason, 64)
  const stopReason = safeProviderIdentifier(
    root?.stop_reason ?? delta?.stop_reason ?? message?.stop_reason,
    64
  )
  const raw = sanitizeRawProviderUsage({
    ...(usage ?? {}),
    ...(finishReason ? { finish_reason: finishReason } : {}),
    ...(stopReason ? { stop_reason: stopReason } : {}),
  })
  if (!usage) {
    return {
      normalized: {},
      quality: 'unknown',
      raw,
      parserVersion: PROVIDER_USAGE_PARSER_VERSION,
    }
  }

  const inputTokens = usageNumber(usage, [['input_tokens'], ['prompt_tokens']])
  const cachedInputTokens = usageNumber(usage, [
    ['cache_read_input_tokens'],
    ['prompt_cache_hit_tokens'],
    ['input_tokens_details', 'cached_tokens'],
    ['prompt_tokens_details', 'cached_tokens'],
  ])
  const cacheWriteInputTokens = usageNumber(usage, [['cache_creation_input_tokens']])
  const outputTokens = usageNumber(usage, [['output_tokens'], ['completion_tokens']])
  const reasoningTokens = usageNumber(usage, [
    ['output_tokens_details', 'reasoning_tokens'],
    ['completion_tokens_details', 'reasoning_tokens'],
    ['reasoning_tokens'],
  ])
  const explicitTotal = usageNumber(usage, [['total_tokens']])
  const totalTokens =
    explicitTotal ??
    (inputTokens !== undefined && outputTokens !== undefined
      ? inputTokens + outputTokens
      : undefined)
  const audioInputTokens = usageNumber(usage, [
    ['input_tokens_details', 'audio_tokens'],
    ['prompt_tokens_details', 'audio_tokens'],
    ['input_audio_tokens'],
  ])
  const audioOutputTokens = usageNumber(usage, [
    ['output_tokens_details', 'audio_tokens'],
    ['completion_tokens_details', 'audio_tokens'],
    ['output_audio_tokens'],
  ])

  const normalized: NormalizedProviderUsage = {
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
    ...(cacheWriteInputTokens === undefined ? {} : { cacheWriteInputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
    ...(totalTokens === undefined ? {} : { totalTokens }),
    ...(audioInputTokens === undefined ? {} : { audioInputTokens }),
    ...(audioOutputTokens === undefined ? {} : { audioOutputTokens }),
  }
  const quality = Object.keys(normalized).length > 0 ? 'provider_reported' : 'unknown'

  return {
    normalized,
    quality,
    raw,
    parserVersion: PROVIDER_USAGE_PARSER_VERSION,
  }
}

export function safeProviderIdentifier(value: unknown, maxLength = 200): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || !/^[A-Za-z0-9][A-Za-z0-9._:/=-]*$/.test(trimmed)) return null
  if (SENSITIVE_TOKEN_PATTERN.test(trimmed)) return null
  return trimmed.slice(0, maxLength)
}

function sanitizeOtherUnits(value: Record<string, number> | undefined): Record<string, number> {
  if (!value) return {}
  const result: Record<string, number> = {}
  for (const key of Object.keys(value).sort().slice(0, 32)) {
    const safeKey = safeProviderIdentifier(key, 100)
    const safeValue = finiteNonNegativeNumber(value[key])
    if (safeKey && safeValue !== undefined) result[safeKey] = safeValue
  }
  return result
}

export class KyselyProviderAttemptLedger implements ProviderAttemptLedger {
  private readonly starts: ConcurrentWrites<ProviderAttemptStart, { attemptId: string; duplicate: boolean; startedAt?: Date }>
  private readonly outcomes: ConcurrentWrites<ProviderAttemptOutcome, { duplicate: boolean }>

  constructor(private readonly db: Kysely<Database>) {
    this.starts = ConcurrentWrites.of(db, 'provider_attempt', inputs => this.insertAttempts(inputs))
    this.outcomes = ConcurrentWrites.of(db, 'provider_attempt_outcome', inputs => this.insertOutcomes(inputs))
  }

  start(input: ProviderAttemptStart): Promise<{ attemptId: string; duplicate: boolean; startedAt?: Date }> {
    return this.starts.run(input)
  }

  finish(input: ProviderAttemptOutcome): Promise<{ duplicate: boolean }> {
    return this.outcomes.run(input)
  }

  /** One row per call. A row that already existed is answered from the stored one. */
  private async insertAttempts(inputs: ProviderAttemptStart[]) {
    const rows = await this.db
      .insertInto('ai_provider_attempt')
      .values(inputs.map(input => ({
        id: input.attemptId,
        idempotency_key: input.idempotencyKey,
        tenant_id: input.tenantId,
        actor_kind: input.actorKind,
        actor_user_id: input.actorUserId ?? null,
        service_principal: input.servicePrincipal ?? null,
        logical_request_id: input.logicalRequestId,
        trace_id: input.traceId ?? null,
        run_id: input.runAttributionOnly ? null : input.runId ?? null,
        chat_origin_run_id: input.runAttributionOnly ? input.runId ?? null : null,
        thread_id: input.threadId ?? null,
        job_id: input.jobId ?? null,
        message_id: input.messageId ?? null,
        batch_item_id: input.batchItemId ?? null,
        tool_round: input.toolRound ?? null,
        retry_number: input.retryNumber,
        parent_attempt_id: input.parentAttemptId ?? null,
        workload: input.workload,
        runtime_key: input.runtimeKey,
        lane: input.lane,
        agent_id: input.agentId ?? null,
        hat_id: input.hatId ?? null,
        profile_id: input.profileId ?? null,
        binding_id: input.bindingId ?? null,
        provider: input.provider,
        resolved_provider: input.resolvedProvider,
        requested_model: input.requestedModel,
        resolved_model: input.resolvedModel,
        credential_id: input.credentialId ?? null,
        protocol: input.protocol,
        endpoint_fingerprint: input.endpointFingerprint,
        stream_requested: input.streamRequested,
        request_max_output_tokens: input.requestMaxOutputTokens ?? null,
        started_at: input.startedAt,
        deadline_at: input.deadlineAt ?? null,
        created_at: input.startedAt,
      })))
      .onConflict((conflict) => conflict.columns(['tenant_id', 'idempotency_key']).doNothing())
      .returning('id')
      .execute()
    const inserted = new Set(rows.map(row => String(row.id)))
    const results: { attemptId: string; duplicate: boolean; startedAt?: Date }[] = []
    for (const input of inputs) {
      if (inserted.delete(input.attemptId)) {
        results.push({ attemptId: input.attemptId, duplicate: false, startedAt: input.startedAt })
        continue
      }
      const existing = await this.db
        .selectFrom('ai_provider_attempt')
        .select(['id', 'started_at'])
        .where('tenant_id', '=', input.tenantId)
        .where('idempotency_key', '=', input.idempotencyKey)
        .executeTakeFirstOrThrow()
      // A statement can be stored although its answer was lost. The caller's own row is not a duplicate.
      results.push({ attemptId: String(existing.id), duplicate: String(existing.id) !== input.attemptId, startedAt: existing.started_at })
    }
    return results
  }

  private async insertOutcomes(inputs: ProviderAttemptOutcome[]) {
    const rows = await this.db
      .insertInto('ai_provider_attempt_outcome')
      .values(inputs.map(input => ({
        attempt_id: input.attemptId,
        tenant_id: input.tenantId,
        terminal_status: input.terminalStatus,
        ended_at: input.endedAt,
        latency_ms: input.latencyMs,
        first_chunk_ms: input.firstChunkMs ?? null,
        stream_completed: input.streamCompleted ?? null,
        http_status: input.httpStatus ?? null,
        provider_request_id: input.providerRequestId ?? null,
        reported_model: input.reportedModel ?? null,
        input_tokens: input.usage?.inputTokens ?? null,
        cached_input_tokens: input.usage?.cachedInputTokens ?? null,
        cache_write_input_tokens: input.usage?.cacheWriteInputTokens ?? null,
        output_tokens: input.usage?.outputTokens ?? null,
        reasoning_tokens: input.usage?.reasoningTokens ?? null,
        total_tokens: input.usage?.totalTokens ?? null,
        audio_input_tokens: input.usage?.audioInputTokens ?? null,
        audio_output_tokens: input.usage?.audioOutputTokens ?? null,
        other_units: sanitizeOtherUnits(input.usage?.otherUnits),
        usage_quality: input.usageQuality ?? 'unknown',
        raw_provider_usage: sanitizeRawProviderUsage(input.rawProviderUsage),
        usage_parser_version: input.usageParserVersion ?? PROVIDER_USAGE_PARSER_VERSION,
        provider_error_type: input.providerErrorType ?? null,
        provider_error_code: input.providerErrorCode ?? null,
        provider_error_message: redactProviderErrorMessage(input.providerErrorMessage),
        error_class: input.errorClass ?? null,
        error_code: input.errorCode ?? null,
        created_at: input.endedAt,
      })))
      .onConflict((conflict) => conflict.column('attempt_id').doNothing())
      .returning('attempt_id')
      .execute()
    const inserted = new Set(rows.map(row => String(row.attempt_id)))
    return inputs.map(input => ({ duplicate: !inserted.delete(input.attemptId) }))
  }

  async listMissingTerminal(input: {
    tenantId: string
    startedBefore: Date
    limit?: number
  }): Promise<MissingProviderAttempt[]> {
    const rows = await this.db
      .selectFrom('ai_provider_attempt as attempt')
      .leftJoin('ai_provider_attempt_outcome as outcome', (join) =>
        join
          .onRef('outcome.tenant_id', '=', 'attempt.tenant_id')
          .onRef('outcome.attempt_id', '=', 'attempt.id')
      )
      .select([
        'attempt.id as attempt_id',
        'attempt.tenant_id',
        'attempt.logical_request_id',
        'attempt.provider',
        'attempt.resolved_model',
        'attempt.started_at',
      ])
      .where('attempt.tenant_id', '=', input.tenantId)
      .where('attempt.started_at', '<', input.startedBefore)
      .where('outcome.attempt_id', 'is', null)
      .orderBy('attempt.started_at', 'asc')
      .limit(Math.max(1, Math.min(input.limit ?? 100, 500)))
      .execute()

    return rows.map((row) => ({
      attemptId: row.attempt_id,
      tenantId: row.tenant_id,
      logicalRequestId: row.logical_request_id,
      provider: row.provider,
      resolvedModel: row.resolved_model,
      startedAt: row.started_at,
    }))
  }
}
