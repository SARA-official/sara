import { emailMessageCorrespondencePredicate } from './MailIdentityService'
import { randomUUID } from 'crypto'
import { sql, type Kysely } from 'kysely'
import { getDatabase, type Database } from '../config/database'

type AddressRow = {
  name: string | null
  email: string | null
}

function normalizeEmail(value: string | null | undefined): string | null {
  if (!value) return null
  const trimmed = value.trim().toLowerCase()
  return trimmed.length > 0 ? trimmed : null
}

type AggregatedParticipant = {
  role: 'sender' | 'direct_recipient' | 'cc' | 'bcc'
  messageCount: number
  directMessageCount: number
  ccCount: number
  firstSeenMessageId: string | null
  lastSeenMessageId: string | null
}

export class ThreadParticipantService {
  private db = getDatabase()

  async refreshThreadParticipants(input: { tenantId: string; threadId: string }): Promise<void> {
    // Gmail ingests messages in parallel. Serialize only this tenant/thread's refresh,
    // taking the snapshot AFTER the lock; a failed refill must not leave a partial set.
    await this.db.transaction().execute(async (db) => {
      await db.selectFrom('email_thread').select('id')
        .where('tenant_id', '=', input.tenantId).where('id', '=', input.threadId)
        .forUpdate().executeTakeFirstOrThrow()
      const rows = await db
        .selectFrom('email_message')
        .where(emailMessageCorrespondencePredicate('email_message'))
        .select(['id', 'from_addr', 'to_addrs', 'cc_addrs', 'bcc_addrs', 'body_clean_text'])
        .where('tenant_id', '=', input.tenantId)
        .where('thread_id', '=', input.threadId)
        .where('deleted_at', 'is', null)
        .orderBy('sent_at', 'asc')
        .orderBy('received_at', 'asc')
        .execute()

      const aggregated = new Map<string, AggregatedParticipant>()

      const upsert = (
        email: string | null,
        role: AggregatedParticipant['role'],
        messageId: string
      ) => {
        const normalized = normalizeEmail(email)
        if (!normalized) return
        const key = `${normalized}:${role}`
        const prior = aggregated.get(key)
        const next: AggregatedParticipant = prior || {
          role,
          messageCount: 0,
          directMessageCount: 0,
          ccCount: 0,
          firstSeenMessageId: messageId,
          lastSeenMessageId: messageId,
        }
        next.messageCount += 1
        if (role === 'sender' || role === 'direct_recipient') next.directMessageCount += 1
        if (role === 'cc') next.ccCount += 1
        if (!next.firstSeenMessageId) next.firstSeenMessageId = messageId
        next.lastSeenMessageId = messageId
        aggregated.set(key, next)
      }

      const parseRows = (value: any): AddressRow[] =>
        Array.isArray(value)
          ? value
              .map((row) => ({
                name: typeof row?.name === 'string' ? row.name : null,
                email: normalizeEmail(row?.email || row?.address || null),
              }))
              .filter((row) => row.email)
          : []

      for (const row of rows) {
        const messageId = row.id
        upsert(
          normalizeEmail(row.from_addr?.email || row.from_addr?.address || null),
          'sender',
          messageId
        )
        for (const item of parseRows(row.to_addrs)) upsert(item.email, 'direct_recipient', messageId)
        for (const item of parseRows(row.cc_addrs)) upsert(item.email, 'cc', messageId)
        for (const item of parseRows(row.bcc_addrs)) upsert(item.email, 'bcc', messageId)
      }

      const rankedDirect = [...aggregated.entries()]
        .filter(([, value]) => value.role !== 'cc' && value.role !== 'bcc')
        .sort((a, b) => b[1].directMessageCount - a[1].directMessageCount)
      const primaryEmail = rankedDirect[0]?.[0]?.split(':')[0] || null
      const contactsByEmail = await this.resolveContactsByEmail(input.tenantId, [
        ...new Set([...aggregated.keys()].map((key) => key.split(':')[0]).filter(Boolean)),
      ], db)
      const contactsByLink = await this.resolveContactsByLinkedAddress(
        input.tenantId,
        input.threadId,
        db
      )

      await db.deleteFrom('thread_participant').where('thread_id', '=', input.threadId).execute()

      for (const [key, value] of aggregated.entries()) {
        const email = key.split(':')[0]
        const contactId =
          contactsByEmail.get(email) || contactsByLink.get(email) || null
        await db
          .insertInto('thread_participant')
          .values({
            id: randomUUID(),
            thread_id: input.threadId,
            contact_id: contactId,
            email_norm: email,
            role: value.role,
            first_seen_message_id: value.firstSeenMessageId,
            last_seen_message_id: value.lastSeenMessageId,
            message_count: value.messageCount,
            direct_message_count: value.directMessageCount,
            cc_count: value.ccCount,
            join_type: 'direct',
            leave_type: 'unknown',
            is_primary: value.role !== 'cc' && value.role !== 'bcc' && email === primaryEmail,
            confidence: value.role === 'cc' || value.role === 'bcc' ? 60 : 90,
            updated_at: new Date(),
          })
          // Replace aggregate snapshots, never increment on a repeated refresh.
          .onConflict((oc) => oc.columns(['thread_id', 'email_norm', 'role']).doUpdateSet((eb) => ({
            contact_id: eb.ref('excluded.contact_id'),
            first_seen_message_id: eb.ref('excluded.first_seen_message_id'),
            last_seen_message_id: eb.ref('excluded.last_seen_message_id'),
            message_count: eb.ref('excluded.message_count'),
            direct_message_count: eb.ref('excluded.direct_message_count'),
            cc_count: eb.ref('excluded.cc_count'),
            join_type: eb.ref('excluded.join_type'),
            leave_type: eb.ref('excluded.leave_type'),
            is_primary: eb.ref('excluded.is_primary'),
            confidence: eb.ref('excluded.confidence'),
            updated_at: eb.ref('excluded.updated_at'),
          })))
          .execute()
      }
    })
  }

  private async resolveContactsByEmail(
    tenantId: string,
    emails: string[],
    db: Kysely<Database>
  ): Promise<Map<string, string>> {
    if (emails.length === 0) return new Map()

    const rows = await db
      .selectFrom('contact')
      .select(['id', 'contacts'])
      .where('tenant_id', '=', tenantId)
      .where((eb) =>
        eb.or([
          sql<boolean>`LOWER(COALESCE(contact.contacts->>'email', '')) IN (${sql.join(emails)})`,
          sql<boolean>`EXISTS (
            SELECT 1
            FROM jsonb_array_elements_text(COALESCE(contact.contacts->'emails', '[]'::jsonb)) AS email_value
            WHERE LOWER(email_value) IN (${sql.join(emails)})
          )`,
        ])
      )
      .execute()

    const map = new Map<string, string>()
    // Further addresses the user confirmed live beside the contact card. An address that several people
    // share names nobody.
    const confirmed = await sql<{ email: string; contact_id: string }>`
      SELECT point.value_norm AS email, min(link.person_id::text) AS contact_id
      FROM public.contact_channel_link link
      JOIN public.contact_point point ON point.id = link.contact_point_id AND point.tenant_id = link.tenant_id
      JOIN public.contact person ON person.id = link.person_id AND person.tenant_id = link.tenant_id
        AND person.deleted_at IS NULL
      WHERE link.tenant_id = ${tenantId}::uuid AND link.type = 'email' AND link.valid_to IS NULL
        AND point.type = 'email' AND point.value_norm IN (${sql.join(emails)})
      GROUP BY point.value_norm HAVING count(DISTINCT link.person_id) = 1
    `.execute(db)
    for (const row of confirmed.rows) map.set(row.email, row.contact_id)
    for (const row of rows) {
      const contacts = (row.contacts || {}) as Record<string, unknown>
      const primary = normalizeEmail(typeof contacts.email === 'string' ? contacts.email : null)
      if (primary) map.set(primary, row.id)

      const emailsValue = contacts.emails
      if (Array.isArray(emailsValue)) {
        for (const value of emailsValue) {
          if (typeof value === 'string') {
            const normalized = normalizeEmail(value)
            if (normalized) map.set(normalized, row.id)
            continue
          }
          if (value && typeof value === 'object') {
            const raw =
              typeof (value as { value?: unknown }).value === 'string'
                ? (value as { value?: string }).value
                : typeof (value as { email?: unknown }).email === 'string'
                  ? (value as { email?: string }).email
                  : null
            const normalized = normalizeEmail(raw)
            if (normalized) map.set(normalized, row.id)
          }
        }
      }
    }

    return map
  }

  /**
   * A mail link says in which role the contact took part, not with which address. Only the address in
   * that role belongs to the contact. The other people on the mail, and the mailbox owner's own address,
   * do not. With several recipients in the role the address stays open; addresses stored at the contact
   * are found by resolveContactsByEmail.
   */
  private async resolveContactsByLinkedAddress(
    tenantId: string,
    threadId: string,
    db: Kysely<Database>
  ): Promise<Map<string, string>> {
    const rows = await db
      .selectFrom('email_contact_link as ecl')
      .innerJoin('email_message as em', 'em.id', 'ecl.email_message_id')
      .where(emailMessageCorrespondencePredicate('em'))
      .select([
        'em.from_email_norm',
        'em.to_emails_norm',
        'em.cc_emails_norm',
        'em.bcc_emails_norm',
        'ecl.contact_id',
        'ecl.link_role',
      ])
      .where('ecl.tenant_id', '=', tenantId)
      .where('em.tenant_id', '=', tenantId)
      .where('em.thread_id', '=', threadId)
      .execute()

    const map = new Map<string, string>()
    const claims = new Map<string, Set<string>>()
    for (const row of rows) {
      const contactId = row.contact_id
      if (!contactId) continue
      const inRole: Record<string, unknown> = {
        from: [row.from_email_norm],
        to: row.to_emails_norm,
        cc: row.cc_emails_norm,
        bcc: row.bcc_emails_norm,
      }
      const values = inRole[row.link_role]
      const addresses = new Set(
        (Array.isArray(values) ? values : [])
          .map((value) => normalizeEmail(typeof value === 'string' ? value : null))
          .filter((email): email is string => Boolean(email))
      )
      if (addresses.size !== 1) continue
      const address = [...addresses][0]!
      claims.set(address, (claims.get(address) ?? new Set()).add(contactId))
    }
    // Two contacts for one address contradict each other. Then the address names nobody.
    for (const [address, contacts] of claims) if (contacts.size === 1) map.set(address, [...contacts][0]!)

    return map
  }
}

export const threadParticipantService = new ThreadParticipantService()
