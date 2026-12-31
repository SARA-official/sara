import type {
  CoreEngineLink,
  CoreEngineResult,
  CoreAnchors,
  CoreGate,
  CorePresentedSystemAction,
  CoreSystemAction,
} from '../types'
import { CORE_ENGINE_SCHEMA_HASH, CORE_ENGINE_SCHEMA_VERSION } from '../schemaMetadata'
import { normalizeCoreEngineResult } from '../resultContract'

export interface BuildResponseInput {
  trace_id: string
  gate: CoreGate
  intent: string
  assistant_text_override?: string
  policy_reason: string
  actions: unknown[]
  execution: {
    status: 'noop' | 'queued' | 'executed' | 'error'
    mutation_count: number
  }
  links: CoreEngineLink[]
  system_actions: CoreSystemAction[]
  data?: unknown[]
  anchors?: CoreAnchors
  proposal_id?: string
  errors?: CoreEngineResult['errors']
}

function defaultAssistantText(gate: CoreGate, intent: string, mutationCount: number): string {
  if (gate === 'proposal_required') {
    return `Action requires proposal approval (${intent}). No mutation executed.`
  }
  if (gate === 'confirm') {
    return `Action parsed (${intent}) and is ready for confirmation.`
  }
  return mutationCount > 0
    ? `Action executed (${intent}).`
    : `Action parsed (${intent}) with no mutation.`
}

function toEntityType(action: CoreSystemAction): string {
  if (action.entity_type) {
    return action.entity_type
  }
  if (action.type.startsWith('task.')) {
    return 'task'
  }
  if (action.type.startsWith('proposal.')) {
    return 'proposal'
  }
  return 'entity'
}

function toLegacyVerb(type: string): string {
  switch (type) {
    case 'task.created':
      return 'created'
    case 'task.assigned':
      return 'assigned'
    case 'task.status_moved':
      return 'moved'
    case 'proposal.created':
      return 'created'
    case 'proposal.accepted':
      return 'accepted'
    case 'proposal.rejected':
      return 'rejected'
    case 'proposal.executed':
      return 'executed'
    default:
      return type
  }
}

function toPresentedSystemActions(
  systemActions: CoreSystemAction[],
  links: CoreEngineLink[]
): CorePresentedSystemAction[] {
  const presented: CorePresentedSystemAction[] = []

  for (const item of systemActions) {
    if (!item.entity_id) {
      continue
    }

    const entityType = toEntityType(item)
    const link = links.find(
      (candidate) => candidate.type === entityType && candidate.id === item.entity_id
    )

    presented.push({
      action: toLegacyVerb(item.type),
      entity_type: entityType,
      entity_id: item.entity_id,
      label: item.summary ?? item.entity_id,
      href: link?.url,
      type: item.type,
      summary: item.summary,
      details: item.details,
    })
  }

  return presented
}

export function buildCoreEngineResponse(input: BuildResponseInput): CoreEngineResult {
  return normalizeCoreEngineResult({
    status: 'success',
    action_log_id: null,
    result_json: null,
    error_json: null,
    assistant_text:
      input.assistant_text_override?.trim() ||
      defaultAssistantText(input.gate, input.intent, input.execution.mutation_count),
    gate: input.gate,
    proposal_id: input.proposal_id,
    plan: {
      intent: input.intent,
      actions: input.actions,
      policy_reason: input.policy_reason,
    },
    data: input.data ?? [],
    anchors: input.anchors ?? {
      last_email_thread_id: null,
      last_task_id: null,
      last_run_id: null,
      last_entity_refs: [],
    },
    schema_version: CORE_ENGINE_SCHEMA_VERSION,
    schema_hash: CORE_ENGINE_SCHEMA_HASH,
    execution: input.execution,
    system_actions: toPresentedSystemActions(input.system_actions, input.links),
    links: input.links,
    errors: input.errors ?? [],
    trace_id: input.trace_id,
  })
}
