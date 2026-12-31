import { sql, type Kysely } from 'kysely'
import type { Database } from '../config/database'
import { OperationError } from '../utils/errors'
import { readChatTurnStableSnapshot } from './chat/ChatTurnSnapshot'

const hatsHasIsSystemColumnByDatabase = new WeakMap<object, Promise<boolean>>()

async function hatsHasIsSystemColumn(db: Kysely<Database>): Promise<boolean> {
  // Root and transaction executors share the same dialect adapter, while
  // separately configured database clients do not. The probe is therefore
  // process-local to this client's canonical public schema without retaining
  // transaction objects or allowing one database identity to seed another.
  const databaseIdentity = db.getExecutor().adapter
  const cached = hatsHasIsSystemColumnByDatabase.get(databaseIdentity)
  if (cached) {
    return cached
  }

  const probe = sql<{ exists: boolean }>`
    SELECT EXISTS (
      SELECT 1
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'hats'
        AND column_name = 'is_system'
    ) AS exists
  `
    .execute(db)
    .then((result) => Boolean(result.rows[0]?.exists))

  hatsHasIsSystemColumnByDatabase.set(databaseIdentity, probe)
  void probe.catch(() => {
    if (hatsHasIsSystemColumnByDatabase.get(databaseIdentity) === probe) {
      hatsHasIsSystemColumnByDatabase.delete(databaseIdentity)
    }
  })

  return probe
}

async function findUnassignedHatId(
  db: Kysely<Database>,
  tenantId: string,
  hasIsSystemColumn: boolean
): Promise<string | null> {
  let existingQuery = db
    .selectFrom('hats')
    .select(['id'])
    .where('tenant_id', '=', tenantId)
    .where('name', '=', 'Unassigned')

  if (hasIsSystemColumn) {
    existingQuery = (existingQuery as any).orderBy('is_system', 'desc')
  }

  const existing = await existingQuery
    .orderBy('is_default', 'desc')
    .orderBy('created_at', 'asc')
    .executeTakeFirst()

  return existing?.id ?? null
}

/** Pure lookup for speculative audit work; a missing Hat is created only by the normal Core path. */
export async function readUnassignedHatId(db: Kysely<Database>, tenantId: string): Promise<string | null> {
  return findUnassignedHatId(db, tenantId, await hatsHasIsSystemColumn(db))
}

async function getOrCreateUnassignedHatIdInTransaction(
  db: Kysely<Database>,
  tenantId: string
): Promise<string> {
  await sql`SELECT pg_advisory_xact_lock(
    hashtextextended(${`hat-context-unassigned:${tenantId.toLowerCase()}`}, 0)
  )`.execute(db)

  const tenant = await db
    .selectFrom('tenant')
    .select('id')
    .where('id', '=', tenantId)
    .executeTakeFirst()

  if (!tenant) {
    throw new OperationError(
      'The workspace Hat context is temporarily unavailable.',
      'HAT_CONTEXT_UNAVAILABLE',
      503
    )
  }

  const hasIsSystemColumn = await hatsHasIsSystemColumn(db)
  const existingId = await findUnassignedHatId(db, tenantId, hasIsSystemColumn)
  if (existingId) {
    return existingId
  }

  const existingDefault = await db
    .selectFrom('hats')
    .select('id')
    .where('tenant_id', '=', tenantId)
    .where('is_default', '=', true)
    .executeTakeFirst()

  const values: Record<string, unknown> = {
    id: crypto.randomUUID(),
    tenant_id: tenantId,
    name: 'Unassigned',
    description: 'System default hat for unassigned context',
    icon: 'Briefcase',
    color: 'slate',
    sort_order: 0,
    prompt_fragment: null,
    is_default: !existingDefault,
    created_at: new Date(),
    updated_at: new Date(),
  }

  if (hasIsSystemColumn) {
    values.is_system = true
  }

  await db
    .insertInto('hats')
    .values(values as any)
    .onConflict((conflict) => conflict.doNothing())
    .execute()

  const resolvedId = await findUnassignedHatId(db, tenantId, hasIsSystemColumn)
  if (resolvedId) {
    return resolvedId
  }

  throw new OperationError(
    'The workspace Hat context is temporarily unavailable.',
    'HAT_CONTEXT_UNAVAILABLE',
    503
  )
}

export async function getOrCreateUnassignedHatId(
  db: Kysely<Database>,
  tenantId: string
): Promise<string> {
  if (db.isTransaction) {
    return getOrCreateUnassignedHatIdInTransaction(db, tenantId)
  }

  // Every message asks, and the Hat exists from the first one on: only its creation needs the lock.
  const existing = await readUnassignedHatId(db, tenantId)
  if (existing) return existing

  return db
    .transaction()
    .execute((transaction) => getOrCreateUnassignedHatIdInTransaction(transaction, tenantId))
}

export async function getProjectHatId(
  db: Kysely<Database>,
  projectId: string,
  tenantId: string
): Promise<string | null> {
  const project = await db
    .selectFrom('project')
    .select(['hat_id'])
    .where('id', '=', projectId)
    .where('tenant_id', '=', tenantId)
    .executeTakeFirst()

  if (project?.hat_id) {
    return project.hat_id
  }

  // Compatibility path:
  // The current UI "Projects" picker is backed by the initiative alias route,
  // so task mutations may receive an initiative id here. Treat that as a valid
  // project selection and resolve the hat from the initiative record.
  const initiative = await db
    .selectFrom('initiative')
    .select(['hat_id'])
    .where('id', '=', projectId)
    .where('tenant_id', '=', tenantId)
    .executeTakeFirst()

  return initiative?.hat_id || null
}

export async function getInitiativeHatId(
  db: Kysely<Database>,
  initiativeId: string,
  tenantId: string
): Promise<string | null> {
  const initiative = await db
    .selectFrom('initiative')
    .select(['hat_id'])
    .where('id', '=', initiativeId)
    .where('tenant_id', '=', tenantId)
    .executeTakeFirst()

  return initiative?.hat_id || null
}

export async function assertHatBelongsToTenant(
  db: Kysely<Database>,
  hatId: string,
  tenantId: string
): Promise<void> {
  const hat = await readChatTurnStableSnapshot(
    `chat:hat_exists:${tenantId}:${hatId}`,
    () => db
      .selectFrom('hats')
      .select(['id'])
      .where('id', '=', hatId)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst())

  if (!hat) {
    throw new OperationError('Invalid hat_id for tenant', 'VALIDATION_ERROR', 400)
  }
}

/** Resolve Chat authority from persisted workspace state, never a caller's Hat hint. */
export async function resolveChatRunHat(
  db: Kysely<Database>,
  tenantId: string,
  threadId: string
): Promise<{ hatId: string; source: 'thread' | 'workspace_default' | 'unassigned' }> {
  const thread = await readChatTurnStableSnapshot(
    `chat:thread_hat:${tenantId}:${threadId}`,
    () => db
      .selectFrom('chat_threads')
      .select('hat_id')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', threadId)
      .executeTakeFirst())

  if (!thread) {
    throw new OperationError('Thread not found for tenant', 'NOT_FOUND', 404)
  }
  if (thread.hat_id) {
    await assertHatBelongsToTenant(db, thread.hat_id, tenantId)
    return { hatId: thread.hat_id, source: 'thread' }
  }

  const defaultHat = await readChatTurnStableSnapshot(
    `chat:default_hat:${tenantId}`,
    () => db
      .selectFrom('hats')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('is_default', '=', true)
      .executeTakeFirst())

  if (defaultHat) {
    return { hatId: defaultHat.id, source: 'workspace_default' }
  }
  return { hatId: await getOrCreateUnassignedHatId(db, tenantId), source: 'unassigned' }
}
