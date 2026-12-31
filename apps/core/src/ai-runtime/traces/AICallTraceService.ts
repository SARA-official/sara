import { getCapabilityByModel } from '../capabilities'
import type { ChatAnswerDispatch } from '@sara/contracts'
import type { FrozenChatWirePrefix } from '../gateway/types'
import type { ResolvedRuntimeProfile } from '../profiles/types'
import * as crypto from 'crypto'
import { getDatabase, type Database } from '../../config/database'
import { env } from '../../config/env'
import type { Kysely } from 'kysely'
import type { ProviderRequest } from '../gateway'
import { ConcurrentWrites } from '../usage/ConcurrentWrites'
import { summarizeProtocolState, type SaraReasoningProtocolState } from '../messages'

export interface RecordAICallTraceInput {
  tenant_id: string
  trace_id: string
  runtime_key: string
  provider: string
  model: string
  protocol: string
  profile_id?: string | null
  binding_id?: string | null
  status: 'success' | 'error' | 'tool_calls' | 'incomplete'
  stop_reason?: string | null
  request_summary?: Record<string, unknown>
  response_summary?: Record<string, unknown>
  protocol_state?: SaraReasoningProtocolState
  input_tokens?: number
  output_tokens?: number
  reasoning_tokens?: number
  total_tokens?: number
  error?: Record<string, unknown> | null
}

export class AICallTraceService {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  private store(row: { id: string; input: RecordAICallTraceInput; at: Date }): Promise<void> {
    return ConcurrentWrites.of(this.db, 'ai_call_trace', async (rows: typeof row[]) => {
      await this.db
        .insertInto('ai_call_trace')
        .values(rows.map(({ id, input, at }) => ({
          id,
          tenant_id: input.tenant_id,
          trace_id: input.trace_id,
          runtime_key: input.runtime_key,
          provider: input.provider,
          model: input.model,
          protocol: input.protocol,
          profile_id: input.profile_id ?? null,
          binding_id: input.binding_id ?? null,
          status: input.status,
          stop_reason: input.stop_reason ?? null,
          request_summary: input.request_summary || {},
          response_summary: input.response_summary || {},
          protocol_state_summary: summarizeProtocolState(input.protocol_state),
          input_tokens: input.input_tokens ?? null,
          output_tokens: input.output_tokens ?? null,
          reasoning_tokens: input.reasoning_tokens ?? null,
          total_tokens: input.total_tokens ?? null,
          error: input.error || null,
          created_at: at,
        })))
        .execute()
      return rows.map(() => undefined)
    }).run(row)
  }

  async record(input: RecordAICallTraceInput): Promise<string | null> {
    if (!env.AI_PROVIDER_TRACE_ENABLED) return null
    const id = crypto.randomUUID()
    try {
      await this.store({ id, input, at: new Date() })
      return id
    } catch {
      return null
    }
  }

  requestSummary(providerRequest: ProviderRequest): Record<string, unknown> {
    return providerRequest.sanitized_request_summary
  }
}

export const aiCallTraceService = new AICallTraceService()

/** Version the answering attempt's contract, not the selected agent default or a template guess. */
export function answeringPromptVersion(input: {
  request: Record<string, unknown>
  protocol: string
  chatWire?: FrozenChatWirePrefix
}): string {
  const wire = input.chatWire
  let wireSystemMessages: string[] | null = null
  if (wire?.toolsJson && wire.protocol) {
    try {
      wireSystemMessages = (wire.messagesJson ?? []).flatMap(message => {
        if (message.images.length) return [] // Inline images are user data, not the system contract.
        if (message.segments.length !== 1) throw new Error('Unsupported raw message shape')
        const role = (JSON.parse(message.segments[0]!) as { role?: string }).role
        return role === 'system' || role === 'developer' ? [message.segments[0]!] : []
      })
    } catch {
      // Optional provenance must not fail an already successful provider answer. This path
      // explicitly labels the adapter-projected contract instead of claiming raw-wire identity.
      wireSystemMessages = null
    }
  }
  const frozen = wireSystemMessages !== null
  const systemMessages = wireSystemMessages ??
    (Array.isArray(input.request.messages) ? input.request.messages : []).filter(message =>
        message && typeof message === 'object' &&
        ['system', 'developer'].includes(String((message as { role?: unknown }).role)))
  const contract = frozen
    ? { protocol: wire!.protocol, system: wire!.systemJson ?? null,
        systemMessages, tools: wire!.toolsJson }
    : { protocol: input.protocol, system: input.request.system ?? input.request.instructions ?? null,
        systemMessages, tools: input.request.tools ?? [] }
  return `${frozen ? 'chat-wire-system-tools' : 'gateway-projected-system-tools'}:sha256:${
    crypto.createHash('sha256').update(JSON.stringify(contract)).digest('hex')}`
}


/** Facts from the request actually sent, never desired settings or response-token inference. */
export function captureChatAnswerDispatch(
  request: ProviderRequest, profile: ResolvedRuntimeProfile,
  failedOverFrom: ChatAnswerDispatch['failedOverFrom'] = null
): ChatAnswerDispatch {
  const body = request.request
  const object = (value: unknown): Record<string, unknown> =>
    value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
  const thinking = object(body.thinking)
  const reasoning = object(body.reasoning)
  const effort = body.reasoning_effort ?? reasoning.effort
  const budget = body.thinking_budget ?? thinking.budget_tokens
  const sentEnabled = thinking.type === 'enabled' || thinking.type === 'adaptive' ? true
    : thinking.type === 'disabled' ? false
    : typeof body.enable_thinking === 'boolean' ? body.enable_thinking
    : typeof effort === 'string' ? effort !== 'none'
    : null
  return {
    provider: profile.capability.provider,
    model: profile.capability.nativeModel ?? profile.profile.model,
    modelLabel: profile.capability.label,
    promptVersion: answeringPromptVersion(request),
    // Thinking on without a named level runs at the provider's published default, where there is one.
    thinking: { enabled: sentEnabled, effort: typeof effort === 'string' ? effort
      : sentEnabled ? profile.capability.defaultReasoningEffort ?? null : null,
      budget: typeof budget === 'number' && Number.isFinite(budget) ? budget : null },
    failedOverFrom: failedOverFrom ? { ...failedOverFrom, model_id: failedOverFrom.model_id ?? failedOverFrom.model,
      provider: getCapabilityByModel(failedOverFrom.model)?.provider,
      model: getCapabilityByModel(failedOverFrom.model)?.label ?? failedOverFrom.model } : null,
  }
}
