import { findCanonicalAgentToolRegistryEntry } from '../registry'
import { ROUTINE_PREPARE_DRAFT } from '../../../../toolbroker/writes/RoutineCapabilities'
import { readProactiveOperationBindings } from '../../../../services/ProactivePolicy'
import {
  readProactiveAutonomyPolicy,
  resolveProactiveAutonomy,
  type ProactiveAutonomyInput,
  type ProactiveAutonomyResolution,
} from '../../../../services/ProactiveAutonomy'
import { currentOperationEffect } from '../../../../services/uconnector/recordUtils'
import { resolveCalendarWriteEventId } from './calendarWriteTools'
import { resolveProposalOperationEvidence } from './toolBrokerWriteProposalTools'
import type { CanonicalAgentExecutorInput, Db } from './shared'

const classLabels = {
  H1: 'Reading', H2: 'Notes', H3: 'Suggestions', H4: 'Drafts', H5: 'Tasks',
  H6: 'Internal changes', H7: 'Notifications', H8: 'Extended research',
  H9: 'Mail in an existing thread', H10: 'New recipients and invitations',
  H11: 'External tool changes', H12: 'Irreversible actions and external delivery', H13: 'Deletion',
} as const

/** Only current, tenant-scoped documented operations may refine the static tool class. */
async function operationEvidence(db: Db, input: CanonicalAgentExecutorInput, userId: string): Promise<ProactiveAutonomyInput['operationEvidence']> {
  if (input.toolName !== 'uconnector_connection_action') return undefined
  const args = input.payload as Record<string, unknown>
  if (typeof args.connection_id !== 'string' || typeof args.resource_key !== 'string' ||
      (!args.operation_id && !args.operation_path)) return undefined
  const { UniversalConnectorService } = await import('../../../../services/uconnector/UniversalConnectorService')
  const resources = await new UniversalConnectorService(db).listResources(input.tenantId, args.connection_id)
  const resource = resources.find(item => item.resource_key === args.resource_key)
  const matches = resource?.operations_json.filter(item =>
    (!args.operation_id || item.operation_id === args.operation_id) &&
    (!args.operation_path || item.path === args.operation_path)) ?? []
  // An ambiguous or unresolved selector has no effect authority; the resolver uses H12.
  if (matches.length !== 1) return undefined
  return { tenantId: input.tenantId, userId, toolKey: input.toolName, operation: matches[0]! }
}

export const proactiveSendDenial = JSON.stringify({
  status: 'rejected', outcome: 'rejected', error_code: 'POLICY_DENIED',
  reason: 'proactive_never_sends', executed: false,
  message: 'Proactive cannot send on its own. No operation was executed.',
})

/** Hard send boundary for durable Proactive ancestry, including accepted replays. */
export async function proactiveSendRefusal(db: Db, input: CanonicalAgentExecutorInput,
  origin = readProactiveOperationBindings(db, input)): Promise<string | null> {
  try {
    const bindings = await origin
    if (!bindings.length) return null

    // The connector registry class describes unresolved operations. Use the exact operation when supplied.
    if (input.toolName === 'uconnector_connection_action' || input.toolName === 'connected_change_propose') {
      const operation = input.toolName === 'uconnector_connection_action'
        ? (await operationEvidence(db, input, bindings[0]!.userId))?.operation
        : await resolveProposalOperationEvidence(db, input.tenantId, input.payload)
      const effects = operation && currentOperationEffect(operation)?.effects
      return !effects?.length || effects.some(effect =>
        effect === 'send_to_third_parties' || effect === 'irreversible' || effect === 'unknown')
        ? proactiveSendDenial : null
    }

    const actionClass = findCanonicalAgentToolRegistryEntry(input.toolName)?.metadata.action_class
    if (actionClass === 'H9' || actionClass === 'H12') return proactiveSendDenial

    if (input.toolName === 'calendar_event_create') {
      const { attendees } = input.payload as { attendees?: unknown[] }
      return attendees?.length ? proactiveSendDenial : null
    }
    if (input.toolName === 'calendar_event_update' || input.toolName === 'calendar_event_cancel') {
      const { event_ref: eventRef } = input.payload as { event_ref: string }
      const eventId = resolveCalendarWriteEventId(input, eventRef)
      if (!input.userId || !eventId) return proactiveSendDenial
      const event = await db.selectFrom('calendar_event as event')
        .select('event.source_provider')
        .select(eb => eb.exists(
          eb.selectFrom('calendar_attendee as attendee')
            .select('attendee.id')
            .whereRef('attendee.calendar_event_id', '=', 'event.id')
        ).as('has_attendees'))
        .where('event.tenant_id', '=', input.tenantId)
        .where('event.user_id', '=', input.userId)
        .where('event.id', '=', eventId)
        .where('event.deleted_at', 'is', null)
        .executeTakeFirst()
      return !event || (event.source_provider !== 'google' && event.has_attendees)
        ? proactiveSendDenial : null
    }
    return null
  } catch {
    // Unreadable ancestry or uncertain operation/event evidence cannot authorize a send.
    return proactiveSendDenial
  }
}

/** One resolution per B owner in the durable delegation ancestry; no matrix reads for Chat. */
export async function resolveProactiveToolAutonomy(db: Db, input: CanonicalAgentExecutorInput): Promise<ProactiveAutonomyResolution | null> {
  const bindings = await readProactiveOperationBindings(db, input)
  if (!bindings.length) return null
  const entry = findCanonicalAgentToolRegistryEntry(input.toolName)
  if (!entry?.metadata.action_class) throw new Error('PROACTIVE_AUTONOMY_ACTION_CLASS_UNAVAILABLE')
  const resolutions: ProactiveAutonomyResolution[] = []
  for (const binding of bindings) {
    if (!input.userId || binding.userId !== input.userId)
      throw new Error('PROACTIVE_AUTONOMY_PRINCIPAL_MISMATCH')
    const authorized = await readProactiveAutonomyPolicy(db, {
      tenantId: input.tenantId, userId: binding.userId, toolKey: input.toolName,
      action_class: entry.metadata.action_class,
    }, binding.settings)
    resolutions.push(resolveProactiveAutonomy({
      tenantId: input.tenantId, userId: binding.userId, toolKey: input.toolName,
      args: input.payload, authorized,
      operationEvidence: await operationEvidence(db, input, binding.userId),
      // H9/H10 sending is introduced by S7. Without server-proven recipients the existing
      // resolver treats H9 as H10; model arguments can never assert a known contact.
    }))
  }
  const severity = { allow: 0, needs_approval: 1, deny: 2 }
  return resolutions.sort((left, right) => severity[right.decision] - severity[left.decision])[0]!
}

export async function proactiveAutonomyRefusal(db: Db, input: CanonicalAgentExecutorInput): Promise<string | null> {
  const resolution = await resolveProactiveToolAutonomy(db, input)
  if (!resolution || resolution.decision === 'allow') return null
  if (resolution.decision === 'deny') return JSON.stringify({
    status: 'rejected', outcome: 'rejected', error_code: 'POLICY_DENIED',
    ...resolution, reason: 'proactive_autonomy_off', autonomy_reason: resolution.reason, executed: false,
    message: `This kind of action is switched off in the user's settings: ${classLabels[resolution.action_class]}.`,
  })
  // The Box click is the approval for an actual routine change. Preparing the draft is the review request.
  if (input.toolName === ROUTINE_PREPARE_DRAFT) return null
  const { ActionApprovalService, isApprovedProactiveCall } = await import('../../../../services/ActionApprovalService')
  if (isApprovedProactiveCall(input)) return null
  const approval = await new ActionApprovalService(db).requestProactiveToolApproval({ input, resolution })
  const pending = approval.approval_state === 'pending'
  return JSON.stringify({
    status: pending ? 'queued_for_approval' : 'approval_already_resolved',
    outcome: pending ? 'queued_for_approval' : 'executed_no_effect', executed: false,
    approval_id: approval.id, action_log_id: approval.id, approval_state: approval.approval_state, ...resolution,
    message: pending ? 'I have asked you to approve this action. I have not executed it.'
      : `I have already asked you about this action; the request is ${approval.approval_state}. I have not executed it again.`,
  })
}
