import { randomUUID } from 'node:crypto'
import { sql } from 'kysely'

import { getDatabase } from '../../config/database'
import {
  coreAuditEventValues,
  writeCoreAuditEvent,
  type WriteCoreAuditInput,
} from './writeAudit'
import {
  coreTimelineEventValues,
  writeCoreTimelineEvent,
  type WriteCoreTimelineInput,
} from './writeTimeline'

/** The existing command tail, awaited as before, with one checkout for both event rows. */
export async function writeCoreCommandEvents(input: {
  timeline: WriteCoreTimelineInput
  audit: WriteCoreAuditInput
}): Promise<void> {
  // Keep both UUID and partition key stable across an uncertain commit response.
  // audit_activity's primary key is (created_at, id), not id alone.
  const createdAt = new Date()
  const timelineIdentity = { id: randomUUID(), createdAt }
  const auditIdentity = { id: randomUUID(), createdAt }
  try {
    await getDatabase()
      .with('command_timeline', (db) =>
        db.insertInto('timeline_event')
          .values(coreTimelineEventValues(input.timeline, timelineIdentity))
          .returning('id')
      )
      .with('command_audit', (db) =>
        db.insertInto('audit_activity')
          .values(coreAuditEventValues(input.audit, auditIdentity))
          .returning('id')
      )
      .selectNoFrom(sql<number>`1`.as('written'))
      .execute()
  } catch (error) {
    console.warn('[CoreEngine] Combined command events failed; retrying independent writers', {
      traceId: input.timeline.trace_id,
      error,
    })
    // A constraint failure rolls both CTE writes back. Recover the previous
    // independent best-effort behavior, so a bad audit row cannot lose a valid
    // timeline row (or vice versa). Stable keys also cover a committed CTE whose
    // acknowledgement was lost; the fallback cannot append duplicate events.
    await Promise.all([
      writeCoreTimelineEvent(input.timeline, timelineIdentity),
      writeCoreAuditEvent(input.audit, auditIdentity),
    ])
  }
}
