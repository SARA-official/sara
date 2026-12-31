// Who reads when earlier words and their sources are checked again: the person, with their own membership role.
import type { Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import { readOncePerSnapshot, snapshotReadKey } from '../../../services/atomic-units/snapshotReadOnce'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from '../../../services/DatabaseTenantContext'

/**
 * Knowledge opens only when the database context names the membership role the person really has. A chat turn and a
 * background job carry `worker`, so an answer that cited the person's own knowledge read as closed to them. The role is
 * read here, never taken from the caller. Only the person the context already acts for is read as themselves. The
 * connection applies the context before each statement, so an open transaction keeps its snapshot.
 */
export async function asTheReader<T>(db: Kysely<Database>, reader: { tenantId: string; actorId: string }, read: () => Promise<T>): Promise<T> {
  const context = getDatabaseTenantContext()
  if (!context || context.tenantId !== reader.tenantId || context.userId !== reader.actorId) return read()
  const role = await membershipRole(db, reader.tenantId, reader.actorId)
  return !role || role === context.tenantRole ? read() : runWithDatabaseTenantContext({ ...context, tenantRole: role }, read)
}

export async function membershipRole(db: Kysely<Database>, tenantId: string, userId: string): Promise<string | undefined> {
  return readOncePerSnapshot(db, snapshotReadKey('membershipRole', [tenantId, userId]), async () =>
    (await db.selectFrom('user_roles').select('role').where('tenant_id', '=', tenantId).where('user_id', '=', userId).executeTakeFirst())?.role)
}
