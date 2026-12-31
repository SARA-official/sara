export const MAILBOX_MESSAGE_KINDS = [
  'inform',
  'question',
  'blocker',
  'review_request',
  'handoff',
  'reply',
] as const

export const MAILBOX_PRIORITIES = ['low', 'normal', 'high'] as const

export const MAILBOX_RELATED_OBJECT_TYPES = [
  'task',
  'ai_chore',
  'agent_subprocess_dispatch',
  'agent_subprocess_result',
] as const

export const MAILBOX_DELIVERY_STATES = [
  'pending',
  'delivering',
  'delivered',
  'delivery_blocked',
] as const

export const MAILBOX_INTERACTION_STATES = ['open', 'acknowledged', 'replied', 'closed'] as const

export type MailboxMessageKind = (typeof MAILBOX_MESSAGE_KINDS)[number]
export type MailboxPriority = (typeof MAILBOX_PRIORITIES)[number]
export type MailboxRelatedObjectType = (typeof MAILBOX_RELATED_OBJECT_TYPES)[number]
export type MailboxDeliveryState = (typeof MAILBOX_DELIVERY_STATES)[number]
export type MailboxInteractionState = (typeof MAILBOX_INTERACTION_STATES)[number]

export interface MailboxRelatedObjectRef {
  type: MailboxRelatedObjectType
  id: string
}

/** Only model-controllable communication fields belong in this payload. */
export interface MailboxSendPayload {
  recipientEmployeeId: string
  replyToMessageId: string | null
  relatedObjectRef: MailboxRelatedObjectRef | null
  kind: MailboxMessageKind
  subject: string | null
  body: string
  expectsReply: boolean
  priority: MailboxPriority
  evidenceRefs: readonly string[]
  artifactRefs: readonly string[]
  idempotencyKey: string
}

/** Tenant and actor identity are authoritative runtime values, never payload fields. */
export interface MailboxMutationContext {
  tenantId: string
  actorEmployeeId: string
  principalType: 'agent'
  subprocessId: string | null
}

export interface AuthoritativeTeamMembership {
  tenantId: string
  employeeId: string
  agentStatus: 'active' | 'disabled' | 'archived'
  membershipEnabled: boolean
  teamConfigId: string
  teamConfigVersion: number
  teamConfigHash: string
  source: 'authoritative_store'
}

export interface MailboxMessageRecord {
  id: string
  tenantId: string
  senderEmployeeId: string
  recipientEmployeeId: string
  conversationId: string
  replyToMessageId: string | null
  relatedObjectRef: MailboxRelatedObjectRef | null
  kind: MailboxMessageKind
  subject: string | null
  body: string
  expectsReply: boolean
  priority: MailboxPriority
  evidenceRefs: readonly string[]
  artifactRefs: readonly string[]
  idempotencyKey: string
  idempotencyFingerprint: string
  senderTeamConfigId: string
  senderTeamConfigVersion: number
  senderTeamConfigHash: string
  recipientTeamConfigId: string
  recipientTeamConfigVersion: number
  recipientTeamConfigHash: string
  deliveryState: MailboxDeliveryState
  interactionState: MailboxInteractionState
  createdAt: string
}

export interface MessageReplyWaitRequest {
  kind: 'message_reply'
  payload: {
    conversationId: string
    messageId: string
  }
  deadline: null
  escalation: 'notify'
  implicitTimer: false
}

/** Exact server-derived request/reply binding. No model field can nominate the response owner. */
export interface MailboxReplyTarget {
  conversationId: string
  requestMessageId: string
  responseOwnerEmployeeId: string
  respondingEmployeeId: string
  requestExpectsReply: boolean
}

export type MailboxSendPlan =
  | {
      outcome: 'create'
      message: MailboxMessageRecord
      replyWait: MessageReplyWaitRequest | null
      replyTarget: MailboxReplyTarget | null
    }
  | {
      outcome: 'deduplicated'
      message: MailboxMessageRecord
      replyWait: null
      replyTarget: null
    }

export interface PrepareMailboxSendInput {
  context: MailboxMutationContext
  payload: MailboxSendPayload
  messageId: string
  createdAt: string
}

export interface MailboxDeliveryTransition {
  from: MailboxDeliveryState
  to: MailboxDeliveryState
}

export interface MailboxInteractionTransition {
  from: MailboxInteractionState
  to: MailboxInteractionState
}
