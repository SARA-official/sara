import {
  emailSpeakerOriginalsBatchRepositorySql,
  emailSpeakerOriginalsRepositorySql,
  type EmailSpeakerOriginalRow,
} from '../db/repositories/emailMessage'
import { sql, type Kysely, type RawBuilder, type Selectable } from 'kysely'
import { getDatabase, type ContactTable, type Database } from '../config/database'
import type { OwnIdentityAddressRole } from './OwnIdentityService'
import type { EmailSegmentOriginal, SegmentedEmail } from './EmailThreadSegmenter'
import { projectEmailSpeakerView } from './EmailMessageSpeakerView'
import { emailMessageAiUsablePredicate } from './MailIdentityService'
import { mailboxReadSourcePredicate, mailboxSourcePredicate, type MailboxUse } from './MailboxReadAccess'

export type EmailSpeakerView = ReturnType<typeof projectEmailSpeakerView>
export type EmailSpeakerScope = {
  tenantId: string
  userId: string
  sourceAccountId: string
}
export type EmailSpeakerOriginalTarget = {
  provider: Database['email_message']['source_provider']
  sourceObjectId: string
  threadId: string | null
  inReplyTo: string | null
  references: readonly string[]
  sentAt: Date | null
  receivedAt: Date | null
  ingestedAt?: Date | null
}
export type EmailSpeakerOriginalLookup = EmailSpeakerScope & EmailSpeakerOriginalTarget
type SpeakerViewRow = {
  id: string
  email_message_id: string
  source_hash: string
  segments_version: number
  segments_hash: string
  source_kind: 'html' | 'text'
  view_text: string
  view_hash: string
  segments: Array<EmailSpeakerView['segments'][number] & { id: string }>
}
type Dependencies = {
  db?: Kysely<Database>
  /** Showing a mail reads every retained mailbox; jobs and judgments only connected ones. */
  use: MailboxUse
  /** Processing only: a backfill the owner starts for their disconnected mailboxes too. */
  includeRevoked?: boolean
  getAddressRoles?: (
    tenantId: string,
    userId: string
  ) => Promise<Map<string, OwnIdentityAddressRole>>
  findByEmails?: (tenantId: string, emails: string[]) => Promise<Selectable<ContactTable>[]>
}

export function normalizeEmailSpeakerMessageId(value: string | null | undefined): string | null {
  return value?.trim().replace(/^<|>$/g, '').trim().toLowerCase() || null
}

/** Prefer the stored source identity; legacy rows retain the exact PostgreSQL serialization. */
export function emailSpeakerSourceHashSql(alias: string): RawBuilder<string> {
  return sql<string>`COALESCE(${sql.ref(`${alias}.speaker_source_hash`)}, encode(sha256(convert_to(jsonb_build_array(${sql.ref(`${alias}.body_html`)}, ${sql.ref(`${alias}.body_text`)},
    ${sql.ref(`${alias}.from_email_norm`)},${sql.ref(`${alias}.from_name`)},${sql.ref(`${alias}.from_addr`)},
    (${sql.ref(`${alias}.sent_at`)} AT TIME ZONE 'UTC'),(${sql.ref(`${alias}.received_at`)} AT TIME ZONE 'UTC'),
    (${sql.ref(`${alias}.ingested_at`)} AT TIME ZONE 'UTC'),
    ${sql.ref(`${alias}.in_reply_to`)},${sql.ref(`${alias}.references`)},${sql.ref(`${alias}.message_id_header`)})::text, 'UTF8')), 'hex'))`
}

/** These reads are evidence for one exact mailbox owner, with current source and thread AI policy. */
export function admittedSpeakerSource(
  alias: string, userId: string | RawBuilder<string>, use: MailboxUse, includeRevoked = false
) {
  const ref = (column: string) => sql.ref(`${alias}.${column}`)
  return sql<boolean>`${emailMessageAiUsablePredicate(alias)}
    AND ${use === 'processing' && includeRevoked
      ? sql`${mailboxReadSourcePredicate({ tenantId: `${alias}.tenant_id`, ownerUserId: `${alias}.user_id`, sourceAccountId: `${alias}.source_account_id` }, userId, false)} AND EXISTS (SELECT 1 FROM public.integration_account backfilled
          WHERE backfilled.tenant_id=${sql.ref(`${alias}.tenant_id`)} AND backfilled.id=${sql.ref(`${alias}.source_account_id`)}
            AND backfilled.status IN ('active', 'revoked'))`
      : mailboxSourcePredicate(use, { tenantId: `${alias}.tenant_id`, ownerUserId: `${alias}.user_id`, sourceAccountId: `${alias}.source_account_id` }, userId, false)}
    AND NOT EXISTS (SELECT 1 FROM public.integration_account deleted_mailbox
      WHERE deleted_mailbox.tenant_id=${ref('tenant_id')} AND deleted_mailbox.id=${ref('source_account_id')}
        AND deleted_mailbox.deleted_at IS NOT NULL)
    AND NOT EXISTS (SELECT 1 FROM public.email_thread deleted_thread
      WHERE deleted_thread.tenant_id=${ref('tenant_id')} AND deleted_thread.id=${ref('thread_id')} AND deleted_thread.deleted_at IS NOT NULL)
    AND NOT EXISTS (SELECT 1 FROM public.object_ref blocked_thread
      WHERE blocked_thread.tenant_id=${ref('tenant_id')} AND blocked_thread.object_type='email_thread'
        AND blocked_thread.object_id=${ref('thread_id')}
        AND (blocked_thread.no_ai_usage OR blocked_thread.deleted_at IS NOT NULL))`
}

/** Complete admitted RFC/thread history in the same real user mailbox; no hidden count limit. */
export function emailSpeakerOriginalsSql(
  input: EmailSpeakerOriginalLookup,
  ownAddresses: readonly string[],
  use: MailboxUse,
  includeRevoked = false
) {
  return emailSpeakerOriginalsRepositorySql(
    input, ownAddresses, admittedSpeakerSource('em', input.userId, use, includeRevoked),
    normalizeEmailSpeakerMessageId
  )
}

export function emailSpeakerOriginalsBatchSql(
  scope: EmailSpeakerScope,
  targets: readonly EmailSpeakerOriginalTarget[],
  ownAddresses: readonly string[],
  use: MailboxUse,
  includeRevoked = false
) {
  return emailSpeakerOriginalsBatchRepositorySql(
    scope, targets, ownAddresses, admittedSpeakerSource('em', scope.userId, use, includeRevoked),
    normalizeEmailSpeakerMessageId
  )
}

function ownSpeakerAddresses(addressRoles: ReadonlyMap<string, OwnIdentityAddressRole>) {
  return [...addressRoles]
    .filter(([, role]) => role === 'own')
    .map(([email]) => email.trim().toLowerCase())
}

function distinctSpeakerOriginals(rows: readonly EmailSpeakerOriginalRow[]): EmailSegmentOriginal[] {
  const seen = new Set<string>()
  const originals: EmailSegmentOriginal[] = []
  for (const row of rows) {
    const identity =
      normalizeEmailSpeakerMessageId(row.message_id_header) ??
      normalizeEmailSpeakerMessageId(row.internet_message_id) ??
      row.id
    if (seen.has(identity)) continue
    seen.add(identity)
    originals.push({
      id: row.id,
      author: { email: row.from_email_norm, name: row.from_name },
      sentAt: row.sent_at ? new Date(row.sent_at).toISOString() : null,
      bodyHtml: row.body_html,
      bodyText: row.body_text,
    })
  }
  return originals
}

/** saved_email/speaker_source must expose id, tenant_id, user_id, source_account_id and speaker_source_hash. */
export function emailSpeakerViewInsertSql(view: EmailSpeakerView, sourceCte = 'saved_email') {
  const source = sql.table(sourceCte)
  return sql<{ id: string; tenant_id: string; email_message_id: string; view_hash: string }>`
    INSERT INTO public.email_message_speaker_view AS stored
      (tenant_id,email_message_id,user_id,source_account_id,source_hash,segments_version,segments_hash,source_kind,view_text,view_hash)
    SELECT tenant_id,id,user_id,source_account_id,speaker_source_hash,
      ${view.segments_version},${view.segments_hash},${view.source_kind},${view.view_text},${view.view_hash}
    FROM ${source}
    WHERE true
    ON CONFLICT (tenant_id,email_message_id,source_hash,segments_version,segments_hash) DO UPDATE
      SET view_hash = CASE WHEN stored.view_text = excluded.view_text
          AND stored.view_hash = excluded.view_hash AND stored.source_kind = excluded.source_kind
        THEN stored.view_hash ELSE NULL END,
      observed_at = clock_timestamp()
    RETURNING id,tenant_id,email_message_id,view_hash
  `
}

/** Text is stored once on the immutable parent. Repeated imports retain all child IDs/metadata. */
export function emailSpeakerSegmentsInsertSql(
  view: EmailSpeakerView,
  parentCte = 'saved_speaker_view'
) {
  return sql<{ id: string }>`
    INSERT INTO public.email_message_segment
      (tenant_id,view_id,index,kind,start_char,end_char,text_hash,author_email,author_name,author_role,contact_ref,
       sent_at,via,confidence,orig_message_id,source_start,source_end,quoted,links,reply_to_segment,edit)
    SELECT parent.tenant_id,parent.id,segment.index,segment.kind,segment.start_char,segment.end_char,segment.text_hash,
      segment.author->>'email',segment.author->>'name',segment.author->>'role',(segment.author->>'contact_ref')::uuid,
      segment.sent_at,segment.via,segment.confidence,segment.orig_message_id::uuid,
      segment.source_start,segment.source_end,segment.quoted,segment.links,segment.reply_to_segment,segment.edit
    FROM ${sql.table(parentCte)} parent
    CROSS JOIN jsonb_to_recordset(${JSON.stringify(view.segments)}::jsonb) AS segment(
      index integer,kind text,start_char integer,end_char integer,text_hash text,author jsonb,
      sent_at text,via text,confidence text,orig_message_id text,source_start integer,source_end integer,
      quoted boolean,links jsonb,reply_to_segment integer,edit text)
    WHERE true
    ON CONFLICT (tenant_id,view_id,index) DO NOTHING
    RETURNING id
  `
}

export class EmailMessageSpeakerViewService {
  constructor(private readonly dependencies: Dependencies) {}

  private getAddressRoles(tenantId: string, userId: string) {
    const getAddressRoles =
      this.dependencies.getAddressRoles ??
      (async (tenantId, userId) => {
        const { ownIdentityService } = await import('./OwnIdentityService')
        return ownIdentityService.getAddressRoles(tenantId, userId)
      })
    return getAddressRoles(tenantId, userId)
  }

  async loadOriginals(input: EmailSpeakerOriginalLookup) {
    const addressRoles = await this.getAddressRoles(input.tenantId, input.userId)
    if (!input.sentAt && !input.receivedAt && !input.ingestedAt)
      return { addressRoles, originals: [] as EmailSegmentOriginal[] }
    const rows = (
      await emailSpeakerOriginalsSql(input, ownSpeakerAddresses(addressRoles), this.dependencies.use, this.dependencies.includeRevoked).execute(
        this.dependencies.db ?? getDatabase()
      )
    ).rows
    return { addressRoles, originals: distinctSpeakerOriginals(rows) }
  }

  /** The backfill page has one mailbox and one identity snapshot. */
  async loadOriginalsBatch(scope: EmailSpeakerScope, targets: readonly EmailSpeakerOriginalTarget[]) {
    const addressRoles = await this.getAddressRoles(scope.tenantId, scope.userId)
    const rowsByTarget = targets.map((): EmailSpeakerOriginalRow[] => [])
    if (targets.some(target => target.sentAt ?? target.receivedAt ?? target.ingestedAt)) {
      const { rows } = await emailSpeakerOriginalsBatchSql(
        scope, targets, ownSpeakerAddresses(addressRoles), this.dependencies.use, this.dependencies.includeRevoked
      ).execute(this.dependencies.db ?? getDatabase())
      for (const row of rows) {
        for (const [position, rank] of row.target_ranks) rowsByTarget[position][rank - 1] = row
      }
    }
    return { addressRoles, originalsByTarget: rowsByTarget.map(distinctSpeakerOriginals) }
  }

  async project(
    tenantId: string,
    segmented: SegmentedEmail,
    addressRoles: ReadonlyMap<string, OwnIdentityAddressRole>
  ): Promise<EmailSpeakerView> {
    const emails = [
      ...new Set(
        segmented.segments
          .map((segment) => segment.author.email?.trim().toLowerCase())
          .filter((email): email is string => Boolean(email))
      ),
    ]
    const { contactService, extractLabeledEmails } = await import('./ContactService')
    const findByEmails =
      this.dependencies.findByEmails ??
      ((scope, addresses) => contactService.findByEmails(scope, addresses))
    const contacts = emails.length ? await findByEmails(tenantId, emails) : []
    const contactRefs = new Map<string, string | null>()
    for (const contact of contacts) {
      if (contact.tenant_id !== tenantId) continue
      for (const { value } of extractLabeledEmails([
        contact.contacts?.email,
        contact.contacts?.emails,
      ])) {
        const email = value.toLowerCase()
        contactRefs.set(
          email,
          contactRefs.has(email) && contactRefs.get(email) !== contact.id ? null : contact.id
        )
      }
    }
    return projectEmailSpeakerView(segmented, { addressRoles, contactRefs })
  }

  /** Snapshot guard prevents a lazy/backfill computation from attaching itself to a changed raw source.
   * Inserts metadata only; never updates the email row, its timestamps, original bodies or legacy hashes.
   */
  async persistCurrentSource(
    input: EmailSpeakerScope & {
      emailId: string
      sourceHash: string
      view: EmailSpeakerView
      originalIds?: readonly string[]
    }
  ): Promise<{ id: string; view_hash: string } | null> {
    // A page read may precede a No-AI, thread or mailbox change. Check the original inputs
    // in the writer's snapshot along with the target source hash.
    const originalsStillAdmitted = input.originalIds?.length ? sql`
        AND NOT EXISTS (
          SELECT 1 FROM unnest(${input.originalIds}::uuid[]) AS expected(id)
          WHERE NOT EXISTS (
            SELECT 1 FROM public.email_message original
            WHERE original.id = expected.id AND original.tenant_id = em.tenant_id
              AND original.user_id = em.user_id AND original.source_account_id = em.source_account_id
              AND original.source_provider = em.source_provider
              AND ${admittedSpeakerSource('original', input.userId, this.dependencies.use, this.dependencies.includeRevoked)}
          )
        )` : sql``
    const result = await sql<{ id: string; view_hash: string }>`WITH speaker_source AS (
      SELECT em.id,em.tenant_id,em.user_id,em.source_account_id,${emailSpeakerSourceHashSql('em')} AS speaker_source_hash
      FROM public.email_message em
      WHERE em.tenant_id=${input.tenantId}::uuid AND em.user_id=${input.userId}::uuid
        AND em.source_account_id=${input.sourceAccountId}::uuid AND em.id=${input.emailId}::uuid
        AND ${admittedSpeakerSource('em', input.userId, this.dependencies.use, this.dependencies.includeRevoked)}
        AND ${emailSpeakerSourceHashSql('em')} = ${input.sourceHash}
        ${originalsStillAdmitted}
    ), saved_speaker_view AS (${emailSpeakerViewInsertSql(input.view, 'speaker_source')}),
    saved_speaker_segments AS (${emailSpeakerSegmentsInsertSql(input.view)})
    SELECT id,view_hash FROM saved_speaker_view`.execute(this.dependencies.db ?? getDatabase())
    return result.rows[0] ?? null
  }

  async readCurrent(input: EmailSpeakerScope & { emailId: string; segmentsVersion: number; viewId?: string }): Promise<SpeakerViewRow | null> {
    return (await this.readCurrentMany([input]))[0] ?? null
  }

  /** Same current source hash, owner, account and AI predicates for every selected message. */
  async readCurrentMany(inputs: readonly (EmailSpeakerScope & { emailId: string; segmentsVersion: number; viewId?: string })[]): Promise<Array<SpeakerViewRow | null>> {
    if (!inputs.length) return []
    const requested = inputs.map((input, position) => ({ position, tenant_id: input.tenantId, user_id: input.userId,
      source_account_id: input.sourceAccountId, email_id: input.emailId,
      segments_version: input.segmentsVersion, view_id: input.viewId ?? null }))
    const result = await sql<SpeakerViewRow & { position: number }>`
      /* named_plan:speaker_view_current_v1 */
      WITH requested AS MATERIALIZED (
        SELECT * FROM jsonb_to_recordset(${JSON.stringify(requested)}::jsonb) AS request(
          position integer, tenant_id uuid, user_id uuid, source_account_id uuid, email_id uuid,
          segments_version integer, view_id uuid)
      )
SELECT DISTINCT ON (requested.position) requested.position, view.id,view.email_message_id,view.source_hash,view.segments_version,view.segments_hash,
      view.source_kind,view.view_text,view.view_hash,
      COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'id',segment.id,'index',segment.index,'kind',segment.kind,'start_char',segment.start_char,'end_char',segment.end_char,
        'text_hash',segment.text_hash,'author',jsonb_build_object('email',segment.author_email,'name',segment.author_name,
          'role',segment.author_role,'contact_ref',segment.contact_ref),
        'sent_at',segment.sent_at,'via',segment.via,'confidence',segment.confidence,'orig_message_id',segment.orig_message_id,
        'source_start',segment.source_start,'source_end',segment.source_end,'quoted',segment.quoted,'links',segment.links,
        'reply_to_segment',segment.reply_to_segment,'edit',segment.edit) ORDER BY segment.index)
        FROM public.email_message_segment segment WHERE segment.tenant_id=view.tenant_id AND segment.view_id=view.id),'[]'::jsonb) AS segments
      FROM requested JOIN public.email_message em ON em.id=requested.email_id
        JOIN public.email_message_speaker_view view
        ON view.tenant_id=em.tenant_id AND view.email_message_id=em.id AND view.user_id=em.user_id
          AND view.source_account_id=em.source_account_id AND view.source_hash=${emailSpeakerSourceHashSql('em')}
      WHERE em.tenant_id=requested.tenant_id AND em.user_id=requested.user_id
        AND em.source_account_id=requested.source_account_id AND em.id=requested.email_id
        AND ${admittedSpeakerSource('em', sql<string>`requested.user_id`, this.dependencies.use, this.dependencies.includeRevoked)} AND view.segments_version=requested.segments_version
        AND (requested.view_id IS NULL OR view.id=requested.view_id)
      ORDER BY requested.position,view.observed_at DESC,view.id DESC`.execute(this.dependencies.db ?? getDatabase())
    const rows = new Map(result.rows.map(row => [row.position, row]))
    return inputs.map((_, position) => {
      const row = rows.get(position)
      if (!row) return null
      const { position: _position, ...view } = row
      return { ...view, segments: view.segments.map(segment => ({ ...segment,
        text: view.view_text.slice(segment.start_char, segment.end_char) })) }
    })
  }

}

export const emailMessageSpeakerViewService = new EmailMessageSpeakerViewService({ use: 'processing' })
