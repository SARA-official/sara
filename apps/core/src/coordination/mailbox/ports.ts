import type {
  AuthoritativeTeamMembership,
  MailboxMessageRecord,
  MailboxRelatedObjectRef,
} from './contracts'

/** Implementations must query the active version directly; cache/fallback results violate this port. */
export interface AuthoritativeTeamEligibilityPort {
  loadActiveMembership(input: {
    tenantId: string
    employeeId: string
  }): Promise<AuthoritativeTeamMembership | null>
}

export interface MailboxRelatedObjectAuthorizationPort {
  isVisible(input: {
    tenantId: string
    employeeId: string
    ref: MailboxRelatedObjectRef
  }): Promise<boolean>
}

export interface MailboxMessageRepositoryPort {
  findById(input: { tenantId: string; messageId: string }): Promise<MailboxMessageRecord | null>
  findBySenderIdempotencyKey(input: {
    tenantId: string
    senderEmployeeId: string
    idempotencyKey: string
  }): Promise<MailboxMessageRecord | null>
  insert(message: MailboxMessageRecord): Promise<void>
}

export interface MailboxReplyWaitRepositoryPort {
  insertRequestedWait(input: {
    tenantId: string
    senderEmployeeId: string
    messageId: string
    conversationId: string
    kind: 'message_reply'
    deadline: null
    escalation: 'notify'
    implicitTimer: false
  }): Promise<void>
  resolveByReply(input: {
    tenantId: string
    conversationId: string
    requestMessageId: string
    replyMessageId: string
  }): Promise<'resolved' | 'already_resolved' | 'not_found'>
}

export interface MailboxTransactionPorts {
  eligibility: AuthoritativeTeamEligibilityPort
  relatedObjects: MailboxRelatedObjectAuthorizationPort
  messages: MailboxMessageRepositoryPort
  replyWaits: MailboxReplyWaitRepositoryPort
}

export interface MailboxTransactionPort {
  withTransaction<T>(work: (ports: MailboxTransactionPorts) => Promise<T>): Promise<T>
}
