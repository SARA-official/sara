// What is new in a period, one statement per area. Everything is counted here, so that a page can say what it does not
// list. Each area keeps the barriers of its own reader. Which entry is worth a line is decided by the caller.
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { connectorContactAiVisibilityPredicate } from '../../connectors/ConnectorSourceAuthorization'
import { calendarActiveSql } from '../../services/CalendarOwnerSettings'
import { mailVerdictMatchesCurrentRevision } from '../../services/email-index/EmailVerdict'
import { emailMessageKindSql } from '../../services/MailIdentityService'
import { taskCategoryPredicate } from '../../services/TaskDevelopmentScope'
import { testTaskExclusionSql } from '../../services/TestObjectMarkerService'
import { activeContactPredicate } from '../../services/contacts/read/selection/predicate'
import { notInProjectInbox } from '../../services/work/orderRules'
import { NAMED_ACCEPTOR } from '../../services/work/orderState'
import { authorizedMessageRead, readableAttachmentPredicate } from './emailMessage'
import { workspaceObjectAiVisibility } from './objectRef'
import { privateCalendarEvent } from './privateCalendarEvents'

export type NewsScope = { tenantId: string; userId: string; from: string; to: string }
type Instant = Date | string

export type MailNewsRow = { id: string; subject: string | null; from_name: string | null; from_email_norm: string | null; at: Instant; preview: string | null; preview_cut: boolean
  bulk: boolean; /** A stored payment judgment of this mail, or a readable PDF. */ receipt: string | null; pdf: boolean; /** The stored verdict calls it fraud or phishing. */ fraud: boolean; weighty: boolean
  /** The mail filter sorted it out. */ filtered?: true }

/** Every mail the user received in the period, what matters most first. Own sent mails are only counted. */
export async function readMailNews(db: Kysely<Database>, scope: NewsScope, owner: { userId: string; accountIds: string[] }): Promise<{ received: MailNewsRow[]; sent: number }> {
  const at = sql`coalesce(em.received_at, em.sent_at, em.ingested_at)`
  // A judgment counts for the text it was made for.
  const current = (judged: string) => sql`EXISTS (SELECT 1 FROM public.object_ref mail WHERE mail.tenant_id = em.tenant_id AND mail.object_type = 'email_message'
    AND mail.object_id = em.id AND mail.source_hash = ${sql.ref(`${judged}.source_hash`)})`
  const { rows } = await sql<MailNewsRow & { sent: boolean }>`
    WITH mail AS MATERIALIZED (
      SELECT em.id, em.tenant_id, em.user_id, em.subject, em.from_name, em.from_email_norm, em.is_auto_generated, em.list_mail, ${at} AS at, ${emailMessageKindSql('em')} = 'sent' AS sent,
        em.body_clean_text, em.snippet
      FROM (${authorizedMessageRead({ tenantId: scope.tenantId, owner }, sql`em.*`)}) em
      WHERE ${at} >= ${scope.from}::timestamptz AND ${at} < ${scope.to}::timestamptz
    )
    , verdict AS MATERIALIZED (
      SELECT em.id FROM public.email_message em JOIN public.email_index_classification v ON ${mailVerdictMatchesCurrentRevision('v', 'em')}
      WHERE em.tenant_id = ${scope.tenantId}::uuid AND em.id = ANY(ARRAY(SELECT mail.id FROM mail)) AND v.kind = 'scam_phishing'
    )
    SELECT em.id, em.subject, em.from_name, em.from_email_norm, em.at, em.sent, em.id IN (SELECT verdict.id FROM verdict) AS fraud,
      em.is_auto_generated OR em.list_mail IS TRUE
        OR coalesce((SELECT gate.mailbox_context_json->>'bulk_band' FROM public.email_qualification gate WHERE gate.tenant_id = em.tenant_id AND gate.email_id = em.id
          ORDER BY gate.processed_at DESC, gate.created_at DESC LIMIT 1) = 'bulk', FALSE)
        OR EXISTS (SELECT 1 FROM public.email_reply_judgment reply WHERE reply.tenant_id = em.tenant_id AND reply.user_id = ${scope.userId}::uuid AND reply.email_id = em.id
          AND reply.revoked_at IS NULL AND reply.reason = 'bulk' AND ${current('reply')}) AS bulk,
      (SELECT fact.kind FROM public.email_payment_fact fact WHERE fact.tenant_id = em.tenant_id AND fact.user_id = em.user_id AND fact.email_message_id = em.id
        AND fact.kind <> 'none' AND ${current('fact')} ORDER BY fact.assessed_at DESC LIMIT 1) AS receipt,
      EXISTS (SELECT 1 FROM public.email_attachment ea WHERE ea.email_message_id = em.id AND ${readableAttachmentPredicate(scope.tenantId, scope.userId)}
        AND ea.is_inline IS NOT TRUE AND (ea.mime_type = 'application/pdf' OR ea.filename ILIKE '%.pdf')) AS pdf,
      EXISTS (SELECT 1 FROM public.email_message_assessment judged WHERE judged.tenant_id = em.tenant_id AND judged.user_id = ${scope.userId}::uuid AND judged.email_message_id = em.id
        AND judged.status = 'complete' AND (judged.important OR judged.urgent OR judged.needs_decision) AND ${current('judged')})
        AND em.id NOT IN (SELECT verdict.id FROM verdict) AS weighty,
      left(body.words, 160) AS preview, char_length(body.words) > 160 AS preview_cut
    FROM mail em CROSS JOIN LATERAL (SELECT btrim(regexp_replace(regexp_replace(left(coalesce(em.body_clean_text, em.snippet, ''), 2000),
      '[\u00AD\u034F\u200B-\u200F\u2060\uFEFF]', '', 'g'), '\\s+', ' ', 'g')) AS words) body
    ORDER BY weighty DESC, em.at DESC, em.id DESC`.execute(db)
  return { received: rows.filter(row => !row.sent), sent: rows.filter(row => row.sent).length }
}

export type CalendarNewsRow = { id: string; title: string | null; closed: boolean; start: Instant | null; is_all_day: boolean; day: string | null; status: string | null; calendar: string | null
  fresh: boolean; changed_at: Instant; dates: number }

/** Appointments whose calendar says that they were entered or changed in the period. The time of the import says nothing: it moves with every sync.
 * Copies and dates of one appointment are one line. One private copy closes all of them. */
export async function readCalendarNews(db: Kysely<Database>, scope: NewsScope): Promise<CalendarNewsRow[]> {
  const { rows } = await sql<CalendarNewsRow>`
    WITH changed AS (
      SELECT ce.id, ce.title, ${privateCalendarEvent('ce')} AS closed, ce.start_time, ce.start_date, ce.is_all_day, ce.status, ec.name AS calendar, ce.source_last_modified_at AS changed_at,
        coalesce(NULLIF(ce.ical_uid, ''), ce.id::text) AS appointment, coalesce(ce.start_time, ce.start_date::timestamptz) AS at,
        coalesce(CASE WHEN coalesce(ce.raw->>'created', ce.raw->>'createdDateTime') ~ '^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d'
          THEN coalesce(ce.raw->>'created', ce.raw->>'createdDateTime')::timestamptz END >= ${scope.from}::timestamptz, FALSE) AS fresh
      FROM public.calendar_event ce LEFT JOIN public.external_container ec ON ec.id = ce.calendar_container_id
      WHERE ce.tenant_id = ${scope.tenantId}::uuid AND ce.user_id = ${scope.userId}::uuid AND ce.deleted_at IS NULL AND ${calendarActiveSql('ec')}
        AND ce.source_last_modified_at >= ${scope.from}::timestamptz AND ce.source_last_modified_at < ${scope.to}::timestamptz
        AND NOT EXISTS (SELECT 1 FROM public.object_ref policy WHERE policy.tenant_id = ce.tenant_id AND policy.object_type = 'calendar_event'
          AND policy.object_id = ce.id AND (policy.no_ai_usage OR policy.deleted_at IS NOT NULL))
    ), ranked AS (
      SELECT *, row_number() OVER (PARTITION BY appointment ORDER BY at < now(), CASE WHEN at < now() THEN now() - at ELSE at - now() END, id) AS place,
        bool_or(closed) OVER (PARTITION BY appointment) AS any_closed FROM changed
    )
    SELECT ranked.id, CASE WHEN any_closed THEN NULL ELSE title END AS title, any_closed AS closed, start_time AS start, is_all_day, start_date::text AS day, status,
      CASE WHEN any_closed THEN NULL ELSE calendar END AS calendar, fresh, changed_at,
      (SELECT count(DISTINCT same.at) FROM changed same WHERE same.appointment = ranked.appointment)::int AS dates
    FROM ranked WHERE place = 1 ORDER BY at < now(), CASE WHEN at < now() THEN now() - at ELSE at - now() END, id`.execute(db)
  return rows
}

export type TaskNewsRow = { id: string; title: string; status: string; priority: string; outcome: string | null; number: string | null; place: string | null; due_date: Instant | null; changed_at: Instant
  fresh: boolean; closed: boolean; proposal: boolean; development: boolean; test: boolean; waits: 'release' | 'acceptance' | 'answer' | null }

/** Every task that changed in the period, with the reasons of "Braucht dich" (WorkReadService.needsPerson) that lie on the order itself.
 * An open question of an employee is not among them, it has a reader of its own. */
export async function readTaskNews(db: Kysely<Database>, scope: NewsScope): Promise<TaskNewsRow[]> {
  const { rows } = await sql<TaskNewsRow>`
    WITH viewer AS MATERIALIZED (SELECT profile.id FROM public.user_profiles profile WHERE profile.tenant_id = ${scope.tenantId}::uuid AND profile.user_id = ${scope.userId}::uuid)
    SELECT t.id, t.title, t.status, t.priority, t.outcome, CASE WHEN t.order_no IS NOT NULL THEN concat_ws('-', project.order_prefix, t.order_no) END AS number,
      coalesce(board.name, project.name, older.name) AS place, t.due_date, t.updated_at AS changed_at, t.created_at >= ${scope.from}::timestamptz AS fresh,
      t.status IN ('done', 'cancelled') AS closed, NOT ${notInProjectInbox('t')} AS proposal, ${taskCategoryPredicate('t', 'dev')} AS development, NOT ${testTaskExclusionSql('t')} AS test,
      CASE WHEN own.owner AND t.outcome = 'accepted' AND t.owner_release = 'pending' THEN 'release'
        WHEN t.status IN ('done', 'cancelled') OR NOT ${notInProjectInbox('t')} THEN NULL
        WHEN t.waiting_for_object_type = 'user_profile' AND t.waiting_for_object_id IN (SELECT id FROM viewer) THEN 'answer'
        WHEN own.owner AND t.order_no IS NOT NULL AND t.status = 'review' THEN CASE WHEN ${NAMED_ACCEPTOR} IS NULL THEN 'acceptance' END END AS waits
    FROM public.task t
    LEFT JOIN public.task_board board ON board.id = t.board_id AND board.tenant_id = t.tenant_id
    LEFT JOIN public.initiative project ON project.id = t.initiative_id AND project.tenant_id = t.tenant_id
    LEFT JOIN public.project older ON older.id = t.project_id AND older.tenant_id = t.tenant_id
    CROSS JOIN LATERAL (SELECT coalesce(project.owner_user_profile_id IN (SELECT id FROM viewer), FALSE) AS owner) own
    WHERE t.tenant_id = ${scope.tenantId}::uuid AND t.deleted_at IS NULL AND t.updated_at >= ${scope.from}::timestamptz AND t.updated_at < ${scope.to}::timestamptz
      AND ${workspaceObjectAiVisibility('task', 't', scope.userId)}
    ORDER BY t.updated_at DESC, t.id DESC`.execute(db)
  return rows
}

export type PeopleNewsRow = { ref: string; name: string; company: boolean; at: Instant }

/** Contacts and companies that were added in the period. */
export async function readPeopleNews(db: Kysely<Database>, scope: NewsScope): Promise<PeopleNewsRow[]> {
  const open = (alias: string, types: string[]) => sql`NOT EXISTS (SELECT 1 FROM public.object_ref policy WHERE policy.tenant_id = ${sql.ref(`${alias}.tenant_id`)}
    AND policy.object_type = ANY(${types}::text[]) AND policy.object_id = ${sql.ref(`${alias}.id`)} AND (policy.no_ai_usage OR policy.deleted_at IS NOT NULL))`
  const { rows } = await sql<PeopleNewsRow>`
    SELECT 'person:' || p.id AS ref, coalesce(NULLIF(btrim(concat_ws(' ', p.first_name, p.last_name)), ''), 'Contact without a name') AS name, FALSE AS company, p.created_at AS at
    FROM public.contact p WHERE p.tenant_id = ${scope.tenantId}::uuid AND ${activeContactPredicate('p')} AND ${open('p', ['person', 'contact'])}
      AND ${connectorContactAiVisibilityPredicate({ tenantIdColumn: 'p.tenant_id', contactIdColumn: 'p.id' })}
      AND p.created_at >= ${scope.from}::timestamptz AND p.created_at < ${scope.to}::timestamptz
    UNION ALL
    SELECT 'company:' || c.id, c.name, TRUE, c.created_at FROM public.company c WHERE c.tenant_id = ${scope.tenantId}::uuid AND c.deleted_at IS NULL AND ${open('c', ['company'])}
      AND c.created_at >= ${scope.from}::timestamptz AND c.created_at < ${scope.to}::timestamptz
    ORDER BY at DESC, ref`.execute(db)
  return rows
}
