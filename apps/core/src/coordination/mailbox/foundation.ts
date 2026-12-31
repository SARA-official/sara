import type {
  MailboxMessageRecord,
  MailboxSendPlan,
  MessageReplyWaitRequest,
  PrepareMailboxSendInput,
} from './contracts'
import { MailboxFoundationError } from './errors'
import type { MailboxTransactionPorts } from './ports'
import {
  assertAuthoritativeActiveMembership,
  assertDistinctMailboxParticipants,
  assertEmployeeMailboxPrincipal,
} from './policy'
import { assertPrepareMailboxSendIdentity, mailboxIdempotencyFingerprint } from './validation'

function replyWaitFor(message: MailboxMessageRecord): MessageReplyWaitRequest | null {
  if (!message.expectsReply) return null
  return {
    kind: 'message_reply',
    payload: {
      conversationId: message.conversationId,
      messageId: message.id,
    },
    deadline: null,
    escalation: 'notify',
    implicitTimer: false,
  }
}

export async function prepareMailboxSend(
  ports: MailboxTransactionPorts,
  input: PrepareMailboxSendInput
): Promise<MailboxSendPlan> {
  assertPrepareMailboxSendIdentity(input)
  assertEmployeeMailboxPrincipal(input.context)

  const { context, payload } = input
  assertDistinctMailboxParticipants({
    senderEmployeeId: context.actorEmployeeId,
    recipientEmployeeId: payload.recipientEmployeeId,
  })
  const fingerprint = mailboxIdempotencyFingerprint(payload)
  const duplicate = await ports.messages.findBySenderIdempotencyKey({
    tenantId: context.tenantId,
    senderEmployeeId: context.actorEmployeeId,
    idempotencyKey: payload.idempotencyKey,
  })
  if (duplicate) {
    if (duplicate.idempotencyFingerprint !== fingerprint) {
      throw new MailboxFoundationError(
        'IDEMPOTENCY_CONFLICT',
        'The idempotency key is already bound to a different mailbox message.'
      )
    }
    return { outcome: 'deduplicated', message: duplicate, replyWait: null, replyTarget: null }
  }

  const [senderMembership, recipientMembership] = await Promise.all([
    ports.eligibility.loadActiveMembership({
      tenantId: context.tenantId,
      employeeId: context.actorEmployeeId,
    }),
    ports.eligibility.loadActiveMembership({
      tenantId: context.tenantId,
      employeeId: payload.recipientEmployeeId,
    }),
  ])
  assertAuthoritativeActiveMembership(senderMembership, {
    tenantId: context.tenantId,
    employeeId: context.actorEmployeeId,
  })
  assertAuthoritativeActiveMembership(recipientMembership, {
    tenantId: context.tenantId,
    employeeId: payload.recipientEmployeeId,
  })

  if (payload.relatedObjectRef) {
    const visibleToBoth = await Promise.all([
      ports.relatedObjects.isVisible({
        tenantId: context.tenantId,
        employeeId: context.actorEmployeeId,
        ref: payload.relatedObjectRef,
      }),
      ports.relatedObjects.isVisible({
        tenantId: context.tenantId,
        employeeId: payload.recipientEmployeeId,
        ref: payload.relatedObjectRef,
      }),
    ])
    if (!visibleToBoth.every(Boolean)) {
      throw new MailboxFoundationError(
        'RELATED_OBJECT_FORBIDDEN',
        'Related object must be visible to both mailbox participants in the tenant.'
      )
    }
  }

  let conversationId = input.messageId
  let replyTarget: Extract<MailboxSendPlan, { outcome: 'create' }>['replyTarget'] = null
  if (payload.replyToMessageId) {
    const parent = await ports.messages.findById({
      tenantId: context.tenantId,
      messageId: payload.replyToMessageId,
    })
    const isCorrelatedReply =
      parent !== null &&
      parent.senderEmployeeId === payload.recipientEmployeeId &&
      parent.recipientEmployeeId === context.actorEmployeeId
    if (!isCorrelatedReply) {
      throw new MailboxFoundationError(
        'REPLY_CORRELATION_INVALID',
        'Reply must target the opposite participant of an existing same-tenant message.'
      )
    }
    conversationId = parent.conversationId
    replyTarget = {
      conversationId: parent.conversationId,
      requestMessageId: parent.id,
      responseOwnerEmployeeId: parent.senderEmployeeId,
      respondingEmployeeId: context.actorEmployeeId,
      requestExpectsReply: parent.expectsReply,
    }
  }

  const message: MailboxMessageRecord = {
    id: input.messageId,
    tenantId: context.tenantId,
    senderEmployeeId: context.actorEmployeeId,
    recipientEmployeeId: payload.recipientEmployeeId,
    conversationId,
    replyToMessageId: payload.replyToMessageId,
    relatedObjectRef: payload.relatedObjectRef,
    kind: payload.kind,
    subject: payload.subject,
    body: payload.body,
    expectsReply: payload.expectsReply,
    priority: payload.priority,
    evidenceRefs: payload.evidenceRefs,
    artifactRefs: payload.artifactRefs,
    idempotencyKey: payload.idempotencyKey,
    idempotencyFingerprint: fingerprint,
    senderTeamConfigId: senderMembership.teamConfigId,
    senderTeamConfigVersion: senderMembership.teamConfigVersion,
    senderTeamConfigHash: senderMembership.teamConfigHash,
    recipientTeamConfigId: recipientMembership.teamConfigId,
    recipientTeamConfigVersion: recipientMembership.teamConfigVersion,
    recipientTeamConfigHash: recipientMembership.teamConfigHash,
    deliveryState: 'pending',
    interactionState: 'open',
    createdAt: input.createdAt,
  }

  return { outcome: 'create', message, replyWait: replyWaitFor(message), replyTarget }
}
