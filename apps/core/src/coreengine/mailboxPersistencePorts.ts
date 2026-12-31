import {
  lockAgentSession,
  lockAgentSessionRun,
  getFencedAgentSessionStep,
  getMailboxRecipientSession,
  getAgentSessionEmployee,
} from '../db/repositories/agentSession'
import { auditLogService } from '../services/logging/AuditLogService'
import { randomUUID } from 'node:crypto'

import { sql, type Kysely, type RawBuilder, type Transaction } from 'kysely'

import { getDatabase, type Database } from '../config/database'
import type {
  AuthoritativeTeamMembership,
  MailboxMessageRecord,
  MailboxRelatedObjectRef,
} from '../coordination/mailbox'
import {
  DEFAULT_MAILBOX_DELIVERY_RETRY_POLICY,
  mailboxDeliveryRetryExhausted,
  resolveMailboxDeliveryRetryDelayMs,
  type MailboxDeliveryRetryPolicy,
} from '../coordination/mailbox'
import {
  COREENGINE_MAILBOX_SEND_ACTION,
  COREENGINE_MAILBOX_SEND_INTENT,
  CoreEngineMailboxAuthority,
  type CoreEngineMailboxPostCommitPort,
  type CoreEngineMailboxOriginSnapshot,
  type CoreEngineMailboxRecipientSession,
  type CoreEngineMailboxSendAction,
  type CoreEngineMailboxSendCommand,
  type CoreEngineMailboxSendIntent,
  type CoreEngineMailboxTransaction,
  type CoreEngineMailboxTransactionPort,
  type PersistedCoreEngineMailboxSend,
} from './mailboxAuthority'

/**
 * Real Kysely persistence for the P16 employee mailbox send path
 * (`team_message_send` / `CoreEngineMailboxAuthority`).
 *
 * Modeled on `subprocessPersistencePorts.ts`, but — per the design plan this implements
 * (`E10-mailbox-delegation-first-step.md`) — carried all the way to a bound, `creationReady: true`
 * singleton, not left composed-but-unwired. The scope is the send path only:
 *
 *   - `AuthoritativeTeamEligibilityPort` is a thin read over the already-productive
 *     `team_config` / `agent_team_membership` tables (`TeamConfigService.ts` reads the same
 *     tables; this is a per-employee membership lookup, not a new team data source).
 *   - `MailboxRelatedObjectAuthorizationPort` is a real, minimal scope check per related-object
 *     type (task assignee/creator, ai_chore owner, subprocess dispatch/result owner) — not a
 *     blanket `true`.
 *   - `MailboxMessageRepositoryPort` / `MailboxReplyWaitRepositoryPort` are real tables from
 *     `database/migrations/V20260918050000__mailbox_send_path_foundation.sql`.
 *   - `CoreEngineMailboxTransaction.persistSend` is the one atomic write: action-log journal,
 *     message row, optional reply-wait row, optional reply resolution, and ref-only recipient
 *     notification events.
 *
 * Two things are deliberately NOT built here, named explicitly rather than left silent:
 *
 *   - `action.senderPark` (the sender's own session pausing to await a reply) has no backing
 *     table. The generic P07 wait/park mechanism (`agent_session_wait`,
 *     `WaitRequestService.ts`) is itself unreachable today — no `database/migrations/*.sql`
 *     applies it — and standing it up is separate, larger work than this send-path step (see the
 *     design plan's exclusion list, section 3). `persistMailboxSendInTransaction` below does not
 *     touch `agent_session` state for the sender.
 *   - The recipient notification events ('team.message.sent' / 'team.message.replied') are
 *     `ReservedRuntimeEventType` members with no governed emitter
 *     (`assertEmittableRuntimeEventType` in `runtime/runtimeEvents.ts` throws
 *     `ReservedRuntimeEventTypeError` for them). This authority owns its own ref-only durable
 *     write into `agent_session_event` instead of routing through that gate — see
 *     `persistMailboxSendInTransaction` for the exact shape it writes, matched to what
 *     `persistRuntimeEventInTransaction` itself inserts today. No fanout/live-stream/replay
 *     wiring is added; that is the P08 reserved-type step named in the design plan as deferred.
 */

function jsonValue<T>(value: T): RawBuilder<T> {
  const serialized = JSON.stringify(value)
  if (serialized === undefined) {
    throw new Error('MAILBOX_CONTRACT_INVALID: value is not JSON-serializable')
  }
  return sql<T>`${serialized}::jsonb`
}

/* ----------------------------------------------------------------------------------------------
 * Row <-> contract mapping
 * -------------------------------------------------------------------------------------------- */

interface MailboxMessageRow {
  id: string
  tenant_id: string
  sender_employee_id: string
  recipient_employee_id: string
  recipient_session_id: string | null
  conversation_id: string
  reply_to_message_id: string | null
  related_object_type: string | null
  related_object_id: string | null
  kind: string
  subject: string | null
  body: string
  expects_reply: boolean
  priority: string
  evidence_refs_json: unknown
  artifact_refs_json: unknown
  idempotency_key: string
  idempotency_fingerprint: string
  sender_team_config_id: string
  sender_team_config_version: number
  sender_team_config_hash: string
  recipient_team_config_id: string
  recipient_team_config_version: number
  recipient_team_config_hash: string
  action_log_id: string | null
  delivery_state: string
  interaction_state: string
  created_at: Date
}

function mailboxMessageRecordFromRow(row: MailboxMessageRow): MailboxMessageRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    senderEmployeeId: row.sender_employee_id,
    recipientEmployeeId: row.recipient_employee_id,
    conversationId: row.conversation_id,
    replyToMessageId: row.reply_to_message_id,
    relatedObjectRef:
      row.related_object_type !== null && row.related_object_id !== null
        ? {
            type: row.related_object_type as MailboxRelatedObjectRef['type'],
            id: row.related_object_id,
          }
        : null,
    kind: row.kind as MailboxMessageRecord['kind'],
    subject: row.subject,
    body: row.body,
    expectsReply: row.expects_reply,
    priority: row.priority as MailboxMessageRecord['priority'],
    evidenceRefs: Array.isArray(row.evidence_refs_json) ? (row.evidence_refs_json as string[]) : [],
    artifactRefs: Array.isArray(row.artifact_refs_json) ? (row.artifact_refs_json as string[]) : [],
    idempotencyKey: row.idempotency_key,
    idempotencyFingerprint: row.idempotency_fingerprint,
    senderTeamConfigId: row.sender_team_config_id,
    senderTeamConfigVersion: row.sender_team_config_version,
    senderTeamConfigHash: row.sender_team_config_hash,
    recipientTeamConfigId: row.recipient_team_config_id,
    recipientTeamConfigVersion: row.recipient_team_config_version,
    recipientTeamConfigHash: row.recipient_team_config_hash,
    deliveryState: row.delivery_state as MailboxMessageRecord['deliveryState'],
    interactionState: row.interaction_state as MailboxMessageRecord['interactionState'],
    createdAt: row.created_at.toISOString(),
  }
}

/* ----------------------------------------------------------------------------------------------
 * AuthoritativeTeamEligibilityPort — thin wrapper over the already-productive
 * `team_config` / `agent_team_membership` tables (same tables `TeamConfigService.ts` reads).
 * -------------------------------------------------------------------------------------------- */

export async function loadAuthoritativeTeamMembershipInTransaction(
  trx: Transaction<Database>,
  input: { tenantId: string; employeeId: string }
): Promise<AuthoritativeTeamMembership | null> {
  const row = await trx
    .selectFrom('team_config as team')
    .innerJoin('agent_team_membership as membership', 'membership.team_config_id', 'team.id')
    .innerJoin('agent as agent', 'agent.id', 'membership.agent_id')
    .select([
      'team.id as team_config_id',
      'team.version as team_config_version',
      'team.hash as team_config_hash',
      'membership.is_enabled as membership_enabled',
      'agent.status as agent_status',
    ])
    .where('team.tenant_id', '=', input.tenantId)
    .where('team.status', '=', 'active')
    .where('agent.tenant_id', '=', input.tenantId)
    .where('agent.id', '=', input.employeeId)
    .executeTakeFirst()
  if (!row) return null
  return {
    tenantId: input.tenantId,
    employeeId: input.employeeId,
    agentStatus: row.agent_status,
    membershipEnabled: row.membership_enabled,
    teamConfigId: row.team_config_id,
    teamConfigVersion: row.team_config_version,
    teamConfigHash: row.team_config_hash,
    source: 'authoritative_store',
  }
}

/* ----------------------------------------------------------------------------------------------
 * MailboxRelatedObjectAuthorizationPort — real, minimal per-type scope check. Not a blanket
 * `true`: a related object is visible to an employee only through an existing, real ownership
 * column on that object's own table.
 * -------------------------------------------------------------------------------------------- */

export async function isMailboxRelatedObjectVisibleInTransaction(
  trx: Transaction<Database>,
  input: { tenantId: string; employeeId: string; ref: MailboxRelatedObjectRef }
): Promise<boolean> {
  switch (input.ref.type) {
    case 'task': {
      const row = await trx
        .selectFrom('task')
        .select('id')
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.ref.id)
        .where((eb) =>
          eb.or([
            eb('assigned_agent_id', '=', input.employeeId),
            eb('created_by_agent_id', '=', input.employeeId),
          ])
        )
        .executeTakeFirst()
      return row !== undefined
    }
    case 'ai_chore': {
      const row = await trx
        .selectFrom('ai_chore')
        .select('id')
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.ref.id)
        .where('agent_id', '=', input.employeeId)
        .executeTakeFirst()
      return row !== undefined
    }
    case 'agent_subprocess_dispatch': {
      const row = await trx
        .selectFrom('agent_subprocess_dispatch')
        .select('id')
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.ref.id)
        .where('owner_employee_id', '=', input.employeeId)
        .executeTakeFirst()
      return row !== undefined
    }
    case 'agent_subprocess_result': {
      const row = await trx
        .selectFrom('agent_subprocess_result as result')
        .innerJoin('agent_subprocess_dispatch as dispatch', (join) =>
          join
            .onRef('dispatch.tenant_id', '=', 'result.tenant_id')
            .onRef('dispatch.id', '=', 'result.subprocess_id')
        )
        .select('result.id')
        .where('result.tenant_id', '=', input.tenantId)
        .where('result.id', '=', input.ref.id)
        .where('dispatch.owner_employee_id', '=', input.employeeId)
        .executeTakeFirst()
      return row !== undefined
    }
  }
}

/* ----------------------------------------------------------------------------------------------
 * MailboxMessageRepositoryPort
 * -------------------------------------------------------------------------------------------- */

export async function findMailboxMessageByIdInTransaction(
  trx: Transaction<Database>,
  input: { tenantId: string; messageId: string }
): Promise<MailboxMessageRecord | null> {
  const row = await trx
    .selectFrom('agent_coordination_message')
    .selectAll()
    .where('tenant_id', '=', input.tenantId)
    .where('id', '=', input.messageId)
    .executeTakeFirst()
  return row ? mailboxMessageRecordFromRow(row) : null
}

export async function findMailboxMessageBySenderIdempotencyKeyInTransaction(
  trx: Transaction<Database>,
  input: { tenantId: string; senderEmployeeId: string; idempotencyKey: string }
): Promise<MailboxMessageRecord | null> {
  const row = await trx
    .selectFrom('agent_coordination_message')
    .selectAll()
    .where('tenant_id', '=', input.tenantId)
    .where('sender_employee_id', '=', input.senderEmployeeId)
    .where('idempotency_key', '=', input.idempotencyKey)
    .executeTakeFirst()
  return row ? mailboxMessageRecordFromRow(row) : null
}

/**
 * Shared row writer. `extra` carries the two columns `MailboxMessageRecord` itself has no field
 * for (`recipient_session_id`, `action_log_id`) — only `persistMailboxSendInTransaction`'s own
 * call supplies them; the generic port-level `insert()` below has no session/journal context and
 * leaves them null, which the migration's nullability was chosen to allow (see that file's
 * column comments).
 */
async function insertMailboxMessageRowInTransaction(
  trx: Transaction<Database>,
  message: MailboxMessageRecord,
  extra: { recipientSessionId: string | null; actionLogId: string | null }
): Promise<void> {
  await trx
    .insertInto('agent_coordination_message')
    .values({
      id: message.id,
      tenant_id: message.tenantId,
      sender_employee_id: message.senderEmployeeId,
      recipient_employee_id: message.recipientEmployeeId,
      recipient_session_id: extra.recipientSessionId,
      conversation_id: message.conversationId,
      reply_to_message_id: message.replyToMessageId,
      related_object_type: message.relatedObjectRef?.type ?? null,
      related_object_id: message.relatedObjectRef?.id ?? null,
      kind: message.kind,
      subject: message.subject,
      body: message.body,
      expects_reply: message.expectsReply,
      priority: message.priority,
      evidence_refs_json: jsonValue([...message.evidenceRefs]),
      artifact_refs_json: jsonValue([...message.artifactRefs]),
      idempotency_key: message.idempotencyKey,
      idempotency_fingerprint: message.idempotencyFingerprint,
      sender_team_config_id: message.senderTeamConfigId,
      sender_team_config_version: message.senderTeamConfigVersion,
      sender_team_config_hash: message.senderTeamConfigHash,
      recipient_team_config_id: message.recipientTeamConfigId,
      recipient_team_config_version: message.recipientTeamConfigVersion,
      recipient_team_config_hash: message.recipientTeamConfigHash,
      action_log_id: extra.actionLogId,
      delivery_state: message.deliveryState,
      interaction_state: message.interactionState,
      created_at: new Date(message.createdAt),
    })
    .execute()
  await auditLogService.logPrincipalMailProvenance(trx, {
    tenantId: message.tenantId, tableName: 'agent_coordination_message', recordPk: message.id,
  })
}

export async function insertMailboxMessageInTransaction(
  trx: Transaction<Database>,
  message: MailboxMessageRecord
): Promise<void> {
  await insertMailboxMessageRowInTransaction(trx, message, {
    recipientSessionId: null,
    actionLogId: null,
  })
}

/* ----------------------------------------------------------------------------------------------
 * MailboxReplyWaitRepositoryPort
 * -------------------------------------------------------------------------------------------- */

export async function insertMailboxReplyWaitRequestedInTransaction(
  trx: Transaction<Database>,
  input: {
    tenantId: string
    senderEmployeeId: string
    messageId: string
    conversationId: string
    kind: 'message_reply'
    deadline: null
    escalation: 'notify'
    implicitTimer: false
  }
): Promise<void> {
  await trx
    .insertInto('agent_coordination_message_reply_wait')
    .values({
      tenant_id: input.tenantId,
      request_message_id: input.messageId,
      conversation_id: input.conversationId,
      sender_employee_id: input.senderEmployeeId,
      kind: 'message_reply',
      deadline: null,
      escalation: 'notify',
      implicit_timer: false,
      status: 'open',
      reply_message_id: null,
      created_at: new Date(),
      resolved_at: null,
    })
    .execute()
}

export async function resolveMailboxReplyWaitByReplyInTransaction(
  trx: Transaction<Database>,
  input: {
    tenantId: string
    conversationId: string
    requestMessageId: string
    replyMessageId: string
  }
): Promise<'resolved' | 'already_resolved' | 'not_found'> {
  const updated = await trx
    .updateTable('agent_coordination_message_reply_wait')
    .set({
      status: 'resolved',
      reply_message_id: input.replyMessageId,
      resolved_at: new Date(),
    })
    .where('tenant_id', '=', input.tenantId)
    .where('request_message_id', '=', input.requestMessageId)
    .where('conversation_id', '=', input.conversationId)
    .where('status', '=', 'open')
    .returning('request_message_id')
    .executeTakeFirst()
  if (updated) return 'resolved'

  const existing = await trx
    .selectFrom('agent_coordination_message_reply_wait')
    .select('status')
    .where('tenant_id', '=', input.tenantId)
    .where('request_message_id', '=', input.requestMessageId)
    .where('conversation_id', '=', input.conversationId)
    .executeTakeFirst()
  return existing ? 'already_resolved' : 'not_found'
}

/* ----------------------------------------------------------------------------------------------
 * CoreEngineMailboxTransaction seams: origin snapshot, recipient session resolution, replay
 * lookup, and the one atomic persistSend write.
 * -------------------------------------------------------------------------------------------- */

export async function loadPersistedMailboxSendInTransaction(
  trx: Transaction<Database>,
  input: { tenantId: string; messageId: string }
): Promise<PersistedCoreEngineMailboxSend | null> {
  const row = await trx
    .selectFrom('agent_coordination_message')
    .selectAll()
    .where('tenant_id', '=', input.tenantId)
    .where('id', '=', input.messageId)
    .executeTakeFirst()
  if (!row || row.action_log_id === null || row.recipient_session_id === null) return null

  const replyWait = await trx
    .selectFrom('agent_coordination_message_reply_wait')
    .select('request_message_id')
    .where('tenant_id', '=', input.tenantId)
    .where('request_message_id', '=', input.messageId)
    .executeTakeFirst()

  return {
    actionLogId: row.action_log_id,
    message: mailboxMessageRecordFromRow(row),
    recipientSessionId: row.recipient_session_id,
    replyWaitRequestId: replyWait ? replyWait.request_message_id : null,
  }
}

/**
 * Server-owned origin fence state: session (row-locked, the serialization point for this
 * mutation), run lease, step/tool-call identity, the sender's active hat (same source as
 * `agent.hat_id` elsewhere, e.g. `loadSubprocessParentServerOwnedStateInTransaction`), and
 * whether this session is itself a subprocess child (real lineage lookup, not an assumption) —
 * `validateOriginFence` in `mailboxAuthority.ts` rejects any non-null value there.
 */
export async function loadMailboxOriginSnapshotInTransaction(
  trx: Transaction<Database>,
  command: CoreEngineMailboxSendCommand
): Promise<CoreEngineMailboxOriginSnapshot | null> {
  const session = await lockAgentSession({ tenantId: command.tenantId, trx }, command.sessionId)
  if (!session || session.agent_loop_version !== 'canonical') return null

  const run = await lockAgentSessionRun({ tenantId: command.tenantId, trx }, command.sessionId, command.runId)
  if (!run) return null

  const step = await getFencedAgentSessionStep({ tenantId: command.tenantId, trx }, command.runId, command.stepId)
  if (!step) return null

  const agent = await trx
    .selectFrom('agent')
    .select(['hat_id'])
    .where('tenant_id', '=', command.tenantId)
    .where('id', '=', command.actorEmployeeId)
    .executeTakeFirst()
  if (!agent || agent.hat_id === null) return null

  const lineage = await trx
    .selectFrom('agent_subprocess_dispatch')
    .select(['id'])
    .where('tenant_id', '=', command.tenantId)
    .where('child_session_id', '=', command.sessionId)
    .executeTakeFirst()

  return {
    tenantId: session.tenant_id,
    actorEmployeeId: session.agent_id,
    activeHatId: agent.hat_id,
    sessionId: session.id,
    sessionVersion: session.session_version,
    runId: run.id,
    runLeaseOwner: run.lease_owner ?? '',
    // Same bigint-as-string hazard `subprocessPersistencePorts.ts` documents at every read of
    // this column: node-postgres returns bigint columns as strings.
    runLeaseGeneration: Number(run.lease_generation),
    runLeaseExpiresAt: run.lease_expires_at ? run.lease_expires_at.toISOString() : '',
    runFinishedAt: run.finished_at ? run.finished_at.toISOString() : null,
    stepId: step.id,
    toolCallId: step.tool_call_id,
    subprocessId: lineage?.id ?? null,
    agentLoopVersion: 'canonical',
  }
}

/**
 * Recipient session resolution. Prefers a recipient session already correlated to the same
 * related work object (`related_work`); falls back to the recipient's most recently active
 * session (`employee_coordination`). Returns null when the recipient has no session at all,
 * which the authority maps to `MAILBOX_TARGET_SESSION_UNAVAILABLE`.
 */
export async function resolveMailboxRecipientSessionInTransaction(
  trx: Transaction<Database>,
  input: {
    tenantId: string
    recipientEmployeeId: string
    relatedObjectRef: MailboxRelatedObjectRef | null
  }
): Promise<CoreEngineMailboxRecipientSession | null> {
  if (input.relatedObjectRef && input.relatedObjectRef.type === 'task') {
    const related = await getMailboxRecipientSession(
      { tenantId: input.tenantId, trx }, input.recipientEmployeeId, input.relatedObjectRef.id,
    )
    if (related) {
      return {
        tenantId: input.tenantId,
        employeeId: input.recipientEmployeeId,
        sessionId: related.id,
        resolution: 'related_work',
      }
    }
  }

  const fallback = await getMailboxRecipientSession(
    { tenantId: input.tenantId, trx }, input.recipientEmployeeId,
  )
  if (!fallback) return null
  return {
    tenantId: input.tenantId,
    employeeId: input.recipientEmployeeId,
    sessionId: fallback.id,
    resolution: 'employee_coordination',
  }
}

/**
 * One atomic write: CoreEngine action-log journal, the message row, optional reply-wait row,
 * optional exact reply resolution, and ref-only recipient notification events. See this module's
 * header for what is deliberately not part of this write (`senderPark`, P08 fanout).
 */
export async function persistMailboxSendInTransaction(
  trx: Transaction<Database>,
  input: {
    intent: CoreEngineMailboxSendIntent
    action: CoreEngineMailboxSendAction
    origin: CoreEngineMailboxOriginSnapshot
  }
): Promise<void> {
  const { action, intent } = input
  const message = action.message
  const command = intent.command

  // Persistence never trusts upstream identity claims (same discipline as
  // `persistSubprocessSpawnInTransaction`'s own re-fence).
  if (
    message.tenantId !== command.tenantId ||
    message.senderEmployeeId !== command.actorEmployeeId ||
    action.recipientSession.tenantId !== command.tenantId ||
    action.recipientSession.employeeId !== message.recipientEmployeeId
  ) {
    throw new Error('MAILBOX_SEND_FENCE_MISMATCH')
  }

  const senderAgent = await trx
    .selectFrom('agent')
    .select(['hat_id'])
    .where('tenant_id', '=', message.tenantId)
    .where('id', '=', message.senderEmployeeId)
    .executeTakeFirst()
  if (!senderAgent || senderAgent.hat_id === null) {
    throw new Error('MAILBOX_SEND_JOURNAL_HAT_SOURCE_MISSING')
  }

  const now = new Date()

  // The action-log journal is inserted before the message row because
  // `agent_coordination_message_action_log_fk` is a plain (non-deferrable) foreign key.
  await trx
    .insertInto('action_log')
    .values({
      id: action.actionLogId,
      tenant_id: message.tenantId,
      hat_id: senderAgent.hat_id,
      agent_id: message.senderEmployeeId,
      agent_loop_version: input.origin.agentLoopVersion,
      trace_id: randomUUID(),
      source: 'agent',
      actor_type: 'agent',
      actor_id: message.senderEmployeeId,
      injection_hash: null,
      tool_schema_hash: null,
      idempotency_key: action.idempotencyKey,
      intent_json: { intent: COREENGINE_MAILBOX_SEND_INTENT, command },
      plan_json: { action: COREENGINE_MAILBOX_SEND_ACTION, policy_evidence: action.policyEvidence },
      result_json: { mailbox_authority: { action } },
      status: 'success',
      approval_state: 'none',
      approved_by: null,
      approved_at: null,
      approval_comment: null,
      error: null,
      created_at: now,
      updated_at: now,
    } as never)
    .execute()

  await insertMailboxMessageRowInTransaction(trx, message, {
    recipientSessionId: action.recipientSession.sessionId,
    actionLogId: action.actionLogId,
  })

  if (action.replyWait) {
    await insertMailboxReplyWaitRequestedInTransaction(trx, {
      tenantId: message.tenantId,
      senderEmployeeId: action.replyWait.responseOwnerEmployeeId,
      messageId: message.id,
      conversationId: message.conversationId,
      kind: 'message_reply',
      deadline: null,
      escalation: 'notify',
      implicitTimer: false,
    })
  }

  if (action.replyResolution) {
    const resolution = await resolveMailboxReplyWaitByReplyInTransaction(trx, {
      tenantId: message.tenantId,
      conversationId: action.replyResolution.conversationId,
      requestMessageId: action.replyResolution.requestMessageId,
      replyMessageId: action.replyResolution.replyMessageId,
    })
    if (resolution === 'resolved') {
      await trx
        .updateTable('agent_coordination_message')
        .set({ interaction_state: 'replied' })
        .where('tenant_id', '=', message.tenantId)
        .where('id', '=', action.replyResolution.requestMessageId)
        .where('conversation_id', '=', action.replyResolution.conversationId)
        .where('interaction_state', 'in', ['open', 'acknowledged'])
        .execute()
    }
  }

  // Ref-only recipient notification events. See this module's header for why this writes
  // directly rather than through `persistRuntimeEventInTransaction` (reserved event types).
  for (const event of action.authoritativeEvents) {
    // Only the seven columns the applied table actually has (see this module's header comment
    // and `emitRuntimeEvent.ts`'s own "WITHDRAWN: the ordered envelope" note) — the wider Kysely
    // `AgentSessionEventTable` type also declares `event_id`/`step_id`/`occurred_at`/
    // `expected_next_within_ms`/`sequence`, none of which exist on the real relation.
    await trx
      .insertInto('agent_session_event')
      .values({
        id: event.eventId,
        session_id: event.sessionId,
        tenant_id: message.tenantId,
        run_id: null,
        event_type: event.eventType,
        event_payload: jsonValue({ content_ref: event.contentRef }),
        created_at: now,
      })
      .execute()
  }
}

/* ----------------------------------------------------------------------------------------------
 * Composition site
 * -------------------------------------------------------------------------------------------- */

/** Kysely-backed transaction port bound to one database handle. */
export class CoreEngineMailboxSendPersistencePort implements CoreEngineMailboxTransactionPort {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  transaction<T>(operation: (trx: CoreEngineMailboxTransaction) => Promise<T>): Promise<T> {
    return this.db.transaction().execute((trx) =>
      operation({
        eligibility: {
          loadActiveMembership: (membershipInput) =>
            loadAuthoritativeTeamMembershipInTransaction(trx, membershipInput),
        },
        relatedObjects: {
          isVisible: (visibilityInput) =>
            isMailboxRelatedObjectVisibleInTransaction(trx, visibilityInput),
        },
        messages: {
          findById: (findInput) => findMailboxMessageByIdInTransaction(trx, findInput),
          findBySenderIdempotencyKey: (findInput) =>
            findMailboxMessageBySenderIdempotencyKeyInTransaction(trx, findInput),
          insert: (message) => insertMailboxMessageInTransaction(trx, message),
        },
        replyWaits: {
          insertRequestedWait: (waitInput) =>
            insertMailboxReplyWaitRequestedInTransaction(trx, waitInput),
          resolveByReply: (resolveInput) =>
            resolveMailboxReplyWaitByReplyInTransaction(trx, resolveInput),
        },
        loadPersistedSend: (lookupInput) => loadPersistedMailboxSendInTransaction(trx, lookupInput),
        loadOriginSnapshot: (command) => loadMailboxOriginSnapshotInTransaction(trx, command),
        resolveRecipientSession: (resolveInput) =>
          resolveMailboxRecipientSessionInTransaction(trx, resolveInput),
        persistSend: (persistInput) => persistMailboxSendInTransaction(trx, persistInput),
      })
    )
  }
}

/* ----------------------------------------------------------------------------------------------
 * Durable post-commit delivery and Heartbeat recovery
 * -------------------------------------------------------------------------------------------- */

const MAILBOX_DELIVERY_LEASE_DURATION_MS = 30_000

interface MailboxDeliveryCandidateRow {
  readonly id: string
  readonly tenant_id: string
}

export interface LeasedMailboxDelivery {
  readonly tenantId: string
  readonly messageId: string
  readonly recipientEmployeeId: string
  readonly recipientSessionId: string | null
  readonly attempt: number
  readonly leaseOwner: string
  readonly leaseUntil: Date
}

export interface MailboxDeliverySweepInput {
  readonly tenantId?: string | null
  readonly messageId?: string
  readonly limit?: number
  readonly now?: Date
  readonly clock?: () => Date
  readonly leaseOwner?: string
  readonly leaseDurationMs?: number
  readonly retryPolicy?: MailboxDeliveryRetryPolicy
}

export interface MailboxDeliverySweepResult {
  scanned: number
  leased: number
  delivered: number
  deliveryBlocked: number
  retried: number
  errors: number
}

export async function leaseMailboxDelivery(
  db: Kysely<Database>,
  input: {
    readonly tenantId: string
    readonly messageId: string
    readonly leaseOwner: string
    readonly now: Date
    readonly leaseDurationMs?: number
  }
): Promise<LeasedMailboxDelivery | null> {
  const leaseUntil = new Date(
    input.now.getTime() + (input.leaseDurationMs ?? MAILBOX_DELIVERY_LEASE_DURATION_MS)
  )
  const result = await sql<{
    tenant_id: string
    id: string
    recipient_employee_id: string
    recipient_session_id: string | null
    attempt: number
    lease_owner: string
    lease_until: Date
  }>`
    WITH candidate AS (
      SELECT tenant_id, id
      FROM public.agent_coordination_message
      WHERE tenant_id = ${input.tenantId}::uuid
        AND id = ${input.messageId}::uuid
        AND (
          (delivery_state = 'pending' AND next_attempt_at <= ${input.now})
          OR (delivery_state = 'delivering' AND lease_until <= ${input.now})
        )
      FOR UPDATE SKIP LOCKED
    )
    UPDATE public.agent_coordination_message AS message
    SET delivery_state = 'delivering',
        attempt = message.attempt + 1,
        lease_owner = ${input.leaseOwner},
        lease_until = ${leaseUntil},
        blocked_reason = NULL
    FROM candidate
    WHERE message.tenant_id = candidate.tenant_id
      AND message.id = candidate.id
    RETURNING message.tenant_id,
              message.id,
              message.recipient_employee_id,
              message.recipient_session_id,
              message.attempt,
              message.lease_owner,
              message.lease_until
  `.execute(db)
  const row = result.rows[0]
  if (!row) return null
  return {
    tenantId: row.tenant_id,
    messageId: row.id,
    recipientEmployeeId: row.recipient_employee_id,
    recipientSessionId: row.recipient_session_id,
    attempt: Number(row.attempt),
    leaseOwner: row.lease_owner,
    leaseUntil: row.lease_until,
  }
}

async function blockMailboxDeliveryInTransaction(
  trx: Transaction<Database>,
  input: { readonly leased: LeasedMailboxDelivery; readonly reason: string; readonly now: Date }
): Promise<void> {
  const updated = await sql<{ id: string }>`
    UPDATE public.agent_coordination_message
    SET delivery_state = 'delivery_blocked',
        next_attempt_at = NULL,
        lease_owner = NULL,
        lease_until = NULL,
        blocked_reason = ${input.reason}
    WHERE tenant_id = ${input.leased.tenantId}::uuid
      AND id = ${input.leased.messageId}::uuid
      AND delivery_state = 'delivering'
      AND lease_owner = ${input.leased.leaseOwner}
      AND lease_until > ${input.now}
    RETURNING id
  `.execute(trx)
  if (!updated.rows[0]) throw new Error('MAILBOX_DELIVERY_FENCE_MISMATCH')
}

export async function recordMailboxDeliveryFailure(
  db: Kysely<Database>,
  input: {
    readonly leased: LeasedMailboxDelivery
    readonly observedAt: Date
    readonly retryPolicy?: MailboxDeliveryRetryPolicy
  }
): Promise<'pending' | 'delivery_blocked'> {
  const policy = input.retryPolicy ?? DEFAULT_MAILBOX_DELIVERY_RETRY_POLICY
  const exhausted = mailboxDeliveryRetryExhausted(input.leased.attempt, policy)
  const nextAttemptAt = exhausted
    ? null
    : new Date(
        input.observedAt.getTime() +
          resolveMailboxDeliveryRetryDelayMs(input.leased.attempt, policy)
      )
  const nextState = exhausted ? 'delivery_blocked' : 'pending'
  const result = await sql<{ delivery_state: string }>`
    UPDATE public.agent_coordination_message
    SET delivery_state = ${nextState},
        next_attempt_at = ${nextAttemptAt},
        lease_owner = NULL,
        lease_until = NULL,
        blocked_reason = ${exhausted ? 'retry_exhausted' : null}
    WHERE tenant_id = ${input.leased.tenantId}::uuid
      AND id = ${input.leased.messageId}::uuid
      AND delivery_state = 'delivering'
      AND lease_owner = ${input.leased.leaseOwner}
      AND lease_until > ${input.observedAt}
    RETURNING delivery_state
  `.execute(db)
  if (!result.rows[0]) throw new Error('MAILBOX_DELIVERY_FENCE_MISMATCH')
  return result.rows[0].delivery_state as 'pending' | 'delivery_blocked'
}

export async function deliverLeasedMailboxMessage(
  db: Kysely<Database>,
  leased: LeasedMailboxDelivery,
  now: Date
): Promise<'delivered' | 'delivery_blocked'> {
  return db.transaction().execute(async (trx) => {
    const current = await sql<{
      recipient_employee_id: string
      recipient_session_id: string | null
    }>`
      SELECT recipient_employee_id, recipient_session_id
      FROM public.agent_coordination_message
      WHERE tenant_id = ${leased.tenantId}::uuid
        AND id = ${leased.messageId}::uuid
        AND delivery_state = 'delivering'
        AND lease_owner = ${leased.leaseOwner}
        AND lease_until > ${now}
      FOR UPDATE
    `.execute(trx)
    const message = current.rows[0]
    if (!message) throw new Error('MAILBOX_DELIVERY_FENCE_MISMATCH')

    const session = message.recipient_session_id
      ? await getAgentSessionEmployee({ tenantId: leased.tenantId, trx }, message.recipient_session_id)
      : undefined
    if (!session) {
      await blockMailboxDeliveryInTransaction(trx, {
        leased,
        reason: 'recipient_session_missing',
        now,
      })
      return 'delivery_blocked'
    }
    if (session.agent_id !== message.recipient_employee_id) {
      await blockMailboxDeliveryInTransaction(trx, {
        leased,
        reason: 'recipient_session_owner_mismatch',
        now,
      })
      return 'delivery_blocked'
    }

    // The send transaction already persisted the canonical recipient notification. Delivery
    // acknowledges that durable ref; it does not create a second inbox, event, or wake mechanism.
    const notification = await sql<{ id: string }>`
      SELECT id
      FROM public.agent_session_event
      WHERE tenant_id = ${leased.tenantId}::uuid
        AND session_id = ${session.id}::uuid
        AND event_type IN ('team.message.sent', 'team.message.replied')
        AND event_payload -> 'content_ref' ->> 'ref_kind' = 'coordination_message'
        AND event_payload -> 'content_ref' ->> 'ref_id' = ${leased.messageId}
      LIMIT 1
    `.execute(trx)
    if (!notification.rows[0]) {
      await blockMailboxDeliveryInTransaction(trx, {
        leased,
        reason: 'notification_event_missing',
        now,
      })
      return 'delivery_blocked'
    }

    const updated = await sql<{ id: string }>`
      UPDATE public.agent_coordination_message
      SET delivery_state = 'delivered',
          next_attempt_at = NULL,
          lease_owner = NULL,
          lease_until = NULL,
          blocked_reason = NULL
      WHERE tenant_id = ${leased.tenantId}::uuid
        AND id = ${leased.messageId}::uuid
        AND delivery_state = 'delivering'
        AND lease_owner = ${leased.leaseOwner}
        AND lease_until > ${now}
      RETURNING id
    `.execute(trx)
    if (!updated.rows[0]) throw new Error('MAILBOX_DELIVERY_FENCE_MISMATCH')
    return 'delivered'
  })
}

/** Canonical Heartbeat consumer. It reclaims expired leases and makes no business decision. */
export async function processDueMailboxDeliveries(
  db: Kysely<Database>,
  input: MailboxDeliverySweepInput = {}
): Promise<MailboxDeliverySweepResult> {
  const clock = input.clock ?? (() => new Date())
  const scanNow = input.now ?? clock()
  const limit = Math.max(1, Math.min(input.limit ?? 50, 200))
  const leaseOwner = input.leaseOwner ?? `mailbox-delivery:${process.pid}:${randomUUID()}`
  const result: MailboxDeliverySweepResult = {
    scanned: 0,
    leased: 0,
    delivered: 0,
    deliveryBlocked: 0,
    retried: 0,
    errors: 0,
  }

  const candidates = sql<MailboxDeliveryCandidateRow>`
    SELECT id, tenant_id
    FROM public.agent_coordination_message
    WHERE (
      (delivery_state = 'pending' AND next_attempt_at <= ${scanNow})
      OR (delivery_state = 'delivering' AND lease_until <= ${scanNow})
    )
    ${input.tenantId ? sql`AND tenant_id = ${input.tenantId}::uuid` : sql``}
    ${input.messageId ? sql`AND id = ${input.messageId}::uuid` : sql``}
    ORDER BY next_attempt_at ASC, created_at ASC, id ASC
    LIMIT ${limit}
  `
  const candidateRows = (await candidates.execute(db)).rows
  result.scanned = candidateRows.length

  for (const candidate of candidateRows) {
    const leaseNow = input.now ?? clock()
    const leased = await leaseMailboxDelivery(db, {
      tenantId: candidate.tenant_id,
      messageId: candidate.id,
      leaseOwner,
      now: leaseNow,
      leaseDurationMs: input.leaseDurationMs,
    })
    if (!leased) continue
    result.leased += 1
    try {
      const outcome = await deliverLeasedMailboxMessage(db, leased, input.now ?? clock())
      if (outcome === 'delivered') result.delivered += 1
      else result.deliveryBlocked += 1
    } catch {
      result.errors += 1
      try {
        const failureState = await recordMailboxDeliveryFailure(db, {
          leased,
          observedAt: input.now ?? clock(),
          retryPolicy: input.retryPolicy,
        })
        if (failureState === 'pending') result.retried += 1
        else result.deliveryBlocked += 1
      } catch {
        // A lost/expired lease is intentionally left for the next recovery sweep.
      }
    }
  }
  return result
}

export class CoreEngineMailboxPostCommitPersistencePort implements CoreEngineMailboxPostCommitPort {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  async scheduleCommittedDelivery(input: {
    tenantId: string
    messageId: string
    recipientSessionId: string
    eventIds: readonly string[]
    idempotencyKey: string
  }): Promise<void> {
    const result = await processDueMailboxDeliveries(this.db, {
      tenantId: input.tenantId,
      messageId: input.messageId,
      limit: 1,
    })
    if (result.errors > 0 || result.retried > 0) {
      throw new Error('MAILBOX_DELIVERY_DEFERRED')
    }
  }
}

export interface ComposeMailboxAuthorityInput {
  /** Injectable for rehearsals; productive composition uses the shared `getDatabase()` handle. */
  db?: Kysely<Database>
  now?: () => Date
  idFactory?: () => string
}

/** Builds a `CoreEngineMailboxAuthority` with the real persistence port bound and creation ready. */
export function composeMailboxAuthority(
  input: ComposeMailboxAuthorityInput = {}
): CoreEngineMailboxAuthority {
  const db = input.db ?? getDatabase()
  return new CoreEngineMailboxAuthority({
    creationReady: true,
    transactionPort: new CoreEngineMailboxSendPersistencePort(db),
    postCommitPort: new CoreEngineMailboxPostCommitPersistencePort(db),
    ...(input.now ? { now: input.now } : {}),
    ...(input.idFactory ? { idFactory: input.idFactory } : {}),
  })
}

/**
 * The productive singleton. `team_message_send`'s executor
 * (`ai-employees/canonical/tools/executor/teamMessageTools.ts`) calls this, not the class in
 * `mailboxAuthority.ts` directly — this is the first CoreEngine coordination authority in this
 * area (mailbox/delegation/shared-work/subprocess) to complete migration -> adapter -> flag ->
 * caller end to end; see `docs/agent0826/execution/packets/p16-employee-mailbox.md` and the
 * E10 design plan this implements. `getDatabase()` builds a lazy `pg.Pool` (no connection is
 * opened at module load / import time), so importing this module has no I/O side effect.
 */
export const coreEngineMailboxAuthority = composeMailboxAuthority()
