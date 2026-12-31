import { sql, type RawBuilder } from 'kysely'
import { TASK_OPEN_STATUSES } from '../../../../config/workspaceTaskReadLimits'

/**
 * List-row projection for Contacts v2: the parts of a row that are Core's judgement rather than
 * stored fields — the relationship sentence, the structure a row is filed under, and the sort key
 * that keeps pagination stable for every order the list offers.
 */

export type ContactListSortKey =
  | 'name'
  | 'last_name'
  | 'updated'
  | 'last_contact'
  | 'company'
  | 'volume'
export type ContactListStructure = 'favourites' | 'activity_age' | 'none' | 'letters'
export type RelationshipPhrase =
  | 'no_exchange'
  | 'never_answered'
  | 'no_reply'
  | 'writes_far_more'
  | 'writes_more'
  | 'even'
  | 'you_write_more'
  | 'you_write_far_more'

/** At most this many open-work contexts travel with a row; the count says how many contexts exist. */
export const OPEN_WORK_PREVIEW = 2

/**
 * The relationship sentence, decided once in Core so every surface says the same thing.
 * Thresholds follow the reviewed Contacts v4 design: more than three times as many messages one
 * way is "far more", more than one and a half is "more", anything closer is even.
 */
export function relationshipPhrase(
  inbound: number,
  outbound: number
): {
  phrase: RelationshipPhrase
  tone: 'plain' | 'warn' | 'quiet'
} {
  if (!inbound && !outbound) return { phrase: 'no_exchange', tone: 'quiet' }
  if (!outbound) return { phrase: 'never_answered', tone: 'warn' }
  if (!inbound) return { phrase: 'no_reply', tone: 'warn' }
  const ratio = inbound / outbound
  if (ratio > 3) return { phrase: 'writes_far_more', tone: 'plain' }
  if (ratio > 1.5) return { phrase: 'writes_more', tone: 'plain' }
  if (ratio < 0.34) return { phrase: 'you_write_far_more', tone: 'plain' }
  if (ratio < 0.67) return { phrase: 'you_write_more', tone: 'plain' }
  return { phrase: 'even', tone: 'plain' }
}

export function listStructure(
  group: string | undefined,
  sort: ContactListSortKey
): ContactListStructure {
  if (group === 'none') return 'none'
  if (group === 'activity_age') return 'activity_age'
  if (group === 'favourites') return sort === 'name' || sort === 'last_name' ? 'favourites' : 'none'
  // `alphabetical`, `company` and the legacy default keep letter sections for name sorts.
  return sort === 'name' || sort === 'last_name' ? 'letters' : 'none'
}

/**
 * The base sort key, always text so the signed cursor can carry it. Missing last-contact dates
 * sort last in ascending order and first in descending order, as before; missing companies
 * always sort last.
 */
export function baseSortKey(sort: ContactListSortKey, order: 'asc' | 'desc'): RawBuilder<unknown> {
  switch (sort) {
    case 'updated':
      return sql`updated_at::text`
    case 'last_contact': {
      const empty = order === 'asc' ? '9999-12-31T23:59:59.999Z' : '0001-01-01T00:00:00.000Z'
      return sql`coalesce(last_contact_at::text, ${empty})`
    }
    case 'last_name':
      return sql`lower(coalesce(nullif(last_name_raw, ''), display_name)) || ' ' || lower(display_name)`
    case 'company': {
      // Contacts without a company come last in both directions.
      const present = order === 'asc' ? '0' : '1'
      const missing = order === 'asc' ? '1' : '0'
      return sql`case when nullif(btrim(company_name), '') is null then ${missing} || lower(display_name)
        else ${present} || lower(company_name) || ' ' || lower(display_name) end`
    }
    case 'volume': {
      // Unknown volume is not zero: it comes last in both directions.
      const known = order === 'asc' ? '0' : '1'
      const unknown = order === 'asc' ? '1' : '0'
      return sql`case when total_count is null then ${unknown}
        else ${known} || lpad(total_count::text, 10, '0') end`
    }
    case 'name':
    default:
      return sql`lower(display_name)`
  }
}

/** The letter a row is filed under: the first letter of the name the list is sorted by. */
function letterOf(sort: ContactListSortKey): RawBuilder<unknown> {
  const source =
    sort === 'last_name'
      ? sql`coalesce(nullif(last_name_raw, ''), display_name)`
      : sql`display_name`
  return sql`case when substring(upper(${source}), 1, 1) ~ '[A-ZÄÖÜ]'
    then substring(upper(${source}), 1, 1) else '#' end`
}

/**
 * Activity buckets follow the principal's own quiet threshold: this week, the quiet window,
 * gone quiet, never exchanged — and unknown when no mail source can answer (or it is the
 * principal's own card). The rank is part of the sort key so pages never interleave them.
 */
function activityBucket(weekCutoff: string, quietCutoff: string): RawBuilder<unknown> {
  return sql`case
    when is_self or mail_quality = 'unknown' then 'unknown'
    when last_contact_at is null then 'never'
    when last_contact_at >= ${weekCutoff}::timestamptz then 'this_week'
    when last_contact_at >= ${quietCutoff}::timestamptz then 'last_three_months'
    else 'gone_quiet' end`
}

/**
 * Group key, group label and full sort key for one structure. Favourites and activity buckets
 * lead the sort key with a rank digit, flipped for descending order so the leading group stays
 * first either way; the row order and the cursor therefore agree on every page.
 */
export function structureColumns(
  structure: ContactListStructure,
  sort: ContactListSortKey,
  order: 'asc' | 'desc',
  cutoffs: { week: string; quiet: string }
): {
  groupKey: RawBuilder<unknown>
  groupLabel: RawBuilder<unknown>
  sortKey: RawBuilder<unknown>
} {
  const base = baseSortKey(sort, order)
  const rank = (first: boolean) => (order === 'asc' ? (first ? '0' : '1') : first ? '1' : '0')
  if (structure === 'favourites') {
    const letter = letterOf(sort)
    return {
      groupKey: sql`case when is_favourite then 'favourites' else ${letter} end`,
      groupLabel: sql`case when is_favourite then 'Favourites' else ${letter} end`,
      sortKey: sql`(case when is_favourite then ${rank(true)} else ${rank(false)} end) || ${base}`,
    }
  }
  if (structure === 'activity_age') {
    const bucket = activityBucket(cutoffs.week, cutoffs.quiet)
    const ranked = (position: number) => String(order === 'asc' ? position : 9 - position)
    return {
      groupKey: bucket,
      groupLabel: bucket,
      sortKey: sql`(case ${bucket}
        when 'this_week' then ${ranked(0)} when 'last_three_months' then ${ranked(1)}
        when 'gone_quiet' then ${ranked(2)} when 'never' then ${ranked(3)}
        else ${ranked(4)} end) || ${base}`,
    }
  }
  if (structure === 'letters') {
    const letter = letterOf(sort)
    return { groupKey: letter, groupLabel: letter, sortKey: base }
  }
  return { groupKey: sql`'all'`, groupLabel: sql`'All'`, sortKey: base }
}

/**
 * Open work that names a contact: open tasks linked through `task.person_id`, the same predicate
 * the per-contact work read uses. One grouped pass per request, never one query per row. Tasks
 * are shown by the context they belong to (initiative, project, else the task itself), each
 * context once, and every chip opens the earliest-due open task in it.
 */
export function openWorkJoin(tenantId: string): RawBuilder<unknown> {
  const statuses = sql.join(
    TASK_OPEN_STATUSES.map((status) => sql`${status}`),
    sql`, `
  )
  return sql`left join (
    select ranked.person_id,
      count(*)::int as open_work_count,
      jsonb_agg(jsonb_build_object('id', ranked.id, 'kind', ranked.kind, 'label', ranked.label,
        'href', '/tasks/' || ranked.id) order by ranked.position)
        filter (where ranked.position <= ${OPEN_WORK_PREVIEW}) as open_work_items
    from (
      select contexts.*,
        row_number() over (partition by contexts.person_id
          order by contexts.first_due asc nulls last, contexts.last_update desc, contexts.label asc)
          as position
      from (
        select t.person_id,
          case when i.id is not null then 'initiative' when pr.id is not null then 'project'
            else 'task' end as kind,
          coalesce(nullif(btrim(i.name), ''), nullif(btrim(pr.name), ''), t.title) as label,
          (array_agg(t.id::text order by t.due_date asc nulls last, t.updated_at desc, t.id asc))[1]
            as id,
          min(t.due_date) as first_due,
          max(t.updated_at) as last_update,
          count(*) as tasks
        from task t
        left join initiative i on i.id = t.initiative_id and i.tenant_id = t.tenant_id
          and i.archived_at is null
        left join project pr on pr.id = t.project_id and pr.tenant_id = t.tenant_id
        where t.tenant_id = ${tenantId}::uuid
          and t.deleted_at is null
          and t.person_id is not null
          and t.status in (${statuses})
        group by t.person_id, 2, 3
      ) contexts
    ) ranked
    group by ranked.person_id
  ) open_work on open_work.person_id = p.id`
}
