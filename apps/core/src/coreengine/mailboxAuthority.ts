import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'

import {
  MailboxFoundationError,
  mailboxIdempotencyFingerprint,
  prepareMailboxSend,
  teamMessageSendRequestSchema,
  toMailboxSendPayload,
  type MailboxMessageRecord,
  type MailboxMutationContext,
  type MailboxRelatedObjectRef,
  type MailboxReplyTarget,
  type MailboxTransactionPorts,
  type MessageReplyWaitRequest,
  type TeamMessageSendRequest,
} from '../coordination/mailbox'
import type {
  ContentRef,
  ReservedRuntimeEventType,
} from '../ai-employees/canonical/runtime/runtimeEvents'

export const COREENGINE_MAILBOX_SEND_INTENT = 'agent_coordination.message.send' as const
export const COREENGINE_MAILBOX_SEND_ACTION = 'message.send' as const

export interface CoreEngineMailboxSendCommand {
  tenantId: string
  actorEmployeeId: string
  activeHatId: string
  sessionId: string
  expectedSessionVersion: number
  runId: string
  runLeaseOwner: string
  runLeaseGeneration: number
  stepId: string
  toolCallId: string
  subprocessId: string | null
  request: TeamMessageSendRequest
}

export interface CoreEngineMailboxSendIntent {
  type: typeof COREENGINE_MAILBOX_SEND_INTENT
  command: CoreEngineMailboxSendCommand
}

export interface CoreEngineMailboxOriginSnapshot {
  tenantId: string
  actorEmployeeId: string
  activeHatId: string
  sessionId: string
  sessionVersion: number
  runId: string
  runLeaseOwner: string
  runLeaseGeneration: number
  runLeaseExpiresAt: string
  runFinishedAt: string | null
  stepId: string
  toolCallId: string
  subprocessId: string | null
  agentLoopVersion: 'canonical'
}

export interface CoreEngineMailboxRecipientSession {
  tenantId: string
  employeeId: string
  sessionId: string
  resolution: 'related_work' | 'employee_coordination'
}

export interface CoreEngineMailboxReplyWaitAction extends MessageReplyWaitRequest {
  requestId: string
  sessionId: string
  runId: string
  stepId: string
  toolCallId: string
  responseOwnerEmployeeId: string
  expectedSessionVersion: number
}

export interface CoreEngineMailboxReplyResolutionAction extends MailboxReplyTarget {
  replyMessageId: string
}

export interface CoreEngineMailboxAuthoritativeEvent {
  eventId: string
  sessionId: string
  eventType: Extract<ReservedRuntimeEventType, 'team.message.sent' | 'team.message.replied'>
  dedupeKey: string
  contentRef: ContentRef & { ref_kind: 'coordination_message' }
}

export interface CoreEngineMailboxSendAction {
  type: typeof COREENGINE_MAILBOX_SEND_ACTION
  mode: 'send' | 'reply'
  actionLogId: string
  idempotencyKey: string
  correlationId: string
  message: MailboxMessageRecord
  recipientSession: CoreEngineMailboxRecipientSession
  replyWait: CoreEngineMailboxReplyWaitAction | null
  senderPark: {
    sessionId: string
    expectedSessionVersion: number
    reason: 'message_reply'
  } | null
  replyResolution: CoreEngineMailboxReplyResolutionAction | null
  authoritativeEvents: readonly CoreEngineMailboxAuthoritativeEvent[]
  policyEvidence: {
    decision: 'allow'
    policy_key: 'core.agent_coordination.message.send.v1'
    authority: 'coreengine'
    actor_employee_id: string
    recipient_employee_id: string
  }
}

export interface PersistedCoreEngineMailboxSend {
  actionLogId: string
  message: MailboxMessageRecord
  recipientSessionId: string
  replyWaitRequestId: string | null
}

/**
 * One implementation must own the real transaction. `messages.findBySenderIdempotencyKey` must
 * serialize the sender/idempotency namespace (or use the unique constraint as its equivalent), so
 * concurrent identical calls cannot both reach `persistSend` successfully.
 */
export interface CoreEngineMailboxTransaction extends MailboxTransactionPorts {
  loadPersistedSend(input: {
    tenantId: string
    messageId: string
  }): Promise<PersistedCoreEngineMailboxSend | null>
  loadOriginSnapshot(
    command: CoreEngineMailboxSendCommand
  ): Promise<CoreEngineMailboxOriginSnapshot | null>
  resolveRecipientSession(input: {
    tenantId: string
    recipientEmployeeId: string
    relatedObjectRef: MailboxRelatedObjectRef | null
  }): Promise<CoreEngineMailboxRecipientSession | null>
  /**
   * Atomic durable unit: message, optional reply wait + sender park, optional exact reply
   * resolution, action_log, and all listed ref-only authoritative events.
   */
  persistSend(input: {
    intent: CoreEngineMailboxSendIntent
    action: CoreEngineMailboxSendAction
    origin: CoreEngineMailboxOriginSnapshot
  }): Promise<void>
}

export interface CoreEngineMailboxTransactionPort {
  transaction<T>(operation: (trx: CoreEngineMailboxTransaction) => Promise<T>): Promise<T>
}

export interface CoreEngineMailboxPostCommitPort {
  /** Idempotent optimization only. Heartbeat must recover committed pending delivery. */
  scheduleCommittedDelivery(input: {
    tenantId: string
    messageId: string
    recipientSessionId: string
    eventIds: readonly string[]
    idempotencyKey: string
  }): Promise<void>
}

export type CoreEngineMailboxRejectionCode =
  | 'MAILBOX_CONTRACT_INVALID'
  | 'MAILBOX_FEATURE_DISABLED'
  | 'MAILBOX_IDEMPOTENCY_MISMATCH'
  | 'MAILBOX_PRINCIPAL_FORBIDDEN'
  | 'MAILBOX_POLICY_DENIED'
  | 'MAILBOX_REPLY_CORRELATION_INVALID'
  | 'MAILBOX_RUNTIME_FENCE_MISMATCH'
  | 'MAILBOX_TARGET_SESSION_UNAVAILABLE'

export type CoreEngineMailboxSendResult =
  | {
      status: 'accepted' | 'duplicate'
      actionLogId: string
      messageId: string
      conversationId: string
      replyWaitOpened: boolean
      idempotencyKey: string
      correlationId: string
      deliveryNotification: 'scheduled' | 'deferred' | 'not_needed'
    }
  | {
      status: 'rejected'
      code: CoreEngineMailboxRejectionCode
      message: string
      idempotencyKey: string
      correlationId: string
    }

export interface CoreEngineMailboxAuthorityOptions {
  /** Must remain false until the DRAFT schema, P07/P08 seams, and Kysely port are integrated. */
  creationReady: boolean
  transactionPort?: CoreEngineMailboxTransactionPort
  postCommitPort?: CoreEngineMailboxPostCommitPort
  now?: () => Date
  idFactory?: () => string
}

const uuid = z.string().uuid()
const runtimeIdentitySchema = z
  .object({
    tenantId: uuid,
    actorEmployeeId: uuid,
    activeHatId: uuid,
    sessionId: uuid,
    expectedSessionVersion: z.number().int().nonnegative(),
    runId: uuid,
    runLeaseOwner: z.string().trim().min(1).max(256),
    runLeaseGeneration: z.number().int().positive(),
    stepId: uuid,
    toolCallId: z.string().trim().min(1).max(256),
    subprocessId: uuid.nullable(),
  })
  .strict()

function canonicalJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => canonicalJsonValue(item))
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
        .map((key) => [key, canonicalJsonValue((value as Record<string, unknown>)[key])])
    )
  }
  return value
}

export function canonicalMailboxJson(value: unknown): string {
  const encoded = JSON.stringify(canonicalJsonValue(value))
  if (encoded === undefined) throw new Error('MAILBOX_CONTRACT_INVALID: value is not JSON')
  return encoded
}

export function coreEngineMailboxIdempotencyKey(command: CoreEngineMailboxSendCommand): string {
  return createHash('sha256')
    .update(
      canonicalMailboxJson({
        authority: 'coreengine.agent_coordination.message.send.v1',
        tenant_id: command.tenantId,
        actor_employee_id: command.actorEmployeeId,
        session_id: command.sessionId,
        session_version: command.expectedSessionVersion,
        run_id: command.runId,
        run_lease_generation: command.runLeaseGeneration,
        step_id: command.stepId,
        tool_call_id: command.toolCallId,
        request: command.request,
      })
    )
    .digest('hex')
}

export function coreEngineMailboxCorrelationId(command: CoreEngineMailboxSendCommand): string {
  return `${command.runId}:${command.stepId}:${command.toolCallId}`
}

function rejected(
  command: CoreEngineMailboxSendCommand,
  code: CoreEngineMailboxRejectionCode,
  message: string,
  idempotencyKey: string,
  correlationId: string
): Extract<CoreEngineMailboxSendResult, { status: 'rejected' }> {
  return { status: 'rejected', code, message, idempotencyKey, correlationId }
}

const INVALID_MAILBOX_COMMAND_IDEMPOTENCY_KEY = createHash('sha256')
  .update('coreengine.agent_coordination.team_message_send.invalid-contract.v1')
  .digest('hex')
const INVALID_MAILBOX_COMMAND_CORRELATION_ID = 'invalid-mailbox-command'

function foundationRejectionCode(error: MailboxFoundationError): CoreEngineMailboxRejectionCode {
  switch (error.code) {
    case 'INVALID_INPUT':
      return 'MAILBOX_CONTRACT_INVALID'
    case 'SUBPROCESS_PROHIBITED':
      return 'MAILBOX_PRINCIPAL_FORBIDDEN'
    case 'REPLY_CORRELATION_INVALID':
      return 'MAILBOX_REPLY_CORRELATION_INVALID'
    case 'IDEMPOTENCY_CONFLICT':
      return 'MAILBOX_IDEMPOTENCY_MISMATCH'
    default:
      return 'MAILBOX_POLICY_DENIED'
  }
}

function validateOriginFence(
  command: CoreEngineMailboxSendCommand,
  snapshot: CoreEngineMailboxOriginSnapshot,
  now: Date
): string | null {
  if (
    snapshot.tenantId !== command.tenantId ||
    snapshot.actorEmployeeId !== command.actorEmployeeId ||
    snapshot.activeHatId !== command.activeHatId ||
    snapshot.sessionId !== command.sessionId ||
    snapshot.sessionVersion !== command.expectedSessionVersion ||
    snapshot.runId !== command.runId ||
    snapshot.runLeaseOwner !== command.runLeaseOwner ||
    snapshot.runLeaseGeneration !== command.runLeaseGeneration ||
    snapshot.stepId !== command.stepId ||
    snapshot.toolCallId !== command.toolCallId ||
    snapshot.subprocessId !== command.subprocessId
  ) {
    return 'tenant, actor, session, run lease generation, step, and tool-call fence must match exactly'
  }
  if (snapshot.agentLoopVersion !== 'canonical' || snapshot.subprocessId !== null) {
    return 'mailbox send requires the canonical employee loop and forbids subprocess execution'
  }
  const leaseExpiresAt = Date.parse(snapshot.runLeaseExpiresAt)
  if (
    snapshot.runFinishedAt !== null ||
    !Number.isFinite(leaseExpiresAt) ||
    leaseExpiresAt <= now.getTime()
  ) {
    return 'origin run must be unfinished and its exact generation lease must be unexpired'
  }
  return null
}

function exactPersistedReplay(
  persisted: PersistedCoreEngineMailboxSend,
  command: CoreEngineMailboxSendCommand,
  idempotencyKey: string
): boolean {
  const expectedPayload = toMailboxSendPayload(command.request, idempotencyKey)
  return (
    persisted.message.tenantId === command.tenantId &&
    persisted.message.senderEmployeeId === command.actorEmployeeId &&
    persisted.message.idempotencyKey === idempotencyKey &&
    persisted.message.idempotencyFingerprint === mailboxIdempotencyFingerprint(expectedPayload) &&
    (persisted.replyWaitRequestId !== null) === persisted.message.expectsReply
  )
}

function makeAuthoritativeEvents(input: {
  idFactory: () => string
  message: MailboxMessageRecord
  recipientSessionId: string
  replyTarget: MailboxReplyTarget | null
}): CoreEngineMailboxAuthoritativeEvent[] {
  const contentRef = {
    ref_kind: 'coordination_message' as const,
    ref_id: input.message.id,
  }
  const events: CoreEngineMailboxAuthoritativeEvent[] = [
    {
      eventId: input.idFactory(),
      sessionId: input.recipientSessionId,
      eventType: 'team.message.sent',
      dedupeKey: `team.message.sent:${input.message.id}`,
      contentRef,
    },
  ]
  if (input.replyTarget) {
    events.push({
      eventId: input.idFactory(),
      sessionId: input.recipientSessionId,
      eventType: 'team.message.replied',
      dedupeKey: `team.message.replied:${input.replyTarget.requestMessageId}:${input.message.id}`,
      contentRef,
    })
  }
  return events
}

function buildReplyWait(input: {
  idFactory: () => string
  command: CoreEngineMailboxSendCommand
  wait: MessageReplyWaitRequest | null
}): CoreEngineMailboxReplyWaitAction | null {
  if (!input.wait) return null
  return {
    ...input.wait,
    requestId: input.idFactory(),
    sessionId: input.command.sessionId,
    runId: input.command.runId,
    stepId: input.command.stepId,
    toolCallId: input.command.toolCallId,
    responseOwnerEmployeeId: input.command.actorEmployeeId,
    expectedSessionVersion: input.command.expectedSessionVersion,
  }
}

type MailboxSuccessResult = Exclude<CoreEngineMailboxSendResult, { status: 'rejected' }>

type AcceptedTransactionResult = Omit<MailboxSuccessResult, 'status' | 'deliveryNotification'> & {
  status: 'accepted'
  deliveryNotification: 'deferred'
  postCommit: Parameters<CoreEngineMailboxPostCommitPort['scheduleCommittedDelivery']>[0]
}

/**
 * Typed CoreEngine intent -> policy -> action authority for model-selected employee communication.
 * It owns no database implementation and never invokes the agent loop.
 */
export class CoreEngineMailboxAuthority {
  constructor(private readonly options: CoreEngineMailboxAuthorityOptions) {}

  async execute(intent: CoreEngineMailboxSendIntent): Promise<CoreEngineMailboxSendResult> {
    if (intent.type !== COREENGINE_MAILBOX_SEND_INTENT) {
      throw new Error('COREENGINE_MAILBOX_INTENT_UNSUPPORTED')
    }

    const parsedRequest = teamMessageSendRequestSchema.safeParse(intent.command.request)
    const identity = runtimeIdentitySchema.safeParse({
      tenantId: intent.command.tenantId,
      actorEmployeeId: intent.command.actorEmployeeId,
      activeHatId: intent.command.activeHatId,
      sessionId: intent.command.sessionId,
      expectedSessionVersion: intent.command.expectedSessionVersion,
      runId: intent.command.runId,
      runLeaseOwner: intent.command.runLeaseOwner,
      runLeaseGeneration: intent.command.runLeaseGeneration,
      stepId: intent.command.stepId,
      toolCallId: intent.command.toolCallId,
      subprocessId: intent.command.subprocessId,
    })
    if (!parsedRequest.success || !identity.success) {
      const issue = !parsedRequest.success
        ? parsedRequest.error.issues[0]
        : !identity.success
          ? identity.error.issues[0]
          : undefined
      return rejected(
        intent.command,
        'MAILBOX_CONTRACT_INVALID',
        issue?.message ?? 'invalid mailbox command',
        INVALID_MAILBOX_COMMAND_IDEMPOTENCY_KEY,
        INVALID_MAILBOX_COMMAND_CORRELATION_ID
      )
    }
    const command = { ...intent.command, request: parsedRequest.data }
    const idempotencyKey = coreEngineMailboxIdempotencyKey(command)
    const correlationId = coreEngineMailboxCorrelationId(command)
    const context: MailboxMutationContext = {
      tenantId: command.tenantId,
      actorEmployeeId: command.actorEmployeeId,
      principalType: 'agent',
      subprocessId: command.subprocessId,
    }
    if (command.subprocessId !== null) {
      return rejected(
        command,
        'MAILBOX_PRINCIPAL_FORBIDDEN',
        'subprocess principals cannot send employee mailbox messages',
        idempotencyKey,
        correlationId
      )
    }
    if (!this.options.creationReady || !this.options.transactionPort) {
      return rejected(
        command,
        'MAILBOX_FEATURE_DISABLED',
        'employee mailbox creation is disabled until its schema, P07/P08 seams, and Kysely transaction port are integrated',
        idempotencyKey,
        correlationId
      )
    }

    const now = this.options.now?.() ?? new Date()
    const idFactory = this.options.idFactory ?? randomUUID
    const transactionResult = await this.options.transactionPort.transaction(async (trx) => {
      let plan
      try {
        plan = await prepareMailboxSend(trx, {
          context,
          payload: toMailboxSendPayload(command.request, idempotencyKey),
          messageId: idFactory(),
          createdAt: now.toISOString(),
        })
      } catch (error) {
        if (error instanceof MailboxFoundationError) {
          return rejected(
            command,
            foundationRejectionCode(error),
            error.message,
            idempotencyKey,
            correlationId
          )
        }
        throw error
      }

      if (plan.outcome === 'deduplicated') {
        const persisted = await trx.loadPersistedSend({
          tenantId: command.tenantId,
          messageId: plan.message.id,
        })
        if (!persisted || !exactPersistedReplay(persisted, command, idempotencyKey)) {
          return rejected(
            command,
            'MAILBOX_IDEMPOTENCY_MISMATCH',
            'persisted mailbox send is missing its exact action-log or request binding',
            idempotencyKey,
            correlationId
          )
        }
        return {
          status: 'duplicate' as const,
          actionLogId: persisted.actionLogId,
          messageId: persisted.message.id,
          conversationId: persisted.message.conversationId,
          replyWaitOpened: persisted.replyWaitRequestId !== null,
          idempotencyKey,
          correlationId,
          deliveryNotification: 'not_needed' as const,
        }
      }

      const origin = await trx.loadOriginSnapshot(command)
      if (!origin) {
        return rejected(
          command,
          'MAILBOX_RUNTIME_FENCE_MISMATCH',
          'authoritative origin session state is unavailable',
          idempotencyKey,
          correlationId
        )
      }
      const fenceError = validateOriginFence(command, origin, now)
      if (fenceError) {
        return rejected(
          command,
          'MAILBOX_RUNTIME_FENCE_MISMATCH',
          fenceError,
          idempotencyKey,
          correlationId
        )
      }

      const recipientSession = await trx.resolveRecipientSession({
        tenantId: command.tenantId,
        recipientEmployeeId: plan.message.recipientEmployeeId,
        relatedObjectRef: plan.message.relatedObjectRef,
      })
      if (
        !recipientSession ||
        recipientSession.tenantId !== command.tenantId ||
        recipientSession.employeeId !== plan.message.recipientEmployeeId
      ) {
        return rejected(
          command,
          'MAILBOX_TARGET_SESSION_UNAVAILABLE',
          'no exact same-tenant recipient session could be resolved',
          idempotencyKey,
          correlationId
        )
      }

      const actionLogId = idFactory()
      const replyWait = buildReplyWait({ idFactory, command, wait: plan.replyWait })
      const authoritativeEvents = makeAuthoritativeEvents({
        idFactory,
        message: plan.message,
        recipientSessionId: recipientSession.sessionId,
        replyTarget: plan.replyTarget,
      })
      const action: CoreEngineMailboxSendAction = {
        type: COREENGINE_MAILBOX_SEND_ACTION,
        mode: plan.replyTarget ? 'reply' : 'send',
        actionLogId,
        idempotencyKey,
        correlationId,
        message: plan.message,
        recipientSession,
        replyWait,
        senderPark: replyWait
          ? {
              sessionId: command.sessionId,
              expectedSessionVersion: command.expectedSessionVersion,
              reason: 'message_reply',
            }
          : null,
        replyResolution: plan.replyTarget?.requestExpectsReply
          ? { ...plan.replyTarget, replyMessageId: plan.message.id }
          : null,
        authoritativeEvents,
        policyEvidence: {
          decision: 'allow',
          policy_key: 'core.agent_coordination.message.send.v1',
          authority: 'coreengine',
          actor_employee_id: command.actorEmployeeId,
          recipient_employee_id: plan.message.recipientEmployeeId,
        },
      }
      await trx.persistSend({
        intent: { type: COREENGINE_MAILBOX_SEND_INTENT, command },
        action,
        origin,
      })

      return {
        status: 'accepted' as const,
        actionLogId,
        messageId: plan.message.id,
        conversationId: plan.message.conversationId,
        replyWaitOpened: replyWait !== null,
        idempotencyKey,
        correlationId,
        deliveryNotification: 'deferred' as const,
        postCommit: {
          tenantId: command.tenantId,
          messageId: plan.message.id,
          recipientSessionId: recipientSession.sessionId,
          eventIds: authoritativeEvents.map((event) => event.eventId),
          idempotencyKey,
        },
      } satisfies AcceptedTransactionResult
    })

    if (transactionResult.status !== 'accepted') return transactionResult
    const { postCommit, ...result } = transactionResult
    if (!this.options.postCommitPort) return result
    try {
      await this.options.postCommitPort.scheduleCommittedDelivery(postCommit)
      return { ...result, deliveryNotification: 'scheduled' }
    } catch {
      // The business transaction already committed. Heartbeat owns recovery of pending delivery.
      return { ...result, deliveryNotification: 'deferred' }
    }
  }
}

// The productive singleton (`coreEngineMailboxAuthority`, `creationReady: true`, bound to the
// real Kysely transaction port) is composed and exported from `./mailboxPersistencePorts` rather
// than from this file. That module already has to import the types and class defined here to
// implement `CoreEngineMailboxTransactionPort`; constructing the wired singleton here instead
// would make this module import back from that one, a circular dependency between the two files.
// See `mailboxPersistencePorts.ts`'s `composeMailboxAuthority` / `coreEngineMailboxAuthority`.
