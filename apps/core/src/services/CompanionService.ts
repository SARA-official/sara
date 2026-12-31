import { randomUUID } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import { getDatabase, type Database } from '../config/database'
import { OperationError } from '../utils/errors'
import { ChatService } from './ChatService'

export const COMPANION_KEY = 'sara.companion'

interface CompanionBinding {
  schema: 'sara.companion.v1'
  thread_id: string
  created_at: string
}

export interface CompanionThread {
  id: string
  tenant_id: string
  owner_user_id: string
  visibility: 'private' | 'tenant'
  is_archived: boolean
  last_agent_session_id: string | null
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function bindingFrom(value: unknown): CompanionBinding | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const row = value as Record<string, unknown>
  if (row.schema !== 'sara.companion.v1' || typeof row.thread_id !== 'string' || !UUID.test(row.thread_id)) return null
  return { schema: 'sara.companion.v1', thread_id: row.thread_id, created_at:
    typeof row.created_at === 'string' ? row.created_at : '' }
}

export async function lockCompanion(db: Kysely<Database>, tenantId: string, userId: string) {
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${tenantId}:${userId}:${COMPANION_KEY}`}, 0))`.execute(db)
}

async function requireMembership(db: Kysely<Database>, tenantId: string, userId: string) {
  const membership = await db.selectFrom('user_roles').select('user_id')
    .where('tenant_id', '=', tenantId).where('user_id', '=', userId)
    .where('role', 'in', ['admin', 'user']).executeTakeFirst()
  if (!membership) throw new OperationError('Forbidden', 'FORBIDDEN', 403)
}

async function findBoundThread(db: Kysely<Database>, tenantId: string, userId: string) {
  const setting = await db.selectFrom('user_settings').select('value')
    .where('tenant_id', '=', tenantId).where('user_id', '=', userId).where('key', '=', COMPANION_KEY)
    .executeTakeFirst()
  const binding = bindingFrom(setting?.value)
  if (!binding) return null
  const thread = await db.selectFrom('chat_threads').select(['id', 'tenant_id', 'owner_user_id', 'visibility', 'is_archived', 'last_agent_session_id'])
    .where('tenant_id', '=', tenantId).where('id', '=', binding.thread_id)
    .where('owner_user_id', '=', userId).where('visibility', '=', 'private').where('is_archived', '=', false)
    .executeTakeFirst()
  return thread as CompanionThread | undefined
}

/** Resolve only the caller's active private companion thread; absent or invalid bindings are hidden. */
export async function readOwnCompanionThread(db: Kysely<Database>, tenantId: string, userId: string): Promise<CompanionThread> {
  await requireMembership(db, tenantId, userId)
  const thread = await findBoundThread(db, tenantId, userId)
  if (!thread) throw new OperationError('Thread not found', 'NOT_FOUND', 404)
  return thread
}

export class CompanionService {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  async getOrInitialize(tenantId: string, userId: string): Promise<{ thread_id: string }> {
    return this.db.transaction().execute(async (trx) => {
      await lockCompanion(trx, tenantId, userId)
      await requireMembership(trx, tenantId, userId)

      const existing = await findBoundThread(trx, tenantId, userId)
      if (existing) return { thread_id: existing.id }

      const thread = await new ChatService(trx).createThread({
        tenant_id: tenantId,
        owner_user_id: userId,
        visibility: 'private',
        title: 'SARA',
        context_type: 'none',
        context_id: null,
        detected_entities: [],
        hat_id: null,
        current_mode: 'standard',
        is_archived: false,
      })
      const binding: CompanionBinding = {
        schema: 'sara.companion.v1',
        thread_id: thread.id,
        created_at: new Date().toISOString(),
      }
      const setting = await trx.selectFrom('user_settings').select('id')
        .where('tenant_id', '=', tenantId).where('user_id', '=', userId).where('key', '=', COMPANION_KEY)
        .executeTakeFirst()
      if (setting) {
        await trx.updateTable('user_settings').set({ value: binding, updated_at: new Date() })
          .where('tenant_id', '=', tenantId).where('user_id', '=', userId).where('key', '=', COMPANION_KEY).execute()
      } else {
        await trx.insertInto('user_settings').values({ id: randomUUID(), tenant_id: tenantId, user_id: userId,
          key: COMPANION_KEY, value: binding, created_at: new Date(), updated_at: new Date() }).execute()
      }
      return { thread_id: thread.id }
    })
  }
}
