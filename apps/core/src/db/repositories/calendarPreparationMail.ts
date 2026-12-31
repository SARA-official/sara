import { calendarOccurrenceRows, calendarOccurrenceVisibleSql } from '../../services/calendarOccurrenceRows'
import { readCompactCalendarInventory } from '../../services/lagebild/CalendarSeriesInventory'
// Mail beside calendar events, read once for all events of one page. Which event may be searched
// for at all is decided here, on the stored event and the stored attendees, not on a display text.
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { isPrivateCalendarEvent, privateCalendarEvent } from './privateCalendarEvents'
import { emailMessageCorrespondencePredicate } from '../../services/MailIdentityService'
import { mailboxReadAccountPredicate } from '../../services/MailboxReadAccess'

type Scope = { tenantId: string; userId: string }
/** `names` are the stored companies that the title names. `since` is the end of the last event of the same
 * series or title that has taken place, or the time of the invitation if there was none. */
export type PreparationEvent = { id: string; title: string; /** A person, not an appointment. */ person?: true; names: string[]; people: { name: string | null; address: string; /** The names of the contacts with this address. */ known_as?: string[] }[]
  since: string; after: 'last' | 'invitation' }
/** Why no search starts for an event: a rule that holds for it, or nothing to search with. */
export type ClosedEvent = { closed: 'private' | 'no_ai' | 'cancelled' | 'all_day' | 'untitled' | 'missing' }
type StoredEvent = Omit<PreparationEvent, 'since' | 'after'> & { closed: ClosedEvent['closed'] | null; last: Date | null; invited: Date }
export type PreparationMail = { id: string; subject: string | null; from_name: string | null; from_email_norm: string | null
  at: string; preview: string | null; preview_cut: boolean }
/** Mails since then, newest first. Calendar mails ("Declined: <title>") about this event stand apart. The rest are counts. */
export type PreparationMailbox = { event_id: string; mails: PreparationMail[]; notice: PreparationMail | null
  /** The last ones before that time, newest first, without newsletters and automatic mail, which only count.
   * Of a person only the last one they wrote themselves. */
  before: PreparationMail[]
  total: number; notices: number; other_notices: number; older: number; older_notices: number }

/** The groups that are open for a search: not private, not closed to AI, not cancelled, no all-day marker without people.
 * One without another person is searched by its title. The user's own other accounts and addresses (`own`) are not other people.
 * A group is one event with its copies in other calendars. One private copy closes the whole group. */
export async function readPreparationEvents(db: Kysely<Database>, scope: Scope, groups: readonly (readonly string[])[], own: ReadonlySet<string> = new Set()): Promise<(PreparationEvent | ClosedEvent)[]> {
  const ids = groups.flat()
  if (!ids.length) return []
  // The preceding meeting can itself be implicit. Work out its exact end
  // from the last qualifying index per admitted run, without expanding it.
  const runs = (await readCompactCalendarInventory(db, scope, []))
    .filter(row => row.item_visible && !isPrivateCalendarEvent(row))
    .map(row => ({ title: row.title, master: row.series_master_source_object_id,
      first_ms: row.start_time.getTime(), duration_ms: row.occurrences.duration_ms,
      step_ms: row.occurrences.step_ms, slots: row.occurrences.count }))
  const { rows } = await sql<StoredEvent>`
    SELECT ce.id, btrim(coalesce(ce.title, '')) AS title,
      CASE WHEN ${privateCalendarEvent('ce')} THEN 'private'
        WHEN EXISTS (SELECT 1 FROM public.object_ref policy WHERE policy.tenant_id = ce.tenant_id
          AND policy.object_type = 'calendar_event' AND policy.object_id = ce.id
          AND (policy.no_ai_usage = TRUE OR policy.deleted_at IS NOT NULL)) THEN 'no_ai'
        WHEN ce.status = 'cancelled' THEN 'cancelled'
        WHEN ce.is_all_day AND NOT EXISTS (SELECT 1 FROM public.calendar_attendee a WHERE a.calendar_event_id = ce.id) THEN 'all_day'
        WHEN btrim(coalesce(ce.title, '')) = '' THEN 'untitled' END AS closed,
      coalesce((SELECT jsonb_agg(DISTINCT jsonb_build_object('address', lower(a.email_norm), 'name', NULLIF(btrim(a.name), '')))
        FROM public.calendar_attendee a WHERE a.calendar_event_id = ce.id AND a.is_self IS NOT TRUE
          AND a.email_norm LIKE '%@%' AND a.email_norm NOT LIKE '%.calendar.google.com'
          AND NOT EXISTS (SELECT 1 FROM public.integration_account own WHERE own.tenant_id = ce.tenant_id
            AND own.user_id = ce.user_id AND lower(own.account_email) = lower(a.email_norm))), '[]'::jsonb) AS people,
      ARRAY(SELECT c.name FROM public.company c WHERE c.tenant_id = ce.tenant_id AND c.deleted_at IS NULL
        AND numnode(phraseto_tsquery('simple', public.unaccent(c.name))) > 0
        AND to_tsvector('simple', public.unaccent(coalesce(ce.title, ''))) @@ phraseto_tsquery('simple', public.unaccent(c.name))
        AND NOT EXISTS (SELECT 1 FROM public.object_ref policy WHERE policy.tenant_id = c.tenant_id
          AND policy.object_type = 'company' AND policy.object_id = c.id
          AND (policy.no_ai_usage = TRUE OR policy.deleted_at IS NOT NULL)) ORDER BY c.name) AS names,
      greatest((SELECT max(past.end_time) FROM public.calendar_event past WHERE past.tenant_id = ce.tenant_id AND past.user_id = ce.user_id
        AND ${calendarOccurrenceVisibleSql('past')} AND past.deleted_at IS NULL AND past.status <> 'cancelled' AND NOT ${privateCalendarEvent('past')} AND past.start_time < ce.start_time AND past.end_time <= now()
        AND (lower(btrim(past.title)) = lower(btrim(ce.title)) OR past.series_master_source_object_id = ce.series_master_source_object_id)),
        (SELECT max(to_timestamp((r.first_ms + idx.n*r.step_ms + r.duration_ms)/1000.0))
         FROM jsonb_to_recordset(${JSON.stringify(runs)}::jsonb) r(title text, master text,
           first_ms bigint, duration_ms bigint, step_ms bigint, slots bigint)
         CROSS JOIN LATERAL (SELECT least(r.slots-1,
           ceil((extract(epoch from ce.start_time)*1000-r.first_ms)/r.step_ms)-1,
           floor((extract(epoch from now())*1000-r.first_ms-r.duration_ms)/r.step_ms)) AS n) idx
         WHERE ce.start_time IS NOT NULL AND idx.n>=0
           AND (lower(btrim(r.title))=lower(btrim(ce.title)) OR r.master=ce.series_master_source_object_id))) AS last,
      least(ce.created_at, CASE WHEN coalesce(ce.raw->>'created', ce.raw->>'createdDateTime') ~ '^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d'
        THEN coalesce(ce.raw->>'created', ce.raw->>'createdDateTime')::timestamptz END) AS invited
    FROM ${calendarOccurrenceRows(scope, { ids })} ce
    WHERE ce.tenant_id = ${scope.tenantId}::uuid AND ce.user_id = ${scope.userId}::uuid
      AND ce.id = ANY(${ids}::uuid[]) AND ce.deleted_at IS NULL`.execute(db)
  const stored = new Map(rows.map(row => [row.id.toLowerCase(), row]))
  return groups.map(group => {
    const copies = group.map(id => stored.get(id.toLowerCase()))
    // One closed copy closes the group, and the strictest reason is the one that is told.
    const reasons = copies.map(copy => copy ? copy.closed : 'missing')
    const closed = (['private', 'no_ai', 'missing', 'cancelled', 'all_day', 'untitled'] as const).find(reason => reasons.includes(reason))
    if (closed || !copies.length) return { closed: closed ?? 'missing' }
    const people = new Map(copies.flatMap(copy => copy!.people).filter(person => !own.has(person.address)).map(person => [person.address, person]))
    const { id, title, names, last, invited } = copies[0]!
    return { id, title, names, people: [...people.values()], since: new Date(last ?? invited).toISOString(), after: last ? 'last' : 'invitation' }
  })
}

/** One statement for any number of events: mails from or to the people of an event, or with a subject that
 * fits its title. Which mail is a calendar notice shows in the user's own calendar: its subject is a stored
 * title behind a prefix. A reply or a forward is always a mail. */
export async function readPreparationMails(
  db: Kysely<Database>, scope: Scope, events: readonly Omit<PreparationEvent, 'after'>[], perEvent: number,
): Promise<Map<string, PreparationMailbox>> {
  if (!events.length) return new Map()
  const wanted = JSON.stringify(events.map(({ id, title, person, names, people, since }) => ({ id, title, person: person === true, names, since, addresses: people.map(person => person.address) })))
  const addresses = [...new Set(events.flatMap(event => event.people.map(person => person.address)))]
  // The index over the recipients is only searched with the finished list, never with an address from a join.
  const recipients = sql`ARRAY(SELECT jsonb_build_array(address) FROM unnest(${addresses}::text[]) AS given(address))`
  const { rows } = await sql<PreparationMailbox>`
    WITH event AS MATERIALIZED (
      SELECT item.*, phraseto_tsquery('simple', public.unaccent(item.title)) AS phrase,
        ARRAY(SELECT phraseto_tsquery('simple', public.unaccent(word)) FROM unnest(item.title || item.names) AS term(word)) AS phrases
      FROM jsonb_to_recordset(${wanted}::jsonb) AS item(id uuid, title text, person boolean, names text[], addresses text[], since timestamptz)
    ), known AS MATERIALIZED (
      SELECT DISTINCT lower(btrim(ce.title)) AS title FROM public.calendar_event ce
      WHERE ce.tenant_id = ${scope.tenantId}::uuid AND ce.user_id = ${scope.userId}::uuid AND btrim(coalesce(ce.title, '')) <> ''
    ), received AS MATERIALIZED (
      SELECT em.id, em.to_emails_norm, em.cc_emails_norm FROM public.email_message em
      WHERE em.tenant_id = ${scope.tenantId}::uuid AND em.deleted_at IS NULL
        AND (em.to_emails_norm @> ANY(${recipients}) OR em.cc_emails_norm @> ANY(${recipients}))
    ), candidate AS MATERIALIZED (
      SELECT event.id AS event_id, em.id FROM event CROSS JOIN LATERAL unnest(event.addresses) AS person(address)
      JOIN public.email_message em ON em.tenant_id = ${scope.tenantId}::uuid AND em.from_email_norm = person.address AND em.deleted_at IS NULL
      UNION
      SELECT event.id, received.id FROM event CROSS JOIN LATERAL unnest(event.addresses) AS person(address)
      JOIN received ON received.to_emails_norm ? person.address OR received.cc_emails_norm ? person.address
      UNION
      SELECT event.id, em.id FROM event CROSS JOIN LATERAL unnest(event.phrases) AS term(phrase)
      JOIN public.email_message em ON em.tenant_id = ${scope.tenantId}::uuid AND em.deleted_at IS NULL
        AND numnode(term.phrase) > 0 AND em.search_vector @@ term.phrase
        AND to_tsvector('simple', public.unaccent(coalesce(em.subject, ''))) @@ term.phrase
    ), account AS MATERIALIZED (
      SELECT ia.id, ia.tenant_id, ia.user_id, ia.status, ia.capabilities FROM public.integration_account ia
      WHERE ia.tenant_id = ${scope.tenantId}::uuid AND ${mailboxReadAccountPredicate('ia', scope.userId)}
    ), readable AS MATERIALIZED (
      SELECT em.id, em.subject, em.from_name, em.from_email_norm, em.to_emails_norm, em.cc_emails_norm,
        em.is_auto_generated OR em.list_mail IS TRUE AS sent_by_machine, coalesce(em.received_at, em.sent_at, em.ingested_at) AS at,
        coalesce(em.subject ~* '^\\s*(re|aw|antw|fwd?|wg)\\s*:', FALSE) AS answered,
        CASE WHEN em.subject LIKE '%:%' AND em.subject !~* '^\\s*(re|aw|antw|fwd?|wg)\\s*:'
          THEN lower(btrim(regexp_replace(em.subject, '^[^:]{1,40}:', ''))) END AS announced
      FROM public.email_message em JOIN account ON account.id = em.source_account_id AND account.user_id = em.user_id
      WHERE em.id = ANY(ARRAY(SELECT candidate.id FROM candidate)) AND em.tenant_id = ${scope.tenantId}::uuid
        AND ${emailMessageCorrespondencePredicate('em', { boundActiveAccountAlias: 'account' })}
        AND NOT EXISTS (SELECT 1 FROM public.object_ref policy WHERE policy.tenant_id = em.tenant_id
          AND policy.object_type = 'email_message' AND policy.object_id = em.id
          AND (policy.no_ai_usage = TRUE OR policy.deleted_at IS NOT NULL))
    ), sorted AS (
      SELECT event.id AS event_id, readable.*, readable.at > event.since AS fresh, event.person,
        CASE WHEN event.person THEN coalesce(readable.from_email_norm = ANY(event.addresses), FALSE) ELSE NOT readable.sent_by_machine END AS eligible,
        CASE WHEN readable.answered THEN 'mail' WHEN readable.announced = lower(event.title) OR
            cardinality(event.addresses) > 0 AND NOT event.person AND to_tsvector('simple', public.unaccent(coalesce(readable.subject, ''))) @@ event.phrase AND NOT event.addresses && (ARRAY[readable.from_email_norm]
              || ARRAY(SELECT jsonb_array_elements_text(readable.to_emails_norm)) || ARRAY(SELECT jsonb_array_elements_text(readable.cc_emails_norm))) THEN 'notice'
          WHEN readable.announced IN (SELECT known.title FROM known) THEN 'other_notice' ELSE 'mail' END AS kind
      FROM candidate JOIN event ON event.id = candidate.event_id JOIN readable ON readable.id = candidate.id
    ), ranked AS (
      SELECT *, row_number() OVER (PARTITION BY event_id, kind, fresh ORDER BY at DESC, id DESC) AS position,
        eligible AND NOT fresh AND kind = 'mail' AND row_number() OVER (PARTITION BY event_id, kind, fresh, eligible ORDER BY at DESC, id DESC) <= CASE WHEN person THEN 1 ELSE ${perEvent}::int END AS before FROM sorted
    ), picked AS (
      SELECT ranked.event_id, ranked.kind, ranked.position, ranked.fresh, jsonb_build_object('id', ranked.id, 'subject', ranked.subject, 'from_name', ranked.from_name,
        'from_email_norm', ranked.from_email_norm, 'at', ranked.at, 'preview', left(body.words, 400), 'preview_cut', char_length(body.words) > 400) AS mail
      FROM ranked JOIN public.email_message em ON em.id = ranked.id AND em.tenant_id = ${scope.tenantId}::uuid
      CROSS JOIN LATERAL (SELECT btrim(regexp_replace(regexp_replace(coalesce(em.body_clean_text, em.snippet, ''),
        '[\u00AD\u034F\u200B-\u200F\u2060\uFEFF]', '', 'g'), '\\s+', ' ', 'g')) AS words) body
      WHERE ranked.before OR ranked.fresh AND ranked.position <= CASE ranked.kind WHEN 'mail' THEN ${perEvent}::int WHEN 'notice' THEN 1 ELSE 0 END
    )
    SELECT sorted.event_id,
      coalesce((SELECT jsonb_agg(mail ORDER BY position) FROM picked WHERE picked.event_id = sorted.event_id AND picked.kind = 'mail' AND picked.fresh), '[]'::jsonb) AS mails,
      (SELECT mail FROM picked WHERE picked.event_id = sorted.event_id AND picked.kind = 'notice') AS notice,
      coalesce((SELECT jsonb_agg(mail ORDER BY position) FROM picked WHERE picked.event_id = sorted.event_id AND NOT picked.fresh), '[]'::jsonb) AS before,
      (count(*) FILTER (WHERE fresh AND kind = 'mail'))::int AS total, (count(*) FILTER (WHERE fresh AND kind = 'notice'))::int AS notices,
      (count(*) FILTER (WHERE fresh AND kind = 'other_notice'))::int AS other_notices,
      (count(*) FILTER (WHERE NOT fresh AND kind = 'mail'))::int AS older, (count(*) FILTER (WHERE NOT fresh AND kind <> 'mail'))::int AS older_notices
    FROM sorted GROUP BY sorted.event_id`.execute(db)
  return new Map(rows.map(row => [row.event_id, row]))
}
