import { agentSessionScope, getAgentSession, getChatSourceRun, listCompactionToolStepStatesPage, getCompactionRunStateDetails } from '../../db/repositories/agentSession'
import { createHash } from 'node:crypto'

import type { Kysely } from 'kysely'

import type { Database } from '../../config/database'
import type { CanonicalAgentContextItem } from '../../toolbroker/harness/CanonicalAgentContextBuilder'
import {
  isServerOwnedChatCompactionRuntimeSummary,
  parseStructuredToolTranscript,
  shouldCarryIntoChatCompaction,
  structuredToolUseIdsForCompaction,
  summarizeStructuredToolResultForCompaction,
  type ChatCompactionMessageOrigin,
  type ChatCompactionMessageProvenance,
  type ChatPromptSourceBinding,
} from '../../ai-employees/canonical/sources/chat/compaction'
import type { ChatMessage } from '../../ai-runtime/messages/chatTurnTypes'
import type {
  AtomicUnitCompactionDelta,
  AtomicUnitCompactionDeltaKind,
  AtomicUnitCompactionRuntimeStatus,
} from './AtomicUnitAssertionDeltaCompactionService'

export interface AtomicUnitChatCompactionTypedDelta {
  kind: AtomicUnitCompactionDeltaKind
  source_role: AtomicUnitCompactionDelta['source_role']
  exact_text?: string | null
  object_ref?: string | null
  run_ref?: string | null
  run_status?: AtomicUnitCompactionRuntimeStatus | null
  coverage?: AtomicUnitCompactionDelta['coverage']
  provenance?: AtomicUnitCompactionDelta['provenance']
  context_enabled?: boolean
  output_state?: AtomicUnitCompactionDelta['output_state']
}

export interface AtomicUnitChatCompactionMessageInput {
  message: ChatMessage
  provenance: ChatCompactionMessageProvenance
  source_identity?: string | null
  source_origin?: ChatCompactionMessageOrigin
  source_run_ref?: string | null
  source_turn_ref?: string | null
  source_run_status?: AtomicUnitCompactionRuntimeStatus | null
  observed_at?: Date | null
  prompt_source_binding?: ChatPromptSourceBinding
}

export interface AtomicUnitChatCompactionPolicyGate {
  gate_id: string
  point: string
}

export interface AtomicUnitChatCompactionRuntimeState {
  run_id: string
  active_run_id: string | null
  session_status: string | null
  session_decision_state: string | null
  run_decision_state: string | null
  run_stop_reason: string | null
  run_finished_at: Date | null
  run_error?: boolean
}

export interface AtomicUnitChatCompactionBuildInput {
  messages: readonly AtomicUnitChatCompactionMessageInput[]
  atomic_context_items?: readonly CanonicalAgentContextItem[]
  policy_gates?: readonly AtomicUnitChatCompactionPolicyGate[]
  typed_deltas?: readonly AtomicUnitChatCompactionTypedDelta[]
  open_questions?: readonly string[]
  dependency_waits?: readonly string[]
  active_object_refs: readonly string[]
  run_ref: string
  run_status: AtomicUnitCompactionRuntimeStatus
  run_finished_at?: Date | null
  tool_sessions?: readonly {
    ref: string
    status: AtomicUnitCompactionRuntimeStatus
  }[]
}

const TOOL_SESSION_STATUSES = new Set<AtomicUnitCompactionRuntimeStatus>([
  'active',
  'idle',
  'compacted',
  'closed',
  'expired',
  'cancelled',
  'failed',
])

const CHAT_CONTEXT_DELTA_KINDS = new Map<string, AtomicUnitCompactionDeltaKind>([
  ['chat.user_correction', 'user_correction'],
  ['chat.confirmed_decision', 'decision'],
  ['chat.rejected_option', 'rejected_option'],
  ['chat.open_question', 'open_question'],
  ['chat.commitment', 'commitment'],
  ['chat.pending_action', 'pending_action'],
])

const CANCELLED_STATES = new Set(['cancelled', 'cancelled_by_user'])
const TIMED_OUT_STATES = new Set([
  'runtime_timeout',
  'stale_progress_timeout',
  'queue_wait_timeout',
])
const FAILED_STATES = new Set([
  'failed',
  'worker_failed',
  'escalated',
  'escalate',
  'blocked',
  'max_iterations',
  'max_tool_rounds',
  'silent_stop_guard',
  'chat_reply_persistence_failed',
  'schema_validation_failed',
  'capability_not_loaded',
])
const PARTIAL_STATES = new Set([
  'waiting_for_ai',
  'waiting_for_human',
  'waiting_for_dependency',
  'needs_follow_up',
  'ask_human',
  'wait_for_dependency',
  'background_tool_handoff',
])

function toolSessionStatus(value: string): AtomicUnitCompactionRuntimeStatus {
  return TOOL_SESSION_STATUSES.has(value as AtomicUnitCompactionRuntimeStatus)
    ? (value as AtomicUnitCompactionRuntimeStatus)
    : 'stale'
}

export function buildAtomicUnitChatCompactionMessageInput(
  message: ChatMessage,
  provenance: ChatCompactionMessageProvenance,
  runtime: Readonly<{
    source_identity?: string | null
    source_origin?: ChatCompactionMessageOrigin
    source_run_ref?: string | null
    source_turn_ref?: string | null
    source_run_status?: AtomicUnitCompactionRuntimeStatus | null
    observed_at?: Date | null
    prompt_source_binding?: ChatPromptSourceBinding
  }> = {}
): AtomicUnitChatCompactionMessageInput {
  return { message, provenance, ...runtime }
}

export function classifyInitialAtomicUnitChatCompactionMessage(
  message: ChatMessage,
  origin: ChatCompactionMessageOrigin = 'runtime_transcript',
  sourceIdentity: string | null = null
): ChatCompactionMessageProvenance {
  const hasStableSource = Boolean(sourceIdentity?.trim())
  if (origin === 'persisted_chat_message') {
    if (!hasStableSource) return 'runtime_context'
    if (message.role === 'user') return 'user_authored'
    if (message.role === 'assistant') return 'assistant_output'
    return 'runtime_context'
  }
  if (origin === 'persisted_tool_call' && hasStableSource) {
    const structured = parseStructuredToolTranscript(message.content)
    return structured?.type === 'tool_call' || structured?.type === 'tool_calls'
      ? 'structured_tool_call'
      : 'runtime_context'
  }
  if (origin === 'persisted_tool_result' && hasStableSource) {
    const structured = parseStructuredToolTranscript(message.content)
    return structured?.type === 'tool_result' || structured?.type === 'tool_results'
      ? 'structured_tool_result'
      : 'runtime_context'
  }
  if (origin === 'persisted_compaction_summary' && hasStableSource) {
    return message.role === 'system' &&
      message.content.trim().startsWith('[System Summary of Prior Evidence]')
      ? 'runtime_summary'
      : 'runtime_context'
  }
  if (origin === 'persisted_runtime_context') return 'runtime_context'
  const structured = parseStructuredToolTranscript(message.content)
  if (structured?.type === 'tool_call' || structured?.type === 'tool_calls') {
    return 'structured_tool_call'
  }
  if (structured?.type === 'tool_result' || structured?.type === 'tool_results') {
    return 'structured_tool_result'
  }
  if (message.role === 'assistant') return 'assistant_output'
  if (message.content.trim().startsWith('[System Summary of Prior Evidence]')) {
    return 'runtime_summary'
  }
  return 'runtime_context'
}

export function buildInitialAtomicUnitChatCompactionMessageInputs(
  messages: readonly ChatMessage[],
  sources: readonly unknown[]
): AtomicUnitChatCompactionMessageInput[] {
  return messages.map((message, messageIndex) => {
    const candidate = sources[messageIndex]
    const source =
      candidate && typeof candidate === 'object' && !Array.isArray(candidate)
        ? (candidate as Record<string, unknown>)
        : null
    const stableSourceIdentity =
      source?.message_index === messageIndex &&
      typeof source.source_identity === 'string' &&
      source.source_identity.trim()
        ? source.source_identity.trim().slice(0, 300)
        : null
    const sourceOrigin: ChatCompactionMessageOrigin =
      stableSourceIdentity &&
      [
        'persisted_chat_message',
        'persisted_tool_call',
        'persisted_tool_result',
        'persisted_compaction_summary',
        'persisted_runtime_context',
      ].includes(String(source?.origin))
        ? (source?.origin as ChatCompactionMessageOrigin)
        : 'runtime_transcript'
    const sourceProvenance = [
      'user_authored',
      'assistant_output',
      'structured_tool_call',
      'structured_tool_result',
      'runtime_instruction',
      'runtime_diagnostic',
      'runtime_summary',
      'runtime_context',
    ].includes(String(source?.provenance))
      ? (source?.provenance as ChatCompactionMessageProvenance)
      : null
    return buildAtomicUnitChatCompactionMessageInput(
      message,
      sourceProvenance ??
        classifyInitialAtomicUnitChatCompactionMessage(message, sourceOrigin, stableSourceIdentity),
      {
        source_identity: stableSourceIdentity,
        source_origin: sourceOrigin,
        ...(typeof source?.source_run_ref === 'string' ? { source_run_ref: source.source_run_ref } : {}),
        ...(typeof source?.source_turn_ref === 'string' ? { source_turn_ref: source.source_turn_ref } : {}),
        ...(source?.prompt_source_binding ? { prompt_source_binding: source.prompt_source_binding as ChatPromptSourceBinding } : {}),
      }
    )
  })
}

function deltaId(kind: AtomicUnitCompactionDeltaKind, index: number, value: unknown): string {
  return createHash('sha256')
    .update(`atomic-chat-compaction-v1\0${kind}\0${index}\0${JSON.stringify(value)}`)
    .digest('hex')
}

function outputStateForTypedDelta(
  delta: AtomicUnitChatCompactionTypedDelta,
  runStatus: AtomicUnitCompactionRuntimeStatus
): AtomicUnitCompactionDelta['output_state'] {
  if (delta.output_state) return delta.output_state
  if (delta.source_role === 'user' || delta.source_role === 'system') return 'eligible'
  if (runStatus === 'cancelled' || runStatus === 'failed' || runStatus === 'timed_out') {
    return 'cancelled'
  }
  if (runStatus === 'stale' || runStatus === 'expired') return 'stale'
  if (runStatus === 'completed' || runStatus === 'partial') return 'eligible'
  return 'disabled_context'
}

function typedDelta(
  input: AtomicUnitChatCompactionTypedDelta,
  index: number,
  runStatus: AtomicUnitCompactionRuntimeStatus
): AtomicUnitCompactionDelta {
  const value = {
    kind: input.kind,
    source_role: input.source_role,
    exact_text: input.exact_text ?? null,
    object_ref: input.object_ref ?? null,
    run_ref: input.run_ref ?? null,
    run_status: input.run_status ?? null,
    coverage: input.coverage ?? null,
    provenance: input.provenance ?? null,
  }
  return {
    delta_id: deltaId(input.kind, index, value),
    ...value,
    context_enabled: input.context_enabled ?? true,
    output_state: outputStateForTypedDelta(input, input.run_status ?? runStatus),
  }
}

function runtimeDelta(input: {
  kind: AtomicUnitCompactionDeltaKind
  index: number
  sourceRole?: AtomicUnitCompactionDelta['source_role']
  exactText?: string | null
  objectRef?: string | null
  runRef?: string | null
  runStatus?: AtomicUnitCompactionRuntimeStatus | null
  coverage?: AtomicUnitCompactionDelta['coverage']
  provenance?: AtomicUnitCompactionDelta['provenance']
  outputState?: AtomicUnitCompactionDelta['output_state']
}): AtomicUnitCompactionDelta {
  const value = {
    exact_text: input.exactText ?? null,
    object_ref: input.objectRef ?? null,
    run_ref: input.runRef ?? null,
    run_status: input.runStatus ?? null,
    coverage: input.coverage ?? null,
    provenance: input.provenance ?? null,
  }
  return {
    delta_id: deltaId(input.kind, input.index, value),
    kind: input.kind,
    source_role: input.sourceRole ?? 'system',
    ...value,
    context_enabled: true,
    output_state: input.outputState ?? 'eligible',
  }
}

function objectRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function parseJsonRecord(value: string): Record<string, unknown> | null {
  try {
    return objectRecord(JSON.parse(value))
  } catch {
    return null
  }
}

function contextProvenance(
  item: CanonicalAgentContextItem,
  extra: Record<string, string | number | boolean | null> = {}
): AtomicUnitCompactionDelta['provenance'] {
  return {
    kind: 'atomic_context_item',
    trust: item.trust,
    source_refs: (item.refs ?? []).join(',').slice(0, 400),
    ...extra,
  }
}

function contextOmission(
  item: CanonicalAgentContextItem,
  reason: string,
  labelKey: string | null = null
): AtomicUnitChatCompactionTypedDelta {
  return {
    kind: 'omission',
    source_role: 'system',
    coverage: { omitted_count: 1, reason },
    provenance: contextProvenance(item, { label_key: labelKey }),
  }
}

function semanticText(labelKey: string, value: Record<string, unknown>): string | null {
  if (value.type === 'string' && typeof value.value === 'string') return value.value
  const fields = objectRecord(value.fields)
  if (
    labelKey === 'chat.confirmed_decision' &&
    value.type === 'structured' &&
    value.schema_id === 'decision.v1' &&
    typeof fields?.summary === 'string'
  ) {
    return fields.summary
  }
  if (
    labelKey === 'chat.commitment' &&
    value.type === 'structured' &&
    value.schema_id === 'commitment.v1' &&
    typeof fields?.action === 'string'
  ) {
    return fields.action
  }
  return null
}

function activeObjectRef(value: Record<string, unknown>): string | null {
  if (value.type !== 'object_ref') return null
  const ref = objectRecord(value.value)
  if (typeof ref?.object_type !== 'string' || typeof ref.object_id !== 'string') return null
  const objectType = ref.object_type.trim()
  const objectId = ref.object_id.trim()
  return objectType && objectId ? `${objectType}:${objectId}`.slice(0, 300) : null
}

function mapContextItem(item: CanonicalAgentContextItem): AtomicUnitChatCompactionTypedDelta[] {
  if (item.kind === 'warning') {
    const contradictionId = item.content.match(/^Unresolved contradiction ([^:]{1,200}):/)?.[1]
    if (!contradictionId) return [contextOmission(item, 'unmapped_context_warning')]
    return [
      {
        kind: 'contradiction',
        source_role: 'system',
        exact_text: `Unresolved contradiction ${contradictionId} remains in canonical context.`,
        provenance: contextProvenance(item, { contradiction_group_id: contradictionId }),
      },
    ]
  }

  if (item.kind === 'coverage') {
    const coverage = parseJsonRecord(item.content)
    const limitations = Array.isArray(coverage?.limitations)
      ? coverage.limitations
          .filter((value): value is string => typeof value === 'string')
          .slice(0, 8)
          .join(' | ')
          .slice(0, 600)
      : ''
    return [
      {
        kind: 'coverage',
        source_role: 'system',
        coverage: {
          status: typeof coverage?.status === 'string' ? coverage.status.slice(0, 80) : 'unknown',
          limitations,
        },
        provenance: contextProvenance(item),
      },
    ]
  }

  if (item.kind === 'reference') {
    const omittedCount = Number(
      item.content.match(/^(\d+) Atomic Context item\(s\) were omitted upstream\.$/)?.[1] ?? 1
    )
    return [
      {
        kind: 'omission',
        source_role: 'system',
        coverage: {
          omitted_count: Number.isSafeInteger(omittedCount) ? omittedCount : 1,
          reason: 'atomic_context_upstream_omission',
        },
        provenance: contextProvenance(item),
      },
    ]
  }

  if (item.kind !== 'verified_fact') {
    return [contextOmission(item, 'unmapped_context_item_kind')]
  }

  const match = item.content.match(/^\[([a-z0-9_.-]+)\]\s([\s\S]+)$/i)
  if (!match) return [contextOmission(item, 'invalid_atomic_context_item')]
  const labelKey = match[1]
  const value = parseJsonRecord(match[2])
  if (!value) return [contextOmission(item, 'invalid_typed_context_value', labelKey)]

  if (item.trust === 'external_observation') {
    return [
      {
        kind: 'coverage',
        source_role: 'system',
        coverage: {
          status: 'untrusted_context_excluded',
          omitted_count: 1,
        },
        provenance: contextProvenance(item, { label_key: labelKey }),
      },
    ]
  }

  if (labelKey === 'chat.active_object') {
    const objectRef = activeObjectRef(value)
    return objectRef
      ? [
          {
            kind: 'active_object_ref',
            source_role: item.trust === 'user_context' ? 'user' : 'system',
            object_ref: objectRef,
            provenance: contextProvenance(item, { label_key: labelKey }),
          },
        ]
      : [contextOmission(item, 'invalid_active_object_ref', labelKey)]
  }

  const kind = CHAT_CONTEXT_DELTA_KINDS.get(labelKey)
  if (!kind) return [contextOmission(item, 'unmapped_atomic_context_label', labelKey)]
  const exactText = semanticText(labelKey, value)
  if (!exactText) return [contextOmission(item, 'invalid_typed_context_value', labelKey)]
  return [
    {
      kind,
      source_role: item.trust === 'user_context' ? 'user' : 'system',
      exact_text: exactText,
      provenance: contextProvenance(item, { label_key: labelKey }),
    },
  ]
}

export function mapAtomicUnitChatCompactionContextItems(
  items: readonly CanonicalAgentContextItem[]
): AtomicUnitChatCompactionTypedDelta[] {
  return items.flatMap(mapContextItem)
}

function policyGateDelta(
  gate: AtomicUnitChatCompactionPolicyGate
): AtomicUnitChatCompactionTypedDelta {
  const gateId = gate.gate_id.trim().slice(0, 160) || 'unknown'
  const point = gate.point.trim().slice(0, 160) || 'unknown'
  return {
    kind: 'policy_gate',
    source_role: 'system',
    exact_text: `Runtime policy gate ${gateId} blocked ${point}.`,
    provenance: {
      kind: 'runtime_policy_gate',
      gate_id: gateId,
      point,
    },
  }
}

function sourceRunStatus(
  message: AtomicUnitChatCompactionMessageInput,
  input: Pick<AtomicUnitChatCompactionBuildInput, 'run_ref' | 'run_status' | 'run_finished_at'>
): AtomicUnitCompactionRuntimeStatus {
  let status: AtomicUnitCompactionRuntimeStatus
  if (message.source_run_ref === input.run_ref) {
    status = input.run_status
  } else {
    status = message.source_run_status ?? 'stale'
  }
  if (
    message.source_run_ref === input.run_ref &&
    message.observed_at &&
    input.run_finished_at &&
    message.observed_at.getTime() > input.run_finished_at.getTime()
  ) {
    return 'stale'
  }
  return status
}

function toolResultOutputState(
  runStatus: AtomicUnitCompactionRuntimeStatus
): AtomicUnitCompactionDelta['output_state'] {
  if (runStatus === 'completed' || runStatus === 'partial') return 'eligible'
  if (runStatus === 'stale' || runStatus === 'expired') return 'stale'
  if (runStatus === 'active' || runStatus === 'idle') return 'disabled_context'
  return 'cancelled'
}

function messageDeltas(
  messages: readonly AtomicUnitChatCompactionMessageInput[],
  startIndex: number,
  runtime: Pick<AtomicUnitChatCompactionBuildInput, 'run_ref' | 'run_status' | 'run_finished_at'>
): AtomicUnitCompactionDelta[] {
  const deltas: AtomicUnitCompactionDelta[] = []
  for (const input of messages) {
    if (input.provenance === 'runtime_summary') {
      const sourceIdentity = input.source_identity?.trim().slice(0, 300) ?? null
      const trustedPersistedSummary =
        isServerOwnedChatCompactionRuntimeSummary(input.message, input) &&
        input.source_origin === 'persisted_compaction_summary' &&
        sourceIdentity !== null
      if (!trustedPersistedSummary) {
        deltas.push(
          runtimeDelta({
            kind: 'omission',
            index: startIndex + deltas.length,
            coverage: { omitted_count: 1, reason: 'untrusted_runtime_summary' },
            provenance: {
              kind: 'runtime_summary_exclusion',
              source_identity: sourceIdentity,
              source_origin: input.source_origin ?? 'runtime_transcript',
            },
          })
        )
        continue
      }
      deltas.push(
        runtimeDelta({
          kind: 'runtime_summary',
          index: startIndex + deltas.length,
          sourceRole: 'system',
          exactText: input.message.content,
          provenance: {
            kind: 'runtime_summary',
            source_identity: sourceIdentity,
            source_origin: 'persisted_compaction_summary',
          },
        })
      )
      continue
    }
    if (!shouldCarryIntoChatCompaction(input.message, input.provenance, input)) {
      if (input.message.content.trim()) {
        deltas.push(
          runtimeDelta({
            kind: 'omission',
            index: startIndex + deltas.length,
            coverage: {
              omitted_count: 1,
              reason: 'non_authoritative_runtime_message',
            },
            provenance: {
              kind: 'runtime_message_exclusion',
              message_provenance: input.provenance,
              source_identity: input.source_identity?.slice(0, 300) ?? null,
              source_origin: input.source_origin ?? 'runtime_transcript',
            },
          })
        )
      }
      continue
    }
    const structured = parseStructuredToolTranscript(input.message.content, true)
    if (input.provenance === 'structured_tool_result') {
      if (
        !structured ||
        (structured.type !== 'tool_result' && structured.type !== 'tool_results')
      ) {
        continue
      }
      const summary = summarizeStructuredToolResultForCompaction(input.message.content, 2_400, true)
      if (!summary) continue
      const runStatus = sourceRunStatus(input, runtime)
      const outputState = toolResultOutputState(runStatus)
      const sourceRunRef = input.source_run_ref?.slice(0, 300) ?? null
      const observedAt = input.observed_at?.toISOString() ?? null
      deltas.push(
        runtimeDelta({
          kind: 'coverage',
          index: startIndex + deltas.length,
          sourceRole: 'tool',
          runRef: sourceRunRef,
          runStatus,
          outputState,
          coverage: {
            status: structured.status?.slice(0, 80) ?? 'unknown',
            provenance_only: true,
            instruction_authority: false,
          },
          provenance: {
            kind: 'structured_tool_result',
            tools: structured.tools.join(',').slice(0, 400),
            sanitized_result: summary,
            source_identity: input.source_identity?.slice(0, 300) ?? null,
            source_origin: input.source_origin ?? 'runtime_transcript',
            source_run_ref: sourceRunRef,
            observed_at: observedAt,
          },
        })
      )
      if (outputState !== 'eligible') {
        deltas.push(
          runtimeDelta({
            kind: 'omission',
            index: startIndex + deltas.length,
            coverage: {
              omitted_count: 1,
              reason: `source_run_${runStatus}`,
            },
            provenance: {
              kind: 'structured_tool_result_exclusion',
              tools: structured.tools.join(',').slice(0, 400),
              source_identity: input.source_identity?.slice(0, 300) ?? null,
              source_origin: input.source_origin ?? 'runtime_transcript',
              source_run_ref: sourceRunRef,
              observed_at: observedAt,
            },
          })
        )
      }
      continue
    }
    if (input.provenance !== 'user_authored' || input.message.role !== 'user') {
      continue
    }
    const sourceIdentity = input.source_identity?.trim().slice(0, 300) ?? null
    if (input.source_origin !== 'persisted_chat_message' || !sourceIdentity) {
      deltas.push(
        runtimeDelta({
          kind: 'omission',
          index: startIndex + deltas.length,
          coverage: { omitted_count: 1, reason: 'unstable_user_message_provenance' },
          provenance: {
            kind: 'untrusted_runtime_message',
            source_origin: input.source_origin ?? 'runtime_transcript',
          },
        })
      )
      continue
    }
    deltas.push(
      typedDelta(
        {
          kind: 'user_message',
          source_role: 'user',
          exact_text: input.message.content,
          provenance: {
            kind: 'persisted_user_message',
            source_identity: sourceIdentity,
            source_origin: input.source_origin,
          },
        },
        startIndex + deltas.length,
        runtime.run_status
      )
    )
  }
  return deltas
}

export function resolveAtomicUnitChatCompactionRunStatus(
  input: Readonly<AtomicUnitChatCompactionRuntimeState>
): AtomicUnitCompactionRuntimeStatus {
  const states = [
    input.session_status,
    input.session_decision_state,
    input.run_decision_state,
    input.run_stop_reason,
  ].filter((value): value is string => Boolean(value))

  if (states.some((value) => CANCELLED_STATES.has(value))) return 'cancelled'
  if (states.some((value) => TIMED_OUT_STATES.has(value))) return 'timed_out'
  if (input.run_error || states.some((value) => FAILED_STATES.has(value))) return 'failed'
  if (input.active_run_id && input.active_run_id !== input.run_id) return 'stale'
  if (input.run_finished_at) {
    if (input.session_status === 'yielding' || states.some((value) => PARTIAL_STATES.has(value))) {
      return 'partial'
    }
    if (input.session_status === 'completed' || input.run_decision_state === 'done_candidate') {
      return 'completed'
    }
    return 'stale'
  }
  if (input.active_run_id === input.run_id && input.session_status === 'active') return 'active'
  return 'stale'
}

export function buildAtomicUnitChatCompactionDeltas(
  input: Readonly<AtomicUnitChatCompactionBuildInput>
): AtomicUnitCompactionDelta[] {
  const typed: AtomicUnitChatCompactionTypedDelta[] = [
    ...mapAtomicUnitChatCompactionContextItems(input.atomic_context_items ?? []),
    ...(input.typed_deltas ?? []),
    ...(input.policy_gates ?? []).map(policyGateDelta),
    ...(input.open_questions ?? []).map((exact_text) => ({
      kind: 'open_question' as const,
      source_role: 'system' as const,
      exact_text,
    })),
    ...(input.dependency_waits ?? []).map((exact_text) => ({
      kind: 'pending_action' as const,
      source_role: 'system' as const,
      exact_text,
    })),
  ]
  const deltas = typed.map((delta, index) => typedDelta(delta, index, input.run_status))
  deltas.push(
    ...messageDeltas(input.messages, deltas.length, {
      run_ref: input.run_ref,
      run_status: input.run_status,
      run_finished_at: input.run_finished_at,
    })
  )
  for (const objectRef of input.active_object_refs) {
    deltas.push(
      runtimeDelta({
        kind: 'active_object_ref',
        index: deltas.length,
        objectRef,
      })
    )
  }
  deltas.push(
    runtimeDelta({
      kind: 'run_ref',
      index: deltas.length,
      runRef: input.run_ref,
      runStatus: input.run_status,
    })
  )
  for (const session of input.tool_sessions ?? []) {
    deltas.push(
      runtimeDelta({
        kind: 'tool_session_state',
        index: deltas.length,
        runRef: session.ref,
        runStatus: session.status,
      })
    )
  }
  if (input.run_status === 'cancelled') {
    deltas.push(
      runtimeDelta({
        kind: 'run_cancellation',
        index: deltas.length,
        exactText: 'Run was cancelled before further output became eligible.',
        runRef: input.run_ref,
        runStatus: 'cancelled',
      })
    )
  } else if (input.run_status === 'failed' || input.run_status === 'timed_out') {
    deltas.push(
      runtimeDelta({
        kind: 'run_failure',
        index: deltas.length,
        exactText:
          input.run_status === 'timed_out'
            ? 'Run ended after its runtime deadline.'
            : 'Run ended in a failed state.',
        runRef: input.run_ref,
        runStatus: input.run_status,
      })
    )
  }
  const sourceTurns = new Map(input.messages.flatMap(message =>
    message.source_identity && message.source_turn_ref ? [[message.source_identity, message.source_turn_ref] as const] : []))
  return deltas.map(delta => {
    const identity = delta.provenance?.source_identity
    const turn = typeof identity === 'string' ? sourceTurns.get(identity) : undefined
    return turn ? { ...delta, source_turn_ref: turn } : delta
  })
}

export class AtomicUnitChatCompactionHost {
  constructor(private readonly db: Kysely<Database>) {}

  private async hydratePersistedToolResultRuntimeState(
    input: Readonly<{
      tenant_id: string
      session_id: string
      run_id: string
      messages: readonly AtomicUnitChatCompactionMessageInput[]
    }>,
    session: Readonly<{
      status: string
      decision_state: string | null
      active_run_id: string | null
    }> | null
  ): Promise<readonly AtomicUnitChatCompactionMessageInput[]> {
    const unresolved = input.messages.flatMap((message) => {
      if (message.provenance !== 'structured_tool_result' ||
          message.source_run_ref === `agent_session_run:${input.run_id}` ||
          message.source_run_ref && message.source_run_status) return []
      const toolUseIds = structuredToolUseIdsForCompaction(message.message.content, true)
      return toolUseIds.length > 0 ? [{ message, toolUseIds }] : []
    })
    const toolUseIds = [...new Set(unresolved.flatMap((item) => item.toolUseIds))]
    if (toolUseIds.length === 0) return input.messages

    try {
      const scope = agentSessionScope(input.tenant_id, this.db)
      const first = await listCompactionToolStepStatesPage(scope, input.session_id, toolUseIds)
      const steps = [...first.rows]
      let after = first.next
      while (after) { const page = await listCompactionToolStepStatesPage(scope, input.session_id, toolUseIds, {after}); steps.push(...page.rows); after = page.next }
      const runIds = [...new Set(steps.map((step) => step.run_id))]
      if (runIds.length === 0) return input.messages
      const runs = await getCompactionRunStateDetails(scope, input.session_id, runIds)
      const stepByToolUseId = new Map(steps.map((step) => [step.tool_call_id, step]))
      const runById = new Map(runs.map((run) => [run.id, run]))
      const hydrated = new Map<
        AtomicUnitChatCompactionMessageInput,
        AtomicUnitChatCompactionMessageInput
      >()

      for (const item of unresolved) {
        const messageSteps = item.toolUseIds.flatMap((id) => {
          const step = stepByToolUseId.get(id)
          return step ? [step] : []
        })
        const sourceRunIds = [...new Set(messageSteps.map((step) => step.run_id))]
        if (messageSteps.length !== item.toolUseIds.length || sourceRunIds.length !== 1 ||
            item.message.source_run_ref && item.message.source_run_ref !== `agent_session_run:${sourceRunIds[0]}`) {
          hydrated.set(item.message, { ...item.message, source_run_status: 'stale' })
          continue
        }
        const sourceRun = runById.get(sourceRunIds[0])
        if (!sourceRun) continue
        const observedAt = new Date(
          Math.max(...messageSteps.map((step) => step.created_at.getTime()))
        )
        let sourceRunStatus = resolveAtomicUnitChatCompactionRunStatus({
          run_id: sourceRun.id,
          active_run_id: sourceRun.finished_at ? null : (session?.active_run_id ?? null),
          session_status: session?.active_run_id === sourceRun.id ? (session.status ?? null) : null,
          session_decision_state:
            session?.active_run_id === sourceRun.id ? (session.decision_state ?? null) : null,
          run_decision_state: sourceRun.decision_state_after,
          run_stop_reason: sourceRun.stop_reason,
          run_finished_at: sourceRun.finished_at,
          run_error: sourceRun.error_json != null,
        })
        if (sourceRun.finished_at && observedAt.getTime() > sourceRun.finished_at.getTime()) {
          sourceRunStatus = 'stale'
        }
        hydrated.set(item.message, {
          ...item.message,
          source_run_ref: `agent_session_run:${sourceRun.id}`,
          source_run_status: sourceRunStatus,
          observed_at: observedAt,
        })
      }
      return input.messages.map((message) => hydrated.get(message) ?? message)
    } catch {
      return input.messages
    }
  }

  async build(
    input: Readonly<{
      tenant_id: string
      session_id: string
      run_id: string
      messages: readonly AtomicUnitChatCompactionMessageInput[]
      atomic_context_items?: readonly CanonicalAgentContextItem[]
      policy_gates?: readonly AtomicUnitChatCompactionPolicyGate[]
      typed_deltas?: readonly AtomicUnitChatCompactionTypedDelta[]
      open_questions?: readonly string[]
      dependency_waits?: readonly string[]
      active_object_refs: readonly string[]
      tool_session_id?: string | null
    }>
  ): Promise<AtomicUnitCompactionDelta[]> {
    const [session, run, toolSession] = await Promise.all([
      getAgentSession(agentSessionScope(input.tenant_id, this.db), input.session_id),
      getChatSourceRun(agentSessionScope(input.tenant_id, this.db), input.run_id, input.session_id),
      input.tool_session_id
        ? this.db
            .selectFrom('tool_broker_session')
            .select(['id', 'status'])
            .where('tenant_id', '=', input.tenant_id)
            .where('id', '=', input.tool_session_id)
            .executeTakeFirst()
        : Promise.resolve(undefined),
    ])
    const runStatus = resolveAtomicUnitChatCompactionRunStatus({
      run_id: input.run_id,
      active_run_id: session?.active_run_id ?? null,
      session_status: session?.status ?? null,
      session_decision_state: session?.decision_state ?? null,
      run_decision_state: run?.decision_state_after ?? null,
      run_stop_reason: run?.stop_reason ?? null,
      run_finished_at: run?.finished_at ?? null,
      run_error: run?.error_json != null,
    })
    const messages = await this.hydratePersistedToolResultRuntimeState(
      {
        tenant_id: input.tenant_id,
        session_id: input.session_id,
        run_id: input.run_id,
        messages: input.messages,
      },
      session ?? null
    )
    return buildAtomicUnitChatCompactionDeltas({
      messages,
      atomic_context_items: input.atomic_context_items,
      policy_gates: input.policy_gates,
      typed_deltas: input.typed_deltas,
      open_questions: input.open_questions,
      dependency_waits: input.dependency_waits,
      active_object_refs: input.active_object_refs,
      run_ref: `agent_session_run:${input.run_id}`,
      run_status: runStatus,
      run_finished_at: run?.finished_at ?? null,
      tool_sessions: toolSession
        ? [
            {
              ref: `tool_broker_session:${toolSession.id}`,
              status: toolSessionStatus(toolSession.status),
            },
          ]
        : [],
    })
  }
}
