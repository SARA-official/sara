import type { TaskLivenessProjection } from '../shared-work'

export const TEAM_READ_MODEL_VERSION = 'team_coordination_read.v1' as const
export const TASK_RESPONSIBILITY_READ_MODEL_VERSION = 'task_responsibility_read.v1' as const

export const TEAM_READ_API_PATHS = {
  overview: '/api/system/agent-runtime/team/overview',
  mailbox: '/api/system/agent-runtime/employees/:agentId/mailbox',
  taskCoordination: '/api/system/agent-runtime/tasks/:taskId/coordination',
  taskResponsibility: '/api/system/agent-runtime/tasks/:taskId/responsibility',
  subprocess: '/api/system/agent-runtime/subprocesses/:subprocessId',
  claimExplain: '/api/system/agent-runtime/claims/explain',
  /** Canonical P08 owner; P20 composes with this route and must not register a duplicate. */
  eventTail: '/api/agent-sessions/:sessionId/events',
} as const

export const TEAM_EVENT_TAIL_QUERY_KEYS = ['since', 'limit'] as const

export type CoordinationRef = `${string}:${string}`

export interface ReadPageQuery {
  readonly limit?: number
  readonly cursor?: string | null
}

export interface ReadPageInfo {
  readonly limit: number
  readonly nextCursor: string | null
}

export interface TeamReadAuthorizationContext {
  /** Resolved by authenticated server middleware; never copied from request query/body input. */
  readonly tenantId: string
  readonly actorId: string
}

export const TEAM_CAPABILITIES = [
  'subprocess',
  'employee_mailbox',
  'employee_delegation',
  'team_gates',
  'team_self_claim',
] as const
export type TeamCapability = (typeof TEAM_CAPABILITIES)[number]

export interface CapabilityProducerAvailability {
  readonly capability: TeamCapability
  readonly producerId: string
  readonly featureEnabled: boolean
  readonly authorityReady: boolean
  readonly producerAvailable: boolean
  readonly projectionReady: boolean
}

export type CapabilityPresence = Readonly<Record<TeamCapability, boolean>>

export interface EmployeeProjectionSource {
  readonly tenantId: string
  readonly employeeId: string
  readonly displayName: string
  readonly roleKey: string
  readonly state: 'active' | 'disabled' | 'archived'
  readonly activeWorkRefs: readonly CoordinationRef[]
}

export interface DelegatedWorkProjectionSource {
  readonly tenantId: string
  readonly delegationRef: CoordinationRef
  readonly workRef: CoordinationRef
  readonly parentWorkRef: CoordinationRef
  readonly requesterEmployeeId: string
  readonly responsibleEmployeeId: string
  readonly reviewerEmployeeId: string | null
  readonly responseOwnerEmployeeId: string
  readonly state:
    | 'pending'
    | 'in_progress'
    | 'waiting'
    | 'review'
    | 'completed'
    | 'failed'
    | 'cancelled'
  readonly resultRefs: readonly CoordinationRef[]
}

export interface SubprocessProjectionSource {
  readonly tenantId: string
  readonly subprocessRef: CoordinationRef
  readonly ownerEmployeeId: string
  readonly workRef: CoordinationRef
  readonly parentSubprocessRef: CoordinationRef | null
  readonly state: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'delivery_blocked'
  readonly resultRef: CoordinationRef | null
  readonly deliveryState: 'not_ready' | 'pending' | 'delivering' | 'delivered' | 'delivery_blocked'
  readonly deliveryBlockedReasonCode: string | null
}

export interface SubprocessTreeNodeDto {
  readonly kind: 'subprocess'
  readonly subprocessRef: CoordinationRef
  readonly ownerEmployeeId: string
  readonly workRef: CoordinationRef
  readonly state: SubprocessProjectionSource['state']
  readonly resultRef: CoordinationRef | null
  readonly deliveryState: SubprocessProjectionSource['deliveryState']
  readonly deliveryBlockedReasonCode: string | null
  readonly children: readonly SubprocessTreeNodeDto[]
}

export interface DelegatedWorkDto {
  readonly kind: 'delegated_work'
  readonly delegationRef: CoordinationRef
  readonly workRef: CoordinationRef
  readonly parentWorkRef: CoordinationRef
  readonly requesterEmployeeId: string
  readonly responsibleEmployeeId: string
  readonly reviewerEmployeeId: string | null
  readonly responseOwnerEmployeeId: string
  readonly state: DelegatedWorkProjectionSource['state']
  readonly resultRefs: readonly CoordinationRef[]
}

export interface TeamEmployeeDto {
  readonly kind: 'employee'
  readonly employeeId: string
  readonly displayName: string
  readonly roleKey: string
  readonly state: EmployeeProjectionSource['state']
  readonly activeWorkRefs: readonly CoordinationRef[]
  readonly delegatedWork: readonly DelegatedWorkDto[]
  readonly subprocesses: readonly SubprocessTreeNodeDto[]
}

export interface TeamOverviewDto {
  readonly schemaVersion: typeof TEAM_READ_MODEL_VERSION
  readonly tenantId: string
  readonly employees: readonly TeamEmployeeDto[]
  readonly capabilities: CapabilityPresence
  readonly pageInfo: ReadPageInfo
}

export interface MessageReplyWaitProjectionSource {
  readonly waitRef: CoordinationRef
  readonly state: 'open' | 'resolved' | 'expired' | 'cancelled'
  readonly deadlineAt: string | null
  readonly escalation: 'notify'
}

export interface MailboxMessageProjectionSource {
  readonly tenantId: string
  readonly messageRef: CoordinationRef
  readonly conversationRef: CoordinationRef
  readonly senderEmployeeId: string
  readonly recipientEmployeeId: string
  readonly kind: 'inform' | 'question' | 'blocker' | 'review_request' | 'handoff' | 'reply'
  readonly safeDisplayText: string
  readonly interactionState: 'open' | 'acknowledged' | 'replied' | 'closed'
  readonly deliveryState: 'pending' | 'delivering' | 'delivered' | 'delivery_blocked'
  readonly deliveryBlockedReasonCode: string | null
  readonly expectsReply: boolean
  readonly replyWait: MessageReplyWaitProjectionSource | null
  readonly createdAt: string
  readonly relatedObjectRef: CoordinationRef | null
}

export interface MailboxConversationDto {
  readonly conversationRef: CoordinationRef
  readonly participantEmployeeIds: readonly string[]
  readonly messages: readonly Omit<MailboxMessageProjectionSource, 'tenantId' | 'conversationRef'>[]
}

export interface EmployeeMailboxDto {
  readonly schemaVersion: typeof TEAM_READ_MODEL_VERSION
  readonly tenantId: string
  readonly employeeId: string
  readonly conversations: readonly MailboxConversationDto[]
  readonly pageInfo: ReadPageInfo
}

export interface TaskDependencyProjectionSource {
  readonly dependencyRef: CoordinationRef
  readonly state: 'open' | 'resolved' | 'failed' | 'cancelled'
  readonly blockingReasonCode: string | null
}

export interface TaskCoordinationBaseProjectionSource {
  readonly tenantId: string
  readonly taskRef: CoordinationRef
  readonly requesterEmployeeId: string
  readonly responsibleEmployeeId: string
  readonly reviewerEmployeeId: string | null
  readonly responseOwnerEmployeeId: string
  readonly delegatedChildRefs: readonly CoordinationRef[]
  readonly subprocessRefs: readonly CoordinationRef[]
  readonly waits: readonly {
    readonly waitRef: CoordinationRef
    readonly kind: string
    readonly state: 'open' | 'resolved' | 'expired' | 'cancelled'
  }[]
  readonly results: readonly {
    readonly resultRef: CoordinationRef
    readonly state: 'pending' | 'delivered' | 'delivery_blocked' | 'incorporated'
  }[]
  readonly dependencies: readonly TaskDependencyProjectionSource[]
  readonly review: {
    readonly reviewRef: CoordinationRef
    readonly state: 'requested' | 'accepted' | 'revision_requested'
    readonly blockerRefs: readonly CoordinationRef[]
  } | null
  readonly completionBlockers: readonly {
    readonly code: string
    readonly ref: CoordinationRef
  }[]
  readonly claimBlockers: readonly {
    readonly code: string
    readonly ref: CoordinationRef
  }[]
}

export interface TaskCoordinationProjectionSource extends TaskCoordinationBaseProjectionSource {
  readonly liveness: TaskLivenessProjection
}

export interface TaskCoordinationDto extends TaskCoordinationProjectionSource {
  readonly schemaVersion: typeof TEAM_READ_MODEL_VERSION
}

/** Persisted Task responsibility only; deliberately does not synthesize a P19 snapshot. */
export interface TaskResponsibilityReadDto {
  readonly schemaVersion: typeof TASK_RESPONSIBILITY_READ_MODEL_VERSION
  readonly tenantId: string
  readonly taskRef: `task:${string}`
  readonly mandate: {
    readonly responsibilityRef: `responsibility:${string}`
    readonly responsibleEmployeeId: string
    readonly mandateVersion: number
  } | null
}

export interface SubprocessDetailDto {
  readonly schemaVersion: typeof TEAM_READ_MODEL_VERSION
  readonly tenantId: string
  readonly subprocess: SubprocessTreeNodeDto
  readonly requesterEmployeeId: string
  readonly responseOwnerEmployeeId: string
  readonly reportingLine: readonly [
    { readonly kind: 'subprocess'; readonly ref: CoordinationRef },
    { readonly kind: 'employee'; readonly employeeId: string },
    { readonly kind: 'response_owner'; readonly employeeId: string },
  ]
}

export interface ClaimCandidateProjectionSource {
  readonly tenantId: string
  readonly employeeId: string
  readonly taskRef: CoordinationRef
  readonly routingKeys: readonly string[]
  readonly eligibilityReasons: readonly string[]
  readonly blockingReasons: readonly string[]
  readonly priority: number
  readonly dueAt: string | null
  readonly expectedUpdatedAt: string
}

export interface ClaimCandidateDto extends Omit<
  ClaimCandidateProjectionSource,
  'tenantId' | 'employeeId'
> {
  readonly kind: 'shared_work_candidate'
  readonly claimAvailable: boolean
}

export interface ClaimExplanationDto {
  readonly schemaVersion: typeof TEAM_READ_MODEL_VERSION
  readonly tenantId: string
  readonly employeeId: string
  readonly capabilityAvailable: boolean
  readonly candidates: readonly ClaimCandidateDto[]
  readonly pageInfo: ReadPageInfo
}

export interface RefOnlyEventProjectionSource {
  readonly tenantId: string
  readonly sequence: number
  readonly eventId: string
  readonly eventType: string
  readonly subjectRef: CoordinationRef
  readonly occurredAt: string
}

export interface OrderedEventTailDto {
  readonly schemaVersion: typeof TEAM_READ_MODEL_VERSION
  readonly tenantId: string
  readonly afterSequence: number
  readonly events: readonly Omit<RefOnlyEventProjectionSource, 'tenantId'>[]
  readonly nextAfterSequence: number
}

export class TeamReadModelError extends Error {
  constructor(
    readonly code:
      | 'READ_MODEL_TENANT_MISMATCH'
      | 'READ_MODEL_UNAUTHORIZED'
      | 'READ_MODEL_NOT_FOUND'
      | 'READ_MODEL_INVALID_QUERY'
      | 'READ_MODEL_INVALID_SOURCE'
      | 'READ_MODEL_SOURCE_CONFLICT'
      | 'READ_MODEL_MAILBOX_SUBJECT_MISMATCH'
      | 'READ_MODEL_REPLY_WAIT_INVALID'
      | 'READ_MODEL_SUBPROCESS_ORPHAN'
      | 'READ_MODEL_SUBPROCESS_OWNER_MISMATCH'
      | 'READ_MODEL_SUBPROCESS_CYCLE'
      | 'READ_MODEL_EVENT_CONFLICT'
      | 'READ_MODEL_EVENT_GAP',
    message: string
  ) {
    super(message)
    this.name = 'TeamReadModelError'
  }
}
