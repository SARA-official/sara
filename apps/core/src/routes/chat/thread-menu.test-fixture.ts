/**
 * The fake database behind the three chat menu route tests: the real routes and services compile
 * real SQL, this answers it from a few rows. Thread reads are answered only as far as the
 * statement's own tenant, owner and visibility parameters allow.
 */
import {
  Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler,
  type CompiledQuery, type Driver,
} from 'kysely'
import type { Database } from '../../config/database'

export const TENANT = '10000000-0000-4000-8000-000000000001'
export const OTHER_TENANT = '10000000-0000-4000-8000-000000000002'
export const OWNER = '20000000-0000-4000-8000-000000000001'
export const MEMBER = '20000000-0000-4000-8000-000000000002'
export const PRIVATE_THREAD = '40000000-0000-4000-8000-000000000001'
export const SHARED_THREAD = '40000000-0000-4000-8000-000000000002'
export const UNKNOWN_THREAD = '40000000-0000-4000-8000-000000000009'

/** Who is asking; the mocked auth middleware reads it from these headers. */
export const as = (userId: string, tenantId = TENANT) => ({ 'x-test-user': userId, 'x-test-tenant': tenantId })

/** The three ways a chat is not there for someone. */
export const DENIED = [
  ['another member asks for a private chat', PRIVATE_THREAD, as(MEMBER)],
  ['another tenant asks for a shared chat', SHARED_THREAD, as(MEMBER, OTHER_TENANT)],
  ['the chat does not exist', UNKNOWN_THREAD, as(OWNER)],
] as const

const threadRow = (id: string, visibility: 'private' | 'tenant', title: string) => ({
  id, tenant_id: TENANT, owner_user_id: OWNER, visibility, title, is_archived: false, detected_entities: [],
  context_type: 'none', context_id: null, hat_id: null, assigned_agent_id: null, current_mode: 'standard',
  ai_settings: null, answer_variant_root_message_id: null,
  created_at: new Date('2026-12-29T10:00:00Z'), updated_at: new Date('2026-12-29T10:00:00Z'),
})
export const THREADS = [
  threadRow(PRIVATE_THREAD, 'private', 'Angebot Müller'),
  threadRow(SHARED_THREAD, 'tenant', 'Team plan'),
]

export interface FakeDatabase {
  db: Kysely<Database>
  executed: CompiledQuery[]
  /** First matching responder answers; anything else is an empty result. */
  respond: (match: (sql: string) => boolean, rows: (query: CompiledQuery) => unknown[]) => void
  reset: () => void
}

export function fakeDatabase(): FakeDatabase {
  const executed: CompiledQuery[] = []
  const responders: Array<[(sql: string) => boolean, (query: CompiledQuery) => unknown[]]> = []
  const answer = (query: CompiledQuery): unknown[] => {
    const own = responders.find(([match]) => match(query.sql))
    if (own) return own[1](query)
    // ChatService.getThreadById: id, tenant, then the reader in the visibility predicate.
    if (query.sql.startsWith('select * from "chat_threads" where "id" = $1 and "tenant_id" = $2')) {
      if (!query.sql.includes(`"chat_threads"."visibility" = 'tenant'`)) throw new Error('read predicate missing')
      const [id, tenantId, userId] = query.parameters
      return THREADS.filter(thread => thread.id === id && thread.tenant_id === tenantId &&
        (thread.owner_user_id === userId || thread.visibility === 'tenant'))
    }
    return []
  }
  const driver: Driver = {
    init: async () => {}, destroy: async () => {}, beginTransaction: async () => {},
    commitTransaction: async () => {}, rollbackTransaction: async () => {}, releaseConnection: async () => {},
    acquireConnection: async () => ({
      executeQuery: async <R>(query: CompiledQuery) => {
        executed.push(query)
        return { rows: answer(query) as R[], numAffectedRows: 1n }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () { throw new Error('not used') },
    }),
  }
  const db = new Kysely<Database>({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: instance => new PostgresIntrospector(instance),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
  return { db, executed, respond: (match, rows) => { responders.push([match, rows]) },
    reset: () => { executed.length = 0; responders.length = 0 } }
}
