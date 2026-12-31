import { sql, type Kysely } from 'kysely'

import { getDatabase, type Database } from '../config/database'
import type {
  BoundedProjectionSourcePage,
  ClaimCandidateProjectionSource,
  CoordinationRef,
  MailboxMessageProjectionSource,
  SubprocessDetailProjectionSources,
  TaskCoordinationProjectionSource,
  TeamOverviewProjectionSources,
  TeamReadAuthorizationContext,
  TeamReadAuthorizationPort,
  TeamReadModelSourcePort,
  TeamReadSubject,
} from '../coordination/read-model'
import type { TenantAccessService } from '../services/TenantAccessService'

const UNREACHABLE_SUBJECT_MESSAGE =
  'This TeamReadModelSourcePort implementation only backs the "employee_mailbox" subject.'

interface MailboxProjectionRow {
  readonly id: string
  readonly tenant_id: string
  readonly conversation_id: string
  readonly sender_employee_id: string
  readonly recipient_employee_id: string
  readonly kind: MailboxMessageProjectionSource['kind']
  readonly body: string
  readonly interaction_state: MailboxMessageProjectionSource['interactionState']
  readonly delivery_state: MailboxMessageProjectionSource['deliveryState']
  readonly blocked_reason: string | null
  readonly expects_reply: boolean
  readonly created_at: Date
  readonly related_object_type: string | null
  readonly related_object_id: string | null
  readonly reply_wait_status: 'open' | 'resolved' | 'expired' | 'cancelled' | null
  readonly reply_wait_deadline: Date | null
  readonly reply_wait_escalation: 'notify' | null
}

interface MailboxCursor {
  readonly createdAt: string
  readonly messageId: string
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function encodeCursor(row: Pick<MailboxProjectionRow, 'created_at' | 'id'>): string {
  return Buffer.from(
    JSON.stringify({
      createdAt: row.created_at.toISOString(),
      messageId: row.id,
    } satisfies MailboxCursor)
  ).toString('base64url')
}

function decodeCursor(cursor: string): MailboxCursor {
  try {
    const parsed = JSON.parse(
      Buffer.from(cursor, 'base64url').toString('utf8')
    ) as Partial<MailboxCursor>
    if (
      typeof parsed.createdAt !== 'string' ||
      Number.isNaN(Date.parse(parsed.createdAt)) ||
      typeof parsed.messageId !== 'string' ||
      !UUID_PATTERN.test(parsed.messageId)
    ) {
      throw new Error('invalid cursor shape')
    }
    return { createdAt: parsed.createdAt, messageId: parsed.messageId }
  } catch {
    throw new Error('MAILBOX_READ_CURSOR_INVALID')
  }
}

function coordinationRef(kind: string, id: string): CoordinationRef {
  return `${kind}:${id}` as CoordinationRef
}

function mapMailboxRow(row: MailboxProjectionRow): MailboxMessageProjectionSource {
  const relatedObjectRef =
    row.related_object_type && row.related_object_id
      ? coordinationRef(row.related_object_type, row.related_object_id)
      : null
  return {
    tenantId: row.tenant_id,
    messageRef: coordinationRef('message', row.id),
    conversationRef: coordinationRef('conversation', row.conversation_id),
    senderEmployeeId: row.sender_employee_id,
    recipientEmployeeId: row.recipient_employee_id,
    kind: row.kind,
    safeDisplayText: row.body,
    interactionState: row.interaction_state,
    deliveryState: row.delivery_state,
    deliveryBlockedReasonCode:
      row.delivery_state === 'delivery_blocked'
        ? row.blocked_reason?.trim() || 'unspecified'
        : null,
    expectsReply: row.expects_reply,
    replyWait: row.reply_wait_status
      ? {
          waitRef: coordinationRef('message_reply_wait', row.id),
          state: row.reply_wait_status,
          deadlineAt: row.reply_wait_deadline?.toISOString() ?? null,
          escalation: row.reply_wait_escalation ?? 'notify',
        }
      : null,
    createdAt: row.created_at.toISOString(),
    relatedObjectRef,
  }
}

/** Persistent, tenant- and membership-scoped source for the employee mailbox projection. */
export class MailboxReadModelSourcePort implements TeamReadModelSourcePort {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  async loadMailbox(input: {
    readonly tenantId: string
    readonly employeeId: string
    readonly page: { readonly limit: number; readonly cursor: string | null }
  }): Promise<BoundedProjectionSourcePage<MailboxMessageProjectionSource> | null> {
    // Reject malformed cursors before issuing any SQL, especially before a value reaches a UUID
    // cast in the query below.
    const cursor = input.page.cursor ? decodeCursor(input.page.cursor) : null
    const membership = await this.db
      .selectFrom('team_config as team')
      .innerJoin('agent_team_membership as membership', 'membership.team_config_id', 'team.id')
      .innerJoin('agent as agent', 'agent.id', 'membership.agent_id')
      .select('agent.id')
      .where('team.tenant_id', '=', input.tenantId)
      .where('team.status', '=', 'active')
      .where('membership.is_enabled', '=', true)
      .where('agent.tenant_id', '=', input.tenantId)
      .where('agent.id', '=', input.employeeId)
      .where('agent.status', '=', 'active')
      .executeTakeFirst()
    if (!membership) return null

    const rows = await sql<MailboxProjectionRow>`
      SELECT message.id,
             message.tenant_id,
             message.conversation_id,
             message.sender_employee_id,
             message.recipient_employee_id,
             message.kind,
             message.body,
             message.interaction_state,
             message.delivery_state,
             message.blocked_reason,
             message.expects_reply,
             message.created_at,
             message.related_object_type,
             message.related_object_id,
             reply_wait.status AS reply_wait_status,
             reply_wait.deadline AS reply_wait_deadline,
             reply_wait.escalation AS reply_wait_escalation
      FROM public.agent_coordination_message AS message
      LEFT JOIN public.agent_coordination_message_reply_wait AS reply_wait
        ON reply_wait.tenant_id = message.tenant_id
       AND reply_wait.request_message_id = message.id
      WHERE message.tenant_id = ${input.tenantId}::uuid
        AND (
          message.sender_employee_id = ${input.employeeId}::uuid
          OR message.recipient_employee_id = ${input.employeeId}::uuid
        )
        ${
          cursor
            ? sql`AND (message.created_at, message.id) < (${new Date(cursor.createdAt)}, ${cursor.messageId}::uuid)`
            : sql``
        }
      ORDER BY message.created_at DESC, message.id DESC
      LIMIT ${input.page.limit + 1}
    `.execute(this.db)
    const hasNext = rows.rows.length > input.page.limit
    const visibleRows = rows.rows.slice(0, input.page.limit)
    const last = visibleRows.at(-1)
    return {
      items: visibleRows.map(mapMailboxRow),
      appliedCursor: input.page.cursor,
      nextCursor: hasNext && last ? encodeCursor(last) : null,
    }
  }

  loadOverview(): Promise<TeamOverviewProjectionSources> {
    return Promise.reject(new Error(`loadOverview: ${UNREACHABLE_SUBJECT_MESSAGE}`))
  }

  loadTaskCoordination(): Promise<TaskCoordinationProjectionSource | null> {
    return Promise.reject(new Error(`loadTaskCoordination: ${UNREACHABLE_SUBJECT_MESSAGE}`))
  }

  loadSubprocess(): Promise<SubprocessDetailProjectionSources | null> {
    return Promise.reject(new Error(`loadSubprocess: ${UNREACHABLE_SUBJECT_MESSAGE}`))
  }

  loadClaimCandidates(): Promise<BoundedProjectionSourcePage<ClaimCandidateProjectionSource> | null> {
    return Promise.reject(new Error(`loadClaimCandidates: ${UNREACHABLE_SUBJECT_MESSAGE}`))
  }
}

/** Admin-only authorization for the mailbox route; every other read subject fails closed. */
export class MailboxAdminOnlyAuthorizationPort implements TeamReadAuthorizationPort {
  constructor(private readonly tenantAccess?: Pick<TenantAccessService, 'isPlatformAdmin'>) {}

  async canRead(
    input: TeamReadAuthorizationContext & { readonly subject: TeamReadSubject }
  ): Promise<boolean> {
    if (input.subject.kind !== 'employee_mailbox') return false
    const tenantAccess =
      this.tenantAccess ?? (await import('../services/TenantAccessService')).tenantAccessService
    return tenantAccess.isPlatformAdmin(input.actorId)
  }
}
