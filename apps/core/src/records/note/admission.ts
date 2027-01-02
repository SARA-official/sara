// What is asked before the core engine writes a note for somebody: their role, as on the page.
import type { Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { OperationError } from '../../utils/errors'
import { NOTE_WRITE_FORBIDDEN, writesNotes } from './access'

/** The person a note is written for is a member of the workspace whose role writes. */
export async function assertNoteWriter(db: Kysely<Database>, tenantId: string, userId: string): Promise<void> {
  const member = await db.selectFrom('user_roles').select(['role'])
    .where('tenant_id', '=', tenantId).where('user_id', '=', userId).executeTakeFirst()
  if (!member) throw new OperationError('The person this note is written for is not a user in the active tenant.', 'VALIDATION_ERROR', 400)
  if (!writesNotes(member.role)) throw new OperationError(NOTE_WRITE_FORBIDDEN, 'FORBIDDEN', 403)
}
