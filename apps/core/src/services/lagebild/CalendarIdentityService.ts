import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import type { HintJudgmentService } from './HintJudgmentService'
import { deduplicateCalendar } from './semantics'
import type { LagebildPayload, LagebildScope } from './types'

export interface StoredCalendarGroupWindow {
  fromDay: string
  throughDay: string
  timeZone: string
}

export async function readStoredSameEventGroups(
  db: Kysely<Database>,
  scope: LagebildScope,
  refs: readonly string[]
) {
  const saved = await db.selectFrom('lagebild_section')
    .select([
      sql<LagebildPayload['items'] | null>`payload->'items'`.as('items'),
      sql<string | null>`payload->>'from_day'`.as('from_day'),
      sql<string | null>`payload->>'through_day'`.as('through_day'),
      sql<string | null>`payload->>'time_zone'`.as('time_zone'),
    ])
    .where('tenant_id', '=', scope.tenantId)
    .where('user_id', '=', scope.userId)
    .where('section', '=', 'calendar')
    .executeTakeFirst()

  const requestedRefs = new Set(refs)
  const groups = new Map<string, string>()
  for (const item of saved?.items ?? []) {
    const sourceRefs = item.source_refs
    if (!Array.isArray(sourceRefs) || sourceRefs.length < 2) continue
    const group = item.same_event_group ?? sourceRefs[0]
    if (typeof group !== 'string') continue
    for (const ref of sourceRefs) {
      if (requestedRefs.has(ref)) groups.set(ref, group)
    }
  }

  const window: StoredCalendarGroupWindow | null = saved?.from_day && saved.through_day && saved.time_zone
    ? { fromDay: saved.from_day, throughDay: saved.through_day, timeZone: saved.time_zone }
    : null
  return { groups, window }
}

type Event = Record<string, any>
const title = (value: unknown) =>
  String(value ?? '')
    .normalize('NFC')
    .trim()
    .replace(/\s+/g, ' ')
    .toLocaleLowerCase()
const instant = (value: unknown) => (value ? new Date(value as string).toISOString() : null)
const interval = (event: Event) =>
  JSON.stringify([
    !!event.is_all_day,
    event.is_all_day ? event.start_date : instant(event.start_at),
    event.is_all_day ? event.end_date : instant(event.end_at),
  ])
export function identityCandidate(a: Event, b: Event) {
  return (
    a.hint_meaning === 'appointment' &&
    b.hint_meaning === 'appointment' &&
    a.ref !== b.ref &&
    !!a.title &&
    title(a.title) === title(b.title) &&
    interval(a) === interval(b)
  )
}
const context = (event: Event) => ({
  ref: event.ref,
  title: event.title,
  start: event.start_date ?? event.start_at,
  end: event.end_date ?? event.end_at,
  organizer: event.organizer ?? null,
  participants: (event.participants ?? [])
    .map((p: any) => String(p.emailAddress?.address ?? p.email ?? '').toLowerCase())
    .filter(Boolean)
    .sort(),
  provider: event.provider,
  calendar: event.calendar_name ?? null,
  account: event.source_account_id,
  uid: event.ical_uid,
})
/** UID is structural authority; differences in provider copies need a stored meaning judgment.
 * A cluster is merged only when every pair in it has a positive identity judgment. */
export class CalendarIdentityService {
  constructor(private readonly judgments: Pick<HintJudgmentService, 'judge'>) {}
  async confirm(scope: LagebildScope, items: Event[], until: number): Promise<Event[]> {
    const events = deduplicateCalendar(items),
      positive = new Set<string>(),
      uncertain = new Set<number>()
    const pair = (a: number, b: number) => [a, b].sort((x, y) => x - y).join(':')
    for (let i = 0; i < events.length; i++)
      for (let j = i + 1; j < events.length; j++) {
        if (!identityCandidate(events[i], events[j])) continue
        const a = context(events[i]),
          b = context(events[j]),
          left = new Set(a.participants),
          right = new Set(b.participants)
        const shared = [...left].filter((address) => right.has(address)).length
        const evidence = {
          same_normalized_title: true,
          same_interval: true,
          a_participants: left.size,
          b_participants: right.size,
          shared_participants: shared,
          participant_subset: shared === Math.min(left.size, right.size),
          same_organizer:
            !!a.organizer &&
            !!b.organizer &&
            String(a.organizer).toLowerCase() === String(b.organizer).toLowerCase(),
        }
        const result =
          Date.now() < until
            ? await this.judgments.judge(scope, {
                kind: 'same_event',
                a,
                b,
                evidence,
              })
            : null
        if (result?.kind === 'same_event' && result.same === true) positive.add(pair(i, j))
        else if (!result || result.kind !== 'same_event' || result.same === null) {
          uncertain.add(i)
          uncertain.add(j)
        }
      }
    const groups: number[][] = []
    for (let i = 0; i < events.length; i++) {
      const group = groups.find((members) => members.every((j) => positive.has(pair(i, j))))
      if (group) group.push(i)
      else groups.push([i])
    }
    // Conflicting model identities cannot justify a definite count or overlap.
    for (const edge of positive) {
      const [a, b] = edge.split(':').map(Number),
        left = groups.find((group) => group.includes(a))!,
        right = groups.find((group) => group.includes(b))!
      if (left !== right) for (const index of [...left, ...right]) uncertain.add(index)
    }
    return deduplicateCalendar(
      groups.flatMap((group) =>
        group.map((index) => ({
          ...events[index],
          ...(group.length > 1 ? { same_event_group: events[group[0]].ref } : {}),
          identity_uncertain: uncertain.has(index),
        }))
      )
    )
  }
}
