import { createHash } from 'node:crypto'
import ICAL from 'ical.js'
import { simpleParser, type ParsedMail } from 'mailparser'
import { sql } from 'kysely'
import { getDatabase } from '../config/database'
import { integrationAccountService } from './IntegrationAccountService'
import { imapMailboxService } from './ImapMailboxService'
import { getSupabaseServiceClient } from '../lib/auth'
import { mailboxReadAccountPredicate } from './MailboxReadAccess'
import { calendarActiveSql, calendarItemVisibleSql } from './CalendarOwnerSettings'
import { prepareTimeZones } from './CalDavCalendarSync'
import { getDatabaseTenantContext } from './DatabaseTenantContext'

type Invitation = {
  uid: string; message: string; method: string; organizer: string | null; date: string | null
  original: string | null; sequence: number; stamp: string; title: string; consistent: boolean; digest: string
}
const email = (value: unknown) => typeof value === 'string' && /^mailto:[^\s@]+@[^\s@]+$/i.test(value)
  ? value.slice(7).toLowerCase() : null
const instant = (value: unknown) => value instanceof ICAL.Time
  ? value.isDate ? value.toString() : value.zone === ICAL.Timezone.localTimezone ? null : value.toJSDate().toISOString()
  : null

/** MIME assertions are evidence only, even when the envelope and calendar addresses agree. */
export function readInvitationParts(mail: ParsedMail, message: string, owner: string) {
  const entries: Invitation[] = []
  const sender = mail.from?.value.length === 1 ? mail.from.value[0]?.address?.toLowerCase() : undefined
  const recipients = [mail.to, mail.cc].flat().flatMap(list => list?.value.map(a => a.address?.toLowerCase()) ?? [])
  for (const part of mail.attachments) {
    if (!['text/calendar', 'application/ics'].includes(part.contentType.toLowerCase()) && !/\.ics$/i.test(part.filename || '')) continue
    const type = part.headers.get('content-type')
    const methodParam = type && typeof type === 'object' && 'params' in type ? type.params.method?.toUpperCase() : undefined
    const root = new ICAL.Component(ICAL.parse(part.content.toString('utf8')))
    if (root.name !== 'vcalendar') throw new Error('INVALID_CALENDAR_PART')
    // Keep an unresolved floating invitation visible as uncertain. Never resolve a
    // missing time zone against this process's locale or another mailbox's defaults.
    let resolved = true
    try { prepareTimeZones(root, undefined) } catch { resolved = false }
    const method = String(root.getFirstPropertyValue('method') || 'PUBLISH').toUpperCase()
    for (const item of root.getAllSubcomponents('vevent')) {
      const uid = String(item.getFirstPropertyValue('uid') || '')
      if (!uid) throw new Error('INVITATION_UID_MISSING')
      const organizer = email(item.getFirstPropertyValue('organizer'))
      const attendees = item.getAllProperties('attendee')
      const addresses = attendees.map(p => email(p.getFirstValue()))
      const delegated = [...attendees, ...item.getAllProperties('organizer')].some(p =>
        p.getParameter('delegated-to') || p.getParameter('delegated-from') || p.getParameter('sent-by'))
      const original = instant(item.getFirstPropertyValue('recurrence-id'))
      const stamp = instant(item.getFirstPropertyValue('dtstamp')) || ''
      const sequence = Number(item.getFirstPropertyValue('sequence') || 0)
      const consistent = resolved && !!sender && !!organizer && !!stamp && recipients.includes(owner) && !delegated &&
        Number.isSafeInteger(sequence) && sequence >= 0 && (!item.hasProperty('recurrence-id') || !!original) &&
        method === methodParam && (method === 'REPLY' ? organizer === owner && addresses.includes(sender)
          : ['REQUEST','CANCEL'].includes(method) && sender === organizer && addresses.includes(owner))
      entries.push({ uid, message, original, stamp, sequence, method, organizer, consistent,
        title: String(item.getFirstPropertyValue('summary') || ''), date: instant(item.getFirstPropertyValue('dtstart')),
        digest: createHash('sha256').update(item.toString()).digest('hex') })
    }
  }
  return entries
}

export function classifyInvitations(entries: Invitation[]) {
  const bySlot = new Map<string, Invitation[]>()
  const key = (item: Invitation, original = item.original) => JSON.stringify([item.uid, item.organizer, original])
  const compare = (a: Invitation, b: Invitation) => b.sequence - a.sequence || b.stamp.localeCompare(a.stamp)
  for (const item of entries) {
    if (!item.consistent || item.method === 'REPLY') continue
    const group = bySlot.get(key(item)) ?? []
    group.push(item)
    bySlot.set(key(item), group)
  }
  for (const group of bySlot.values()) group.sort(compare)
  return entries.map(item => {
    if (!item.consistent) return 'uncertain'
    if (item.method === 'REPLY') return 'reply'
    const latest = bySlot.get(key(item))![0]!
    const master = bySlot.get(key(item, null))?.[0]
    if (item.original && !master) return 'uncertain'
    if (master?.method === 'CANCEL' && item.original && compare(master, item) <= 0) return 'superseded'
    if (compare(latest, item)) return 'superseded'
    if (bySlot.get(key(item))!.some(other => !compare(other, item) &&
      (other.digest !== item.digest || other.method !== item.method))) return 'conflict'
    if (item !== latest) return 'duplicate'
    return item.method === 'CANCEL' ? 'cancelled' : 'current'
  })
}

// Google stores the original offset, while iTIP and DAV can use UTC. Only
// timed slots with an explicit zone may be compared as instants.
export function sameInvitationSlot(original: string, stored: string | null) {
  if (!stored) return false
  if (/^\d{4}-\d{2}-\d{2}$/.test(original)) return original === stored
  const zoned = /T.*(?:Z|[+-]\d{2}:\d{2})$/i
  return zoned.test(original) && zoned.test(stored) && Date.parse(original) === Date.parse(stored)
}

/** The account/attachment index selects originals, including messages imported before scheduling support. */
export async function imapInvitations(tenantId: string, userId: string, accountId: string) {
  const actor = getDatabaseTenantContext()
  if (actor?.tenantId !== tenantId || actor.userId !== userId) throw new Error('INVITATION_SCOPE_INVALID')
  const db = getDatabase()
  const { rows } = await sql<{ id: string; account_email: string | null; eml_object_key: string | null;
    eml_size_bytes: string | null; eml_sha256: string | null; message_id_header: string | null;
    folder: string | null; uid: string | null; validity: string | null; unavailable: boolean }>`
    select distinct on (m.id) m.id, a.account_email, r.eml_object_key, r.eml_size_bytes, r.eml_sha256,
      m.message_id_header,
      coalesce(src.fetch_hint->>'folder_path',m.imap_folder,m.raw->>'folder') as folder,
      coalesce(src.fetch_hint->>'uid',m.imap_uid::text,m.raw->>'uid') as uid,
      coalesce(src.fetch_hint->>'uidvalidity',m.imap_uidvalidity::text,m.raw->>'uidvalidity') as validity,
      src.fetch_hint->>'imap_invitation_state' in ('deleted','missing','generation_changed') as unavailable
    from public.email_attachment att
    join public.email_message m on m.id=att.email_message_id and m.tenant_id=att.tenant_id and m.user_id=att.user_id
      and m.source_account_id=att.source_account_id and m.source_provider='imap'
    join public.integration_account a on a.id=m.source_account_id and a.user_id=m.user_id and a.tenant_id=m.tenant_id
      and a.provider='imap' and a.status='active' and a.deleted_at is null and ${mailboxReadAccountPredicate('a', userId, false)}
    left join public.email_attachment_source src on src.tenant_id=m.tenant_id and src.user_id=m.user_id
      and src.source_account_id=a.id and src.source_provider='imap' and src.email_attachment_id=att.id
    left join public.email_message_raw r on r.tenant_id=m.tenant_id and r.email_message_id=m.id and r.eml_status='stored'
    where att.tenant_id=${tenantId}::uuid and att.user_id=${userId}::uuid and att.source_account_id=${accountId}::uuid
      and att.deleted_at is null and att.superseded_at is null and att.source_provider='imap'
      and m.deleted_at is null and m.sync_state='active' and m.provider_state is distinct from 'deleted'
      and (lower(split_part(att.mime_type,';',1)) in ('text/calendar','application/ics') or att.filename ilike '%.ics')
      and not exists (select from public.email_attachment sibling where sibling.email_message_id=m.id and
        (sibling.deleted_at is not null or exists (select from public.object_ref ref where ref.tenant_id=m.tenant_id
          and ref.object_id in (sibling.id,sibling.asset_id,m.id,m.thread_id,a.id) and (ref.deleted_at is not null
            or ref.no_ai_usage or (ref.visibility_scope <> 'tenant' and ref.owner_user_id is distinct from m.user_id)))))
    order by m.id, (src.fetch_hint->>'imap_invitation_state'='present') desc nulls last, src.id`.execute(db)
  const entries: Invitation[] = []
  let missing = 0
  for (const row of rows) {
    const key = `tenant/${tenantId}/mail/${row.id}/raw.eml`
    if (row.unavailable) { missing++; continue }
    try {
      let source: Buffer
      if (row.eml_object_key || row.eml_sha256 || row.eml_size_bytes) {
        if (row.eml_object_key !== key || !row.eml_sha256 || !row.eml_size_bytes) throw new Error('EML_INCOMPLETE')
        const { data, error } = await getSupabaseServiceClient().storage.from('assets').download(key)
        if (!data || error) throw new Error('EML_NOT_AVAILABLE')
        source = Buffer.from(await data.arrayBuffer())
        if (BigInt(source.length) !== BigInt(row.eml_size_bytes) || createHash('sha256').update(source).digest('hex') !== row.eml_sha256)
          throw new Error('EML_INTEGRITY_MISMATCH')
      } else {
        // Historical imports without an archived original use their exact read-only IMAP locator.
        // Never retry an archive integrity failure via a different source or search by title.
        if (!row.folder || !row.uid || !row.validity || !/^[1-9]\d{0,9}$/.test(row.uid) ||
            !/^[1-9]\d{0,9}$/.test(row.validity)) throw new Error('IMAP_LOCATOR_MISSING')
        const account = await integrationAccountService.getActiveAccount(tenantId,userId,'imap',accountId)
        if (!account || account.id !== accountId || account.tenant_id !== tenantId || account.user_id !== userId ||
            account.provider !== 'imap') throw new Error('IMAP_ACCOUNT_UNAVAILABLE')
        const secret = await integrationAccountService.getImapSecret(accountId)
        const bytes = await imapMailboxService.downloadMessageSource({ account, password:secret.password,
          metadata:secret.metadata, folderPath:row.folder, uid:Number(row.uid), uidvalidity:row.validity })
        if (!bytes) throw new Error('IMAP_ORIGINAL_UNAVAILABLE')
        source = bytes
      }
      const message = await simpleParser(source)
      if (row.message_id_header && message.messageId?.trim().toLowerCase() !== row.message_id_header.trim().toLowerCase())
        throw new Error('IMAP_ORIGINAL_CHANGED')
      const parsed = readInvitationParts(message, row.id, row.account_email?.toLowerCase() || '')
      if (!parsed.length) missing++
      entries.push(...parsed)
    } catch { missing++ }
  }
  const states = classifyInvitations(entries)
  const uids = [...new Set(entries.filter(item => item.consistent).map(item => item.uid))]
  const matches = uids.length ? (await sql<{ id: string; uid: string; name: string; organizer: string | null;
    original: string | null; series: string; calendar: string; start: Date | null }>`
    select e.id, e.ical_uid as uid, coalesce(c.owner_settings->>'display_name',c.name) as name,
      lower(case when e.source_provider='sara' and e.raw ? 'ics_import'
        then e.raw#>>'{ics_import,organizer}' else at.email end) as organizer,
      e.recurrence_id as original, c.id as calendar,
      coalesce(e.series_master_source_object_id,e.source_object_id) as series, e.start_time as start
    from public.calendar_event e join public.external_container c on c.id=e.calendar_container_id
      and c.tenant_id=e.tenant_id and c.user_id=e.user_id and c.source_account_id=e.source_account_id
      and c.source_provider=e.source_provider and c.deleted_at is null and ${calendarActiveSql('c')}
    join public.integration_account a on a.id=e.source_account_id and a.tenant_id=e.tenant_id and a.user_id=e.user_id
      and a.provider=e.source_provider::text and a.status='active' and a.deleted_at is null and a.enabled_products->>'calendar'='true'
    left join public.calendar_attendee at on at.calendar_event_id=e.id and at.is_organizer
    where e.tenant_id=${tenantId}::uuid and e.user_id=${userId}::uuid and e.ical_uid=any(${uids}::text[])
      and e.visibility not in ('private','confidential') and e.deleted_at is null and e.status <> 'cancelled'
      and not e.is_cancelled_instance and e.sync_state='active' and ${calendarItemVisibleSql('e','c')}
      and not exists(select from public.object_ref ref where ref.tenant_id=e.tenant_id and ref.object_id in (e.id,a.id,c.id)
        and (ref.deleted_at is not null or ref.no_ai_usage or (ref.visibility_scope<>'tenant' and ref.owner_user_id is distinct from e.user_id)))
    order by e.start_time,e.start_date,e.id`.execute(db)).rows : []
  return { missing, items: entries.map((item, index) => {
    const links = new Map<string, { id: string; name: string }>()
    if (item.consistent) for (const match of matches) {
      if (match.uid !== item.uid || match.organizer !== item.organizer || (item.original && !sameInvitationSlot(item.original, match.original))) continue
      const key = JSON.stringify([match.calendar, match.series])
      if (!links.has(key)) links.set(key, { id: match.id, name: match.name })
    }
    return { title: item.title, date: item.date || item.original, message: item.message, method: item.method,
      organizer: item.organizer, state: states[index], links: [...links.values()] }
  }) }
}
