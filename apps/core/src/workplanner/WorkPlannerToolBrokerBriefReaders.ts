import { z } from 'zod'

import {
  EmailRetrievalGatewayService,
  requireEmailMailboxOwner,
  type EmailMailboxSourceAuthorization,
  type EmailRetrievalCandidate,
  type EmailRetrievalGatewayResult,
} from '../services/retrieval/EmailRetrievalGatewayService'
import type { EmailReplyState } from '../services/prepared-metadata/PreparedEmailIntelligenceService'
import {
  ToolBrokerService,
  type ExecuteToolBrokerReadOutput,
} from '../toolbroker/ToolBrokerService'
import { type ToolBrokerEmailSourceScope } from '../toolbroker/ToolBrokerStoredSourceAuthorization'
import type { ToolBrokerIntent, ToolBrokerSemanticPreview } from '../toolbroker/types'
import type {
  ToolBrokerBriefEmailReader,
  ToolBrokerBriefLimitation,
  ToolBrokerBriefPreview,
  ToolBrokerBriefReaderContext,
  ToolBrokerBriefSemanticConnectorReader,
  ToolBrokerBriefSourceReadResult,
} from './ToolBrokerBriefNodeExecutors'

const emailReadSchema = z
  .object({
    query_terms: z.array(z.string().trim().min(1)).min(1).max(12),
    direction: z.enum(['inbound', 'outbound', 'all']).optional(),
    source_account_ids: z.array(z.string().uuid()).max(20).optional(),
    date_range: z
      .object({ from: z.string().datetime().optional(), to: z.string().datetime().optional() })
      .strict()
      .optional(),
    mailbox_roles: z
      .array(z.enum(['business', 'private', 'billing', 'shared_alias', 'unclassified']))
      .max(5)
      .optional(),
    noise_policy: z.enum(['default', 'opportunity_research', 'forensic_research']).optional(),
    exclude_auto_generated: z.boolean().optional(),
    reply_states: z.array(z.string().trim().min(1)).max(9).optional(),
    order_by: z.enum(['relevance', 'newest_first', 'oldest_first']).optional(),
  })
  .strict()

const MAX_PREVIEW_TEXT_LENGTH = 2_000
const MAX_PREVIEW_FIELDS = 16
const MAX_EVIDENCE_REFS = 96
const FORBIDDEN_FIELD_KEY =
  /(?:^|_)(?:raw|body|headers?|payload|request|response|access_token|refresh_token|api_key|authorization|cookie|file_bytes)(?:$|_)/i

type EmailGateway = Pick<
  EmailRetrievalGatewayService,
  'captureMailboxSourceAuthorization' | 'search'
>
type SemanticBroker = Pick<ToolBrokerService, 'read'>

type AuthorizedBriefSourceReadResult = ToolBrokerBriefSourceReadResult & {
  source_scope_facts:
    | { kind: 'email_scope'; email_scope: ToolBrokerEmailSourceScope }
    | {
        kind: 'connector_broker_run'
        broker_run_id: string
        node_key: string
        attempt: number
      }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function boundedText(value: unknown, maximum = MAX_PREVIEW_TEXT_LENGTH): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim()
  return normalized ? normalized.slice(0, maximum) : null
}

function uniqueStrings(values: readonly unknown[], maximum = MAX_EVIDENCE_REFS): string[] {
  return [
    ...new Set(
      values
        .filter((value): value is string => typeof value === 'string')
        .map((value) => value.trim().slice(0, 512))
        .filter(Boolean)
    ),
  ].slice(0, maximum)
}

function scalarFields(
  ...values: Array<Record<string, unknown>>
): Record<string, string | number | boolean | null> {
  const result: Record<string, string | number | boolean | null> = {}
  for (const value of values) {
    for (const [key, item] of Object.entries(value)) {
      if (Object.keys(result).length >= MAX_PREVIEW_FIELDS) return result
      if (FORBIDDEN_FIELD_KEY.test(key)) continue
      if (item !== null && !['string', 'number', 'boolean'].includes(typeof item)) continue
      result[key.slice(0, 96)] =
        typeof item === 'string'
          ? item.slice(0, MAX_PREVIEW_TEXT_LENGTH)
          : (item as number | boolean | null)
    }
  }
  return result
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('WorkPlanner cancellation requested.', 'AbortError')
}

async function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw abortReason(signal)
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

async function assertActive(context: ToolBrokerBriefReaderContext): Promise<void> {
  if (context.signal.aborted) throw abortReason(context.signal)
  if (await context.isCancellationRequested()) {
    throw new DOMException('WorkPlanner cancellation requested.', 'AbortError')
  }
}

function emailPreview(candidate: EmailRetrievalCandidate): ToolBrokerBriefPreview {
  const sender = candidate.sender.name ?? candidate.sender.email
  return {
    ref: candidate.ref,
    entity: 'email',
    title: candidate.title,
    subtitle: sender,
    occurred_at: candidate.timestamp,
    fields: {
      direction: candidate.direction,
      source_provider: candidate.source.provider,
      source_account: candidate.source.account_email,
      mailbox_role: candidate.mailbox.role,
      has_attachments: candidate.has_attachments,
      noise_level: candidate.signals.noise.level,
      reply_state: candidate.signals.reply_state.state,
    },
    evidence_refs: uniqueStrings([
      candidate.ref,
      candidate.object_ref,
      ...candidate.evidence_pack.source_refs,
      ...candidate.evidence_pack.signal_refs,
    ]),
  }
}

function emailReadResult(
  result: EmailRetrievalGatewayResult,
  maximum: number,
  sourceAuthorization: EmailMailboxSourceAuthorization
): AuthorizedBriefSourceReadResult {
  const previews = result.candidates.slice(0, maximum).map(emailPreview)
  const hasMore = result.coverage.candidate_pool_has_more || result.candidates.length > maximum
  const limitations: ToolBrokerBriefLimitation[] = result.limitations.map((message, index) => ({
    code: `EMAIL_RETRIEVAL_LIMITATION_${index + 1}`,
    severity: 'warning',
    message,
  }))
  if (previews.length === 0) {
    limitations.push({
      code: 'EMAIL_RESULT_NOT_NEGATIVE_EVIDENCE',
      severity: 'info',
      message:
        'No bounded candidate was returned; this does not prove that no matching email exists.',
    })
  }
  return {
    status: result.status === 'success' && !hasMore ? 'success' : 'partial',
    previews,
    evidence_refs: uniqueStrings(
      previews.flatMap((preview) => [preview.ref, ...preview.evidence_refs])
    ),
    coverage: {
      status: result.status === 'success' && !hasMore ? 'complete_for_request' : 'partial',
      freshness: 'unknown',
      returned_count: previews.length,
      has_more: hasMore,
      negative_claims_allowed: false,
      details: {
        candidate_pool_examined: result.coverage.candidate_pool_examined,
        candidate_pool_limit: result.coverage.candidate_pool_limit,
        configured_mailbox_count: result.coverage.configured_mailbox_count,
        materialized_noise_signal_count: result.coverage.materialized_noise_signal_count,
        materialized_reply_signal_count: result.coverage.materialized_reply_signal_count,
        materialized_semantic_signal_count: result.coverage.materialized_semantic_signal_count,
      },
    },
    limitations,
    next_actions: result.recommended_next_actions.map((action) => `${action.tool}: ${action.when}`),
    source_scope_facts: { kind: 'email_scope', email_scope: sourceAuthorization },
  }
}

export class WorkPlannerToolBrokerBriefEmailReader implements ToolBrokerBriefEmailReader {
  constructor(private readonly gateway: EmailGateway = new EmailRetrievalGatewayService()) {}

  async read(
    input: Record<string, unknown>,
    context: ToolBrokerBriefReaderContext
  ): Promise<ToolBrokerBriefSourceReadResult> {
    const request = emailReadSchema.parse(input)
    // A brief reads the requester's own mailboxes; `source_account_ids` from the model are
    // intersected with them inside the gateway, never honoured on their own. Without a requester
    // the source is refused, typed, before anything is read.
    const mailboxOwner = requireEmailMailboxOwner(context.requestedBy)
    await assertActive(context)
    const sourceAuthorization = await raceWithSignal(
      this.gateway.captureMailboxSourceAuthorization({
        tenantId: context.tenantId,
        mailboxOwnerUserId: mailboxOwner,
        sourceAccountIds: request.source_account_ids,
      }),
      context.signal
    )
    await assertActive(context)
    const result = await raceWithSignal(
      this.gateway.search({
        tenantId: context.tenantId,
        mailboxScope: { kind: 'owner', userId: mailboxOwner },
        queryTerms: request.query_terms,
        direction: request.direction,
        sourceAccountIds: request.source_account_ids,
        sourceAuthorization,
        dateRange: request.date_range,
        mailboxRoles: request.mailbox_roles,
        noisePolicy: request.noise_policy,
        excludeAutoGenerated: request.exclude_auto_generated,
        replyStates: request.reply_states as EmailReplyState[] | undefined,
        orderBy: request.order_by,
        candidateLimit: Math.min(Math.max(context.maxPreviewRecords * 4, 24), 100),
        resultLimit: context.maxPreviewRecords,
      }),
      context.signal
    )
    await assertActive(context)
    return emailReadResult(result, context.maxPreviewRecords, sourceAuthorization)
  }
}

function firstText(value: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const found = boundedText(value[key])
    if (found) return found
  }
  return null
}

function semanticPreview(value: unknown, intent: ToolBrokerIntent): ToolBrokerBriefPreview | null {
  const item = record(value) as Partial<ToolBrokerSemanticPreview> & Record<string, unknown>
  const ref = boundedText(item.ref, 512)
  if (!ref) return null
  const normalizedFields = record(item.fields)
  return {
    ref,
    entity: boundedText(item.entity, 128) ?? intent.entity,
    title: firstText(item, ['title', 'identifier', 'invoice_number', 'external_id']),
    subtitle: firstText(item, ['subtitle', 'customer_name', 'status']),
    occurred_at: firstText(item, ['date', 'occurred_at', 'created_at', 'updated_at']),
    fields: scalarFields(item, normalizedFields),
    evidence_refs: [ref],
  }
}

function semanticReadResult(
  output: ExecuteToolBrokerReadOutput,
  intent: ToolBrokerIntent,
  maximum: number,
  sourceScopeFacts: Extract<
    AuthorizedBriefSourceReadResult['source_scope_facts'],
    { kind: 'connector_broker_run' }
  >
): AuthorizedBriefSourceReadResult {
  const normalizedRecords = output.result.records
    .map((value) => semanticPreview(value, intent))
    .filter((value): value is ToolBrokerBriefPreview => value !== null)
  const previews = normalizedRecords.slice(0, maximum)
  const hasMore =
    output.result.coverage.has_more === true || normalizedRecords.length > contextBound(maximum)
  const complete = output.result.coverage.status === 'complete_for_request' && !hasMore
  const limitations: ToolBrokerBriefLimitation[] = output.result.warnings.map((warning) => ({
    code: warning.code,
    severity: 'warning',
    message: warning.message,
  }))
  if (output.fresh_reexecution) {
    limitations.push({
      code: 'SOURCE_FRESH_REEXECUTION',
      severity: 'info',
      message: output.fresh_reexecution.message,
    })
  }
  if (output.result.records.length > 0 && normalizedRecords.length === 0) {
    limitations.push({
      code: 'NORMALIZED_RECORD_REF_MISSING',
      severity: 'warning',
      message: 'The semantic source returned records without stable normalized references.',
    })
  }
  return {
    status: complete ? 'success' : 'partial',
    previews,
    evidence_refs: uniqueStrings([
      ...output.result.provenance.source_refs,
      ...previews.flatMap((preview) => [preview.ref, ...preview.evidence_refs]),
    ]),
    coverage: {
      status: complete ? 'complete_for_request' : 'partial',
      freshness: output.result.freshness.status,
      returned_count: previews.length,
      has_more: output.result.coverage.has_more,
      negative_claims_allowed: complete && output.result.coverage.negative_claims_allowed,
      details: {
        requested_count: output.result.coverage.requested_count,
        examined_count: output.result.coverage.examined_count,
        normalized_count: output.result.coverage.normalized_count,
        omitted_count: output.result.coverage.omitted_count,
      },
    },
    limitations,
    next_actions: previews.map((preview) => `Expand ${preview.ref}`).slice(0, 8),
    source_scope_facts: sourceScopeFacts,
  }
}

function contextBound(maximum: number): number {
  return Math.max(1, Math.min(maximum, 20))
}

export class WorkPlannerToolBrokerBriefSemanticConnectorReader implements ToolBrokerBriefSemanticConnectorReader {
  constructor(private readonly broker: SemanticBroker = new ToolBrokerService()) {}

  async read(
    intent: ToolBrokerIntent,
    context: ToolBrokerBriefReaderContext
  ): Promise<ToolBrokerBriefSourceReadResult> {
    await assertActive(context)
    const boundedIntent: ToolBrokerIntent = {
      ...intent,
      operation: 'read',
      count: Math.min(intent.count ?? context.maxPreviewRecords, context.maxPreviewRecords),
      coverage_goal: 'bounded',
      result_level: 'preview',
    }
    const output = await this.broker.read({
      tenantId: context.tenantId,
      requestedBy: context.requestedBy ?? null,
      serverRunLineage: { kind: 'workplanner_run', runId: context.runId },
      idempotencyKey: `toolbroker-brief:${context.runId}:${context.nodeKey}:attempt:${context.attempt ?? 1}`,
      surface: 'worker',
      intent: boundedIntent,
      shouldCancel: context.isCancellationRequested,
      signal: context.signal,
    })
    await assertActive(context)
    return semanticReadResult(output, boundedIntent, context.maxPreviewRecords, {
      kind: 'connector_broker_run',
      broker_run_id: output.broker_run_id,
      node_key: context.nodeKey,
      attempt: context.attempt ?? 1,
    })
  }
}
