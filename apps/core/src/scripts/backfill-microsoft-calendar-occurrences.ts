import { sql } from 'kysely'
import { getDatabase } from '../config/database'
import { calendarPreparedSemanticsService } from '../services/CalendarPreparedSemanticsService'
import { preparedObjectRegistrationService } from '../services/prepared-metadata'

interface BackfillArgs {
  tenantId: string | null
  userId: string | null
  execute: boolean
}

interface UpdatedOccurrenceRow {
  id: string
  tenant_id: string
  user_id: string
  old_title: string | null
  new_title: string
  master_id: string
}

function parseArgs(argv: string[]): BackfillArgs {
  const args: BackfillArgs = {
    tenantId: null,
    userId: null,
    execute: false,
  }

  for (const arg of argv) {
    if (arg === '--execute') args.execute = true
    if (arg.startsWith('--tenant=')) args.tenantId = arg.slice('--tenant='.length)
    if (arg.startsWith('--user=')) args.userId = arg.slice('--user='.length)
  }

  return args
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const db = getDatabase()
  const tenantClause = args.tenantId ? sql`AND occ.tenant_id = ${args.tenantId}::uuid` : sql``
  const userClause = args.userId ? sql`AND occ.user_id = ${args.userId}::uuid` : sql``

  const candidateCount = await sql<{ count: number }>`
    SELECT count(*)::integer AS count
    FROM calendar_event occ
    JOIN calendar_event master
      ON master.tenant_id = occ.tenant_id
     AND master.user_id = occ.user_id
     AND master.source_provider = occ.source_provider
     AND master.source_account_id = occ.source_account_id
     AND master.source_object_id = occ.series_master_source_object_id
     AND master.deleted_at IS NULL
    WHERE occ.source_provider = 'microsoft'
      AND occ.deleted_at IS NULL
      AND (occ.raw->>'type' = 'occurrence' OR occ.series_master_source_object_id IS NOT NULL)
      AND nullif(btrim(master.title), '') IS NOT NULL
      AND lower(btrim(master.title)) NOT IN ('untitled', 'untitled event', 'ohne titel')
      ${tenantClause}
      ${userClause}
  `.execute(db)

  if (!args.execute) {
    console.log(
      JSON.stringify(
        {
          mode: 'dry_run',
          tenant_id: args.tenantId,
          user_id: args.userId,
          candidate_occurrences: Number(candidateCount.rows[0]?.count ?? 0),
        },
        null,
        2
      )
    )
    return
  }

  const updated = await sql<UpdatedOccurrenceRow>`
    WITH candidate AS (
      SELECT
        occ.id,
        occ.title AS old_title,
        master.id AS master_id,
        master.title AS master_title,
        master.description AS master_description,
        master.location AS master_location,
        master.conference AS master_conference,
        master.visibility AS master_visibility,
        master.status AS master_status,
        master.ical_uid AS master_ical_uid,
        master.recurrence_rule AS master_recurrence_rule,
        master.recurrence_raw AS master_recurrence_raw,
        master.source_etag AS master_source_etag,
        master.source_last_modified_at AS master_source_last_modified_at
      FROM calendar_event occ
      JOIN calendar_event master
        ON master.tenant_id = occ.tenant_id
       AND master.user_id = occ.user_id
       AND master.source_provider = occ.source_provider
       AND master.source_account_id = occ.source_account_id
       AND master.source_object_id = occ.series_master_source_object_id
       AND master.deleted_at IS NULL
      WHERE occ.source_provider = 'microsoft'
        AND occ.deleted_at IS NULL
        AND (occ.raw->>'type' = 'occurrence' OR occ.series_master_source_object_id IS NOT NULL)
        AND nullif(btrim(master.title), '') IS NOT NULL
        AND lower(btrim(master.title)) NOT IN ('untitled', 'untitled event', 'ohne titel')
        ${tenantClause}
        ${userClause}
    ),
    updated AS (
      UPDATE calendar_event occ
      SET
        title = candidate.master_title,
        description = COALESCE(occ.description, candidate.master_description),
        location = COALESCE(occ.location, candidate.master_location),
        conference = COALESCE(occ.conference, candidate.master_conference),
        visibility = CASE
          WHEN occ.visibility IS NULL OR occ.visibility = 'default' THEN COALESCE(candidate.master_visibility, occ.visibility, 'default')
          ELSE occ.visibility
        END,
        status = COALESCE(occ.status, candidate.master_status, 'confirmed'),
        ical_uid = COALESCE(occ.ical_uid, candidate.master_ical_uid),
        recurrence_rule = COALESCE(occ.recurrence_rule, candidate.master_recurrence_rule),
        recurrence_raw = COALESCE(occ.recurrence_raw, candidate.master_recurrence_raw),
        source_etag = COALESCE(occ.source_etag, occ.raw->>'@odata.etag', candidate.master_source_etag),
        source_last_modified_at = COALESCE(occ.source_last_modified_at, candidate.master_source_last_modified_at),
        raw = jsonb_set(
          COALESCE(occ.raw, '{}'::jsonb),
          '{series_master_snapshot}',
          jsonb_strip_nulls(jsonb_build_object(
            'calendar_event_id', candidate.master_id,
            'title', candidate.master_title,
            'description_present', candidate.master_description IS NOT NULL AND btrim(candidate.master_description) <> '',
            'location', candidate.master_location,
            'source', 'backfill_microsoft_calendar_occurrences'
          )),
          true
        ),
        updated_at = now()
      FROM candidate
      WHERE occ.id = candidate.id
        AND (
          lower(btrim(COALESCE(occ.title, ''))) IN ('', 'untitled', 'untitled event', 'ohne titel')
          OR occ.description IS NULL
          OR occ.location IS NULL
          OR occ.conference IS NULL
          OR occ.source_etag IS NULL
        )
      RETURNING
        occ.id,
        occ.tenant_id,
        occ.user_id,
        candidate.old_title,
        occ.title AS new_title,
        candidate.master_id
    )
    SELECT * FROM updated
  `.execute(db)

  const attendeeCopy = await sql<{ inserted: number }>`
    WITH candidate AS (
      SELECT occ.id AS occurrence_id, master.id AS master_id
      FROM calendar_event occ
      JOIN calendar_event master
        ON master.tenant_id = occ.tenant_id
       AND master.user_id = occ.user_id
       AND master.source_provider = occ.source_provider
       AND master.source_account_id = occ.source_account_id
       AND master.source_object_id = occ.series_master_source_object_id
       AND master.deleted_at IS NULL
      WHERE occ.source_provider = 'microsoft'
        AND occ.deleted_at IS NULL
        AND (occ.raw->>'type' = 'occurrence' OR occ.series_master_source_object_id IS NOT NULL)
        AND nullif(btrim(master.title), '') IS NOT NULL
        AND lower(btrim(master.title)) NOT IN ('untitled', 'untitled event', 'ohne titel')
        ${tenantClause}
        ${userClause}
    ),
    inserted AS (
      INSERT INTO calendar_attendee (
        id,
        calendar_event_id,
        name,
        email,
        role,
        response_status,
        is_organizer,
        is_self
      )
      SELECT
        gen_random_uuid(),
        candidate.occurrence_id,
        attendee.name,
        attendee.email,
        attendee.role,
        attendee.response_status,
        attendee.is_organizer,
        attendee.is_self
      FROM candidate
      JOIN calendar_attendee attendee ON attendee.calendar_event_id = candidate.master_id
      WHERE attendee.email IS NOT NULL
        AND NOT EXISTS (
          SELECT 1
          FROM calendar_attendee existing
          WHERE existing.calendar_event_id = candidate.occurrence_id
            AND lower(COALESCE(existing.email, '')) = lower(COALESCE(attendee.email, ''))
        )
      RETURNING 1
    )
    SELECT count(*)::integer AS inserted FROM inserted
  `.execute(db)

  const preparedTitleRepair = await sql<{ repaired: number }>`
    WITH repaired AS (
      UPDATE prepared_schedule_brief psb
      SET
        title_display = CASE WHEN ce.visibility = 'private' THEN 'Private event' ELSE ce.title END,
        updated_at = now()
      FROM calendar_event ce
      WHERE psb.calendar_event_id = ce.id
        AND ce.source_provider = 'microsoft'
        AND ce.deleted_at IS NULL
        AND (ce.raw->>'type' = 'occurrence' OR ce.series_master_source_object_id IS NOT NULL)
        AND psb.title_display IN ('Untitled', 'Untitled event', '(Untitled event)')
        AND nullif(btrim(ce.title), '') IS NOT NULL
        AND lower(btrim(ce.title)) NOT IN ('untitled', 'untitled event', 'ohne titel')
        ${args.tenantId ? sql`AND ce.tenant_id = ${args.tenantId}::uuid` : sql``}
        ${args.userId ? sql`AND ce.user_id = ${args.userId}::uuid` : sql``}
      RETURNING 1
    )
    SELECT count(*)::integer AS repaired FROM repaired
  `.execute(db)

  const updatedRows = updated.rows
  const groups = new Map<string, { tenantId: string; userId: string }>()
  for (const row of updatedRows) {
    groups.set(`${row.tenant_id}:${row.user_id}`, { tenantId: row.tenant_id, userId: row.user_id })
    await preparedObjectRegistrationService.registerCalendarEventById(row.tenant_id, row.id)
  }

  for (const group of groups.values()) {
    await calendarPreparedSemanticsService.refreshPreparedSemantics({
      tenantId: group.tenantId,
      userId: group.userId,
      scope: 'all_future',
      requestedBy: 'microsoft_occurrence_backfill',
    })
  }

  console.log(
    JSON.stringify(
      {
        mode: 'execute',
        tenant_id: args.tenantId,
        user_id: args.userId,
        candidate_occurrences: Number(candidateCount.rows[0]?.count ?? 0),
        updated_occurrences: updatedRows.length,
        attendees_inserted: Number(attendeeCopy.rows[0]?.inserted ?? 0),
        prepared_titles_repaired: Number(preparedTitleRepair.rows[0]?.repaired ?? 0),
        refreshed_user_groups: groups.size,
      },
      null,
      2
    )
  )
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error)
    process.exit(1)
  })
