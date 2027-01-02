// The one line of the server that says a turn ended without being finished. Failures were stored under the role of the
// assistant until 2027-01-01. Those rows stay as they are and are read as before.
import { sql } from 'kysely'

/** A failure told by the system. A limitation that is told while a run goes on says nothing about its end. */
export const runEndNotice = (row: string) => sql<boolean>`(${sql.raw(row)}.role = 'system' AND ${sql.raw(row)}.semantic_type = 'error_notice'
  AND ${sql.raw(row)}.message_key IS DISTINCT FROM 'chat.notice.webSearchFailed' AND ${sql.raw(row)}.superseded_by_message_id IS NULL)`
