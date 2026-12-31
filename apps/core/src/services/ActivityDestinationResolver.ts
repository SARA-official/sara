import { ordinaryChatThreadVisibility, projectedProactiveBindings, readProactiveThreadBinding } from './ProactivePrivacy'
import type { ActivityDestinationType } from '@sara/contracts'
import { sql, type Kysely } from 'kysely'
import { taskOpenToAi } from '../db/repositories/objectRef'
import { noteTitleOpenToAi } from './read-adapters/noteTitleOpenToAi'
import { getDatabase, type Database } from '../config/database'
import { readOwnMessageLabel } from '../db/repositories/emailMessage'

export interface ResolvedActivityDestination {
  objectType: ActivityDestinationType
  objectId: string
  title: string
  href: string
  /** A short literal line shown under the title, only where the resolver has one. */
  detail?: string
}

export interface ActivityDestinationResolutionInput {
  tenantId: string
  userId: string
  objectType: ActivityDestinationType
  objectId: string
  /**
   * Mail subjects and excerpts are resolved only for the owner's own screen. Model-facing readers
   * leave this unset, so mail stays invisible to them on this path.
   */
  includeMail?: boolean
}

// Trim the same characters in PostgreSQL as String.trim does on the dashboard.
const titleWhitespace = '\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff'
const idTitle = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function nonEmptyTitle(value: string | null | undefined): string | null {
  const title = value?.trim()
  if (!title || idTitle.test(title)) return null
  return title
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function stringValue(value: unknown): string | null {
  return typeof value === 'string' ? nonEmptyTitle(value) : null
}

function approvalTitle(intentJson: unknown): string {
  const intent = asObject(intentJson)
  const payload = asObject(intent.payload)
  for (const candidate of [
    payload.title,
    payload.name,
    payload.subject,
    payload.goal,
    intent.title,
    intent.description,
  ]) {
    const title = stringValue(candidate)
    if (title) return title
  }

  const intentName = stringValue(intent.intent)
  if (!intentName) return 'Pending approval'
  const humanized = intentName
    .replace(/[._-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return `Approve ${humanized}`
}

export function destinationHref(type: ActivityDestinationType, id: string, hatId?: string | null) {
  switch (type) {
    case 'task': return `/tasks?task=${id}`
    case 'task_board': return `/tasks?board=${id}`
    case 'note': return `/notes?note=${id}`
    case 'chat_thread': return `/chat?conversation=${id}`
    case 'contact': return `/contacts/${id}`
    case 'company': return `/companies/${id}`
    case 'approval': return `/approvals?approval=${id}`
    case 'email_message': return `/emails?message=${id}`
    case 'initiative': return `/hats/${hatId}/initiatives/${id}`
  }
}

/** Resolve one actor's opened identities in bulk. Dashboard mail labels are never model input.
 * The current object owns the title, never the event snapshot. Access checks precede matching. */
export function openedActivityTitles(db: Kysely<Database>, input: { tenantId: string; workspaceId: string; userId: string }) {
  // Same title order and rejection of empty or identifier-only values as approvalTitle above.
  const approval = sql`COALESCE((SELECT CASE WHEN rank = 7 THEN
        'Approve ' || btrim(regexp_replace(label, '[._[:space:]-]+', ' ', 'g')) ELSE label END
      FROM (SELECT rank, btrim(value #>> '{}', ${titleWhitespace}) label FROM unnest(ARRAY[
          a.intent_json #> '{payload,title}', a.intent_json #> '{payload,name}',
          a.intent_json #> '{payload,subject}', a.intent_json #> '{payload,goal}',
          a.intent_json->'title', a.intent_json->'description', a.intent_json->'intent'
        ]) WITH ORDINALITY AS labels(value, rank) WHERE jsonb_typeof(value)='string') usable
      WHERE label<>'' AND label !~* ${idTitle.source} ORDER BY rank LIMIT 1), 'Pending approval')`
  return sql`
    ${projectedProactiveBindings(db, input.tenantId)},
    opened AS MATERIALIZED (
      -- One row per identity by user_object_engagement_identity_unique, in index order.
      SELECT tenant_id, object_type, object_id, last_opened_at FROM user_object_engagement
      WHERE tenant_id=${input.tenantId}::uuid AND workspace_id=${input.workspaceId}::uuid
        AND user_id=${input.userId}::uuid AND last_opened_at IS NOT NULL AND object_type<>'email_message'
      ORDER BY object_type, object_id
    ), numbered AS (
      SELECT *, row_number() OVER (ORDER BY last_opened_at DESC, object_id, object_type) AS position FROM opened
    ), destinations AS (
      SELECT o.*, d.hat_id, d.closed, CASE WHEN NOT d.closed THEN btrim(d.title, ${titleWhitespace}) END AS title
      FROM numbered o CROSS JOIN LATERAL (
        SELECT t.title, NULL::uuid AS hat_id, NOT ${taskOpenToAi('t')} AS closed
        FROM task t WHERE o.object_type='task' AND t.tenant_id=o.tenant_id AND t.id=o.object_id AND t.deleted_at IS NULL
        UNION ALL
        SELECT b.name, NULL, false FROM task_board b
        WHERE o.object_type='task_board' AND b.tenant_id=o.tenant_id AND b.id=o.object_id AND b.archived_at IS NULL
        UNION ALL
        SELECT n.title, NULL, false FROM notes n
        WHERE o.object_type='note' AND n.tenant_id=o.tenant_id AND n.id=o.object_id AND n.status<>'deleted' AND n.deleted_at IS NULL
          AND ${noteTitleOpenToAi}
        UNION ALL
        SELECT c.title, NULL, false FROM chat_threads c
        WHERE o.object_type='chat_thread' AND c.tenant_id=o.tenant_id AND c.id=o.object_id AND NOT c.is_archived
          AND (c.owner_user_id=${input.userId}::uuid OR c.visibility='tenant') AND ${ordinaryChatThreadVisibility('c', 'projected')}
        UNION ALL
        SELECT concat_ws(' ', p.first_name, p.last_name), NULL, false FROM contact p
        WHERE o.object_type='contact' AND p.tenant_id=o.tenant_id AND p.id=o.object_id
        UNION ALL
        SELECT co.name, NULL, false FROM company co
        WHERE o.object_type='company' AND co.tenant_id=o.tenant_id AND co.id=o.object_id
        UNION ALL
        SELECT i.name, i.hat_id, false FROM initiative i
        WHERE o.object_type='initiative' AND i.tenant_id=o.tenant_id AND i.id=o.object_id AND i.archived_at IS NULL
        UNION ALL
        SELECT ${approval}, NULL, false FROM action_log a
        WHERE o.object_type='approval' AND a.tenant_id=o.tenant_id AND a.id=o.object_id AND a.approval_state='pending'
      ) d
      WHERE d.closed OR (btrim(d.title, ${titleWhitespace})<>'' AND btrim(d.title, ${titleWhitespace}) !~* ${idTitle.source})
    )`
}

/** Resolves current, accessible destination state instead of trusting event snapshots. */
export class ActivityDestinationResolver {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  async resolve(
    input: ActivityDestinationResolutionInput
  ): Promise<ResolvedActivityDestination | null> {
    switch (input.objectType) {
      case 'task':
        return this.resolveTask(input)
      case 'task_board':
        return this.resolveTaskBoard(input)
      case 'note':
        return this.resolveNote(input)
      case 'chat_thread':
        return this.resolveChatThread(input)
      case 'contact':
        return this.resolveContact(input)
      case 'company':
        return this.resolveCompany(input)
      case 'initiative':
        return this.resolveInitiative(input)
      case 'approval':
        return this.resolveApproval(input)
      case 'email_message':
        return input.includeMail ? this.resolveEmailMessage(input) : null
      default:
        return null
    }
  }

  private async resolveEmailMessage(
    input: ActivityDestinationResolutionInput
  ): Promise<ResolvedActivityDestination | null> {
    const row = await readOwnMessageLabel({
      tenantId: input.tenantId,
      userId: input.userId,
      emailId: input.objectId,
    })
    if (!row) return null
    const sender = row.from_name?.trim() || row.from_email_norm?.trim() || ''
    const title = nonEmptyTitle([sender, row.subject?.trim()].filter(Boolean).join(' · '))
    if (!title) return null
    const detail = row.snippet?.replace(/\s+/g, ' ').trim()
    return {
      objectType: 'email_message',
      objectId: row.id,
      title,
      href: destinationHref('email_message', row.id),
      ...(detail ? { detail } : {}),
    }
  }

  private async resolveTask(
    input: ActivityDestinationResolutionInput
  ): Promise<ResolvedActivityDestination | null> {
    const row = await this.db
      .selectFrom('task')
      .select(['id', 'title'])
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.objectId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    const title = nonEmptyTitle(row?.title)
    return row && title
      ? { objectType: 'task', objectId: row.id, title, href: destinationHref('task', row.id) }
      : null
  }

  private async resolveTaskBoard(
    input: ActivityDestinationResolutionInput
  ): Promise<ResolvedActivityDestination | null> {
    const row = await this.db
      .selectFrom('task_board')
      .select(['id', 'name'])
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.objectId)
      .where('archived_at', 'is', null)
      .executeTakeFirst()
    const title = nonEmptyTitle(row?.name)
    return row && title
      ? { objectType: 'task_board', objectId: row.id, title, href: destinationHref('task_board', row.id) }
      : null
  }

  private async resolveNote(
    input: ActivityDestinationResolutionInput
  ): Promise<ResolvedActivityDestination | null> {
    const row = await this.db
      .selectFrom('notes')
      .select(['id', 'title'])
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.objectId)
      .where('status', '!=', 'deleted')
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    const title = nonEmptyTitle(row?.title)
    return row && title
      ? { objectType: 'note', objectId: row.id, title, href: destinationHref('note', row.id) }
      : null
  }

  private async resolveChatThread(
    input: ActivityDestinationResolutionInput
  ): Promise<ResolvedActivityDestination | null> {
    const row = await this.db
      .selectFrom('chat_threads')
      .select(['id', 'title'])
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.objectId)
      .where('is_archived', '=', false)
      .where((eb) =>
        eb.or([eb('owner_user_id', '=', input.userId), eb('visibility', '=', 'tenant')])
      )
      .executeTakeFirst()
    if (row && await readProactiveThreadBinding(this.db, input.tenantId, row.id)) return null
    const title = nonEmptyTitle(row?.title)
    return row && title
      ? {
          objectType: 'chat_thread',
          objectId: row.id,
          title,
          href: destinationHref('chat_thread', row.id),
        }
      : null
  }

  private async resolveContact(
    input: ActivityDestinationResolutionInput
  ): Promise<ResolvedActivityDestination | null> {
    const row = await this.db
      .selectFrom('contact')
      .select(['id', 'first_name', 'last_name'])
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.objectId)
      .executeTakeFirst()
    const title = nonEmptyTitle([row?.first_name, row?.last_name].filter(Boolean).join(' '))
    return row && title
      ? { objectType: 'contact', objectId: row.id, title, href: destinationHref('contact', row.id) }
      : null
  }

  private async resolveCompany(
    input: ActivityDestinationResolutionInput
  ): Promise<ResolvedActivityDestination | null> {
    const row = await this.db
      .selectFrom('company')
      .select(['id', 'name'])
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.objectId)
      .executeTakeFirst()
    const title = nonEmptyTitle(row?.name)
    return row && title
      ? { objectType: 'company', objectId: row.id, title, href: destinationHref('company', row.id) }
      : null
  }

  private async resolveInitiative(
    input: ActivityDestinationResolutionInput
  ): Promise<ResolvedActivityDestination | null> {
    const row = await this.db
      .selectFrom('initiative')
      .select(['id', 'name', 'hat_id'])
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.objectId)
      .where('archived_at', 'is', null)
      .executeTakeFirst()
    const title = nonEmptyTitle(row?.name)
    return row && title
      ? {
          objectType: 'initiative',
          objectId: row.id,
          title,
          href: destinationHref('initiative', row.id, row.hat_id),
        }
      : null
  }

  private async resolveApproval(
    input: ActivityDestinationResolutionInput
  ): Promise<ResolvedActivityDestination | null> {
    const row = await this.db
      .selectFrom('action_log')
      .select(['id', 'intent_json'])
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.objectId)
      .where('approval_state', '=', 'pending')
      .executeTakeFirst()

    return row
      ? {
          objectType: 'approval',
          objectId: row.id,
          title: approvalTitle(row.intent_json),
          href: destinationHref('approval', row.id),
        }
      : null
  }
}

export const activityDestinationResolver = new ActivityDestinationResolver()
