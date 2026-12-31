import { sql } from 'kysely'
import { releasedSignalMail } from '../email-index/EmailIndexReleasePredicate'

// Leaf module: the central email repository needs this predicate, and importing PreparedWorkAdmissionService from there
// closes an import cycle at Core boot (PreparedWorkLedgerService used before initialization).
/** Original arrival stays immutable. Only a current, explicitly released S-01 signal may cross the historical fence. */
export function originalMailArrivedAfter(cutoff: Date, messageAlias: string) {
  return sql<boolean>`(COALESCE(
    ${sql.ref(`${messageAlias}.received_at`)}, ${sql.ref(`${messageAlias}.sent_at`)}
  ) > ${cutoff} OR ${releasedSignalMail(cutoff,messageAlias)})`
}
