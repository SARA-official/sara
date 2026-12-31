/**
 * Route-level tests for the per-reader chat thread organization API (SPEC §2, lane U2).
 *
 * The db is an injected fake (RecordingDriver): every executed statement is captured so the
 * per-reader isolation claim is proved from the SQL itself — each statement must carry BOTH the
 * tenant id and the calling member's id — and the absent-tables probe is proved by making the
 * driver throw SQLSTATE 42P01 exactly as Postgres does before the migration train lands.
 */

import type { FastifyReply, FastifyRequest } from 'fastify'
import Fastify from 'fastify'
import { Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import type { CompiledQuery, DatabaseConnection, Driver, QueryResult } from 'kysely'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { Database } from '../../config/database'
import {
  CHAT_FOLDER_RESTORE_WINDOW_DAYS,
  ChatThreadNotVisibleError,
  ChatThreadOrganizationService,
} from '../../services/ChatThreadOrganizationService'
import { threadOrganizationRoutes } from './thread-organization'

const TENANT_ID = '10000000-0000-4000-8000-000000000001'
const USER_A = '20000000-0000-4000-8000-000000000002'
const USER_B = '30000000-0000-4000-8000-000000000003'
const THREAD_1 = '40000000-0000-4000-8000-000000000001'
const THREAD_2 = '40000000-0000-4000-8000-000000000002'
/** A conversation owned by USER_B and private: the canonical read check hides it from USER_A. */
const THREAD_PRIVATE_OF_B = '40000000-0000-4000-8000-000000000003'
const FOLDER_1 = '50000000-0000-4000-8000-000000000001'
/** A folder of USER_B: the composite foreign key refuses to let USER_A file into it. */
const FOLDER_OF_B = '50000000-0000-4000-8000-000000000002'

/** A chat_threads row shaped as ChatService.getThreadById reads it. */
function threadRow(id: string, ownerUserId: string, visibility: 'private' | 'tenant' = 'private') {
  return { id, tenant_id: TENANT_ID, owner_user_id: ownerUserId, visibility }
}

const runtime = vi.hoisted(() => ({
  db: null as unknown,
  // Literal on purpose: vi.hoisted runs before the module-level consts below exist.
  userId: '20000000-0000-4000-8000-000000000002',
}))

vi.mock('../../config/database', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getDatabase: () => runtime.db,
}))

vi.mock('../../middleware/auth', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  requireAuth: async (request: FastifyRequest, _reply: FastifyReply) => {
    request.tenantId = TENANT_ID
    request.user = { id: runtime.userId, email: 'reader@example.invalid', tenant_id: TENANT_ID }
  },
}))

class RecordingDriver implements Driver {
  readonly executed: CompiledQuery[] = []
  /** Canned rows per table keyword; the fake answers from the first matching entry. */
  responders: Array<{
    match: (sql: string) => boolean
    rows: (query: CompiledQuery) => unknown[]
  }> = []
  /**
   * Statements that must fail instead of answering, checked before the responders. This is how
   * the database-side refusals are simulated — the composite folder foreign key raising SQLSTATE
   * 23503 after the service's own ownership read already said "yes" (the delete/transfer race).
   */
  failures: Array<{ match: (sql: string) => boolean; error: () => unknown }> = []
  failWithUndefinedTable = false

  async init(): Promise<void> {}
  async destroy(): Promise<void> {}
  async beginTransaction(): Promise<void> {}
  async commitTransaction(): Promise<void> {}
  async rollbackTransaction(): Promise<void> {}
  async releaseConnection(): Promise<void> {}
  async acquireConnection(): Promise<DatabaseConnection> {
    return {
      executeQuery: async <R>(query: CompiledQuery): Promise<QueryResult<R>> => {
        this.executed.push(query)
        if (this.failWithUndefinedTable) {
          throw Object.assign(new Error('relation "chat_thread_folder" does not exist'), {
            code: '42P01',
          })
        }
        for (const failure of this.failures) {
          if (failure.match(query.sql)) throw failure.error()
        }
        for (const responder of this.responders) {
          if (responder.match(query.sql)) {
            return { rows: responder.rows(query) as R[], numAffectedRows: 1n }
          }
        }
        return { rows: [] as R[], numAffectedRows: 1n }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('not used')
      },
    }
  }

  sqlFor(index: number): string {
    return this.executed[index]?.sql ?? ''
  }

  allSql(): string {
    return this.executed.map((query) => query.sql).join('\n')
  }

  /** Every statement that writes. An access gate must refuse before any of these exists. */
  writes(): CompiledQuery[] {
    return this.executed.filter((query) => /^\s*(insert|update|delete)\b/i.test(query.sql))
  }
}

function fakeDb(): { db: Kysely<Database>; driver: RecordingDriver } {
  const driver = new RecordingDriver()
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, driver }
}

async function makeApp() {
  const app = Fastify()
  await app.register(threadOrganizationRoutes, { prefix: '/api/chat/threads' })
  return app
}

beforeEach(() => {
  vi.clearAllMocks()
  runtime.userId = USER_A
})

describe('GET /api/chat/threads/organization', () => {
  it("returns only the calling reader's pins, folders and placements", async () => {
    const { db, driver } = fakeDb()
    runtime.db = db
    driver.responders = [
      {
        match: (sql) => sql.includes('chat_thread_folder'),
        rows: () => [{ id: FOLDER_1, name: 'Leerstand-Projekt', position: 1, deleted_at: null }],
      },
      {
        match: (sql) => sql.includes('chat_thread_reader_state'),
        // The fake answers per member: the driver only sees the parameters the service sent.
        rows: (query) =>
          query.parameters.includes(USER_A)
            ? [
                {
                  thread_id: THREAD_1,
                  pinned_at: new Date('2026-10-10T08:00:00Z'),
                  folder_id: null,
                },
                { thread_id: THREAD_2, pinned_at: null, folder_id: FOLDER_1 },
              ]
            : [],
      },
      { match: (sql) => sql.includes('asset_folders'), rows: () => [] },
    ]
    const app = await makeApp()
    const response = await app.inject({ method: 'GET', url: '/api/chat/threads/organization' })
    await app.close()

    expect(response.statusCode).toBe(200)
    const body = response.json()
    expect(body.supported).toBe(true)
    expect(body.pins).toEqual([{ thread_id: THREAD_1, pinned_at: expect.any(String) }])
    expect(body.placements).toEqual([{ thread_id: THREAD_2, folder_id: FOLDER_1 }])
    expect(body.folders).toHaveLength(1)
    // Isolation proved from the SQL: every statement carries tenant AND reader.
    for (const query of driver.executed) {
      expect(query.parameters).toContain(TENANT_ID)
      const touchesReaderState = query.sql.includes('chat_thread_reader_state')
      const touchesFolder = query.sql.includes('chat_thread_folder')
      if (touchesReaderState || touchesFolder) {
        expect(query.parameters).toContain(USER_A)
      }
    }
  })

  it("never answers another reader's rows when the member changes", async () => {
    const { db, driver } = fakeDb()
    runtime.db = db
    driver.responders = [
      {
        match: (sql) => sql.includes('chat_thread_reader_state'),
        rows: (query) =>
          query.parameters.includes(USER_B)
            ? [
                {
                  thread_id: THREAD_2,
                  pinned_at: new Date('2026-10-10T09:00:00Z'),
                  folder_id: null,
                },
              ]
            : [],
      },
      { match: () => true, rows: () => [] },
    ]
    runtime.userId = USER_B
    const app = await makeApp()
    const response = await app.inject({ method: 'GET', url: '/api/chat/threads/organization' })
    await app.close()
    expect(response.json().pins).toEqual([{ thread_id: THREAD_2, pinned_at: expect.any(String) }])
    expect(driver.allSql()).not.toContain(USER_A)
  })

  it('tolerates the absent tables: 200 supported:false, no error surface', async () => {
    const { db, driver } = fakeDb()
    runtime.db = db
    driver.failWithUndefinedTable = true
    const app = await makeApp()
    const response = await app.inject({ method: 'GET', url: '/api/chat/threads/organization' })
    await app.close()
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({
      supported: false,
      pins: [],
      folders: [],
      placements: [],
      files_from_chats: null,
    })
  })

  it('answers 409 chat_organization_unavailable on writes while the tables are absent', async () => {
    const { db, driver } = fakeDb()
    runtime.db = db
    driver.failWithUndefinedTable = true
    const app = await makeApp()
    const response = await app.inject({
      method: 'PUT',
      url: `/api/chat/threads/${THREAD_1}/reader-state`,
      payload: { pinned: true },
    })
    await app.close()
    expect(response.statusCode).toBe(409)
    expect(response.json().error.code).toBe('chat_organization_unavailable')
  })
})

describe('folder lifecycle', () => {
  it('soft delete sets deleted_at and KEEPS the placements (deletion lifecycle rule 4)', async () => {
    const { db, driver } = fakeDb()
    runtime.db = db
    driver.responders = [
      {
        match: (sql) => sql.includes('returning'),
        rows: () => [{ id: FOLDER_1, deleted_at: new Date() }],
      },
    ]
    const app = await makeApp()
    const response = await app.inject({
      method: 'DELETE',
      url: `/api/chat/threads/folders/${FOLDER_1}`,
    })
    await app.close()
    expect(response.statusCode).toBe(200)
    const sql = driver.allSql()
    expect(sql).toContain('update "chat_thread_folder"')
    expect(sql).toContain('deleted_at')
    // Rule 4: the dependents stay. Clearing the placements here would make restore bring back an
    // empty folder — the conversations would be gone for good.
    expect(sql).not.toContain('chat_thread_reader_state')
    expect(driver.writes()).toHaveLength(1)
  })

  it('hides a trashed folder’s placements and revives them on restore (rule 3 + rule 4)', async () => {
    const { db, driver } = fakeDb()
    runtime.db = db
    const app = await makeApp()
    // ONE placement row, read before and after the restore: nothing may clear it in between.
    const placement = { thread_id: THREAD_2, pinned_at: null, folder_id: FOLDER_1 }
    const activeFolders = [{ id: FOLDER_1, name: 'Steuern', position: 1, deleted_at: null }]

    // In the trash: the active-folder read answers nothing for FOLDER_1, so its placement is
    // hidden and the conversation falls back to the date groups.
    driver.responders = [
      { match: (sql) => sql.includes('chat_thread_folder'), rows: () => [] },
      { match: (sql) => sql.includes('chat_thread_reader_state'), rows: () => [placement] },
      { match: (sql) => sql.includes('asset_folders'), rows: () => [] },
    ]
    const trashed = await app.inject({ method: 'GET', url: '/api/chat/threads/organization' })
    expect(trashed.statusCode).toBe(200)
    expect(trashed.json().placements).toEqual([])

    // Restore inside the window (deleted one day ago).
    driver.responders = [
      {
        match: (sql) => /^\s*select/i.test(sql) && sql.includes('chat_thread_folder'),
        rows: () => [{ id: FOLDER_1, deleted_at: new Date(Date.now() - 86_400_000) }],
      },
      {
        match: (sql) => sql.includes('update "chat_thread_folder"'),
        rows: () => activeFolders,
      },
    ]
    const restored = await app.inject({
      method: 'POST',
      url: `/api/chat/threads/folders/${FOLDER_1}/restore`,
    })
    expect(restored.statusCode).toBe(200)
    expect(restored.json().deleted_at).toBeNull()

    // The same placement row is visible again, because it was never cleared.
    driver.responders = [
      { match: (sql) => sql.includes('chat_thread_folder'), rows: () => activeFolders },
      { match: (sql) => sql.includes('chat_thread_reader_state'), rows: () => [placement] },
      { match: (sql) => sql.includes('asset_folders'), rows: () => [] },
    ]
    const revived = await app.inject({ method: 'GET', url: '/api/chat/threads/organization' })
    expect(revived.json().placements).toEqual([{ thread_id: THREAD_2, folder_id: FOLDER_1 }])
    expect(driver.allSql()).not.toContain('update "chat_thread_reader_state"')
    await app.close()
  })

  it('refuses a restore past the 30-day window with an honest sentence', async () => {
    const { db, driver } = fakeDb()
    runtime.db = db
    const expiredAt = new Date(Date.now() - (CHAT_FOLDER_RESTORE_WINDOW_DAYS + 1) * 86_400_000)
    driver.responders = [
      {
        match: (sql) => sql.includes('chat_thread_folder'),
        rows: () => [{ id: FOLDER_1, deleted_at: expiredAt }],
      },
    ]
    const app = await makeApp()
    const response = await app.inject({
      method: 'POST',
      url: `/api/chat/threads/folders/${FOLDER_1}/restore`,
    })
    await app.close()
    expect(response.statusCode).toBe(409)
    expect(response.json().error).toEqual({
      code: 'chat_folder_restore_window_expired',
      message:
        'Dieser Ordner liegt mehr als 30 Tage im Papierkorb und kann nicht zurückgeholt werden.',
      retryable: false,
    })
    // Refused, not silently ignored: the folder row is untouched.
    expect(driver.writes()).toEqual([])
  })

  it('restore clears deleted_at inside the window (the undo path)', async () => {
    const { db, driver } = fakeDb()
    runtime.db = db
    driver.responders = [
      {
        match: (sql) => /^\s*select/i.test(sql) && sql.includes('chat_thread_folder'),
        rows: () => [{ id: FOLDER_1, deleted_at: new Date(Date.now() - 60_000) }],
      },
      {
        match: (sql) => sql.includes('update "chat_thread_folder"'),
        rows: () => [{ id: FOLDER_1, name: 'Steuern', position: 2, deleted_at: null }],
      },
    ]
    const app = await makeApp()
    const response = await app.inject({
      method: 'POST',
      url: `/api/chat/threads/folders/${FOLDER_1}/restore`,
    })
    await app.close()
    expect(response.statusCode).toBe(200)
    expect(response.json().deleted_at).toBeNull()
  })

  it('reorder assigns positions 1..n in the given order', async () => {
    const { db, driver } = fakeDb()
    runtime.db = db
    const app = await makeApp()
    await app.inject({
      method: 'PATCH',
      url: '/api/chat/threads/folders/reorder',
      payload: { order: [FOLDER_1, THREAD_2] },
    })
    await app.close()
    const updates = driver.executed.filter((query) =>
      query.sql.includes('update "chat_thread_folder"')
    )
    expect(updates).toHaveLength(2)
    expect(updates[0].parameters).toContain(1)
    expect(updates[1].parameters).toContain(2)
  })

  it('pin toggle upserts the reader state row', async () => {
    const { db, driver } = fakeDb()
    runtime.db = db
    driver.responders = [
      {
        match: (sql) => sql.includes('"chat_threads"'),
        rows: () => [threadRow(THREAD_1, USER_A)],
      },
      {
        match: (sql) => sql.includes('chat_thread_reader_state'),
        rows: () => [{ thread_id: THREAD_1, pinned_at: new Date(), folder_id: null }],
      },
    ]
    const app = await makeApp()
    const response = await app.inject({
      method: 'PUT',
      url: `/api/chat/threads/${THREAD_1}/reader-state`,
      payload: { pinned: true },
    })
    await app.close()
    expect(response.statusCode).toBe(200)
    expect(driver.allSql()).toContain('on conflict')
  })
})

describe('setReaderState access gates', () => {
  it('checks thread access BEFORE any write, so a forbidden thread leaves nothing behind', async () => {
    const { db, driver } = fakeDb()
    driver.responders = [
      {
        // The canonical read check answers nothing for USER_A: the conversation belongs to USER_B
        // and is private. Only its owner gets the row.
        match: (sql) => sql.includes('"chat_threads"'),
        rows: (query) =>
          query.parameters.includes(USER_B) ? [threadRow(THREAD_PRIVATE_OF_B, USER_B)] : [],
      },
      // Both of these would answer "yes", so the refusal can only have come from the thread gate.
      { match: (sql) => sql.includes('chat_thread_folder'), rows: () => [{ id: FOLDER_OF_B }] },
      { match: (sql) => sql.includes('chat_thread_reader_state'), rows: () => [] },
    ]
    const service = new ChatThreadOrganizationService(db)
    await expect(
      service.setReaderState(TENANT_ID, USER_A, THREAD_PRIVATE_OF_B, {
        pinned: true,
        folder_id: FOLDER_OF_B,
      })
    ).rejects.toBeInstanceOf(ChatThreadNotVisibleError)

    // The thread read is the first statement, and no write of any kind followed it: no reader_state
    // row for a thread the reader cannot see, and no folder row as a side effect.
    expect(driver.sqlFor(0)).toContain('"chat_threads"')
    expect(driver.writes()).toEqual([])
    expect(driver.allSql()).not.toContain('insert into "chat_thread_folder"')
  })

  it('answers 404 for a private conversation of another member, with nothing written', async () => {
    const { db, driver } = fakeDb()
    runtime.db = db
    driver.responders = [
      {
        match: (sql) => sql.includes('"chat_threads"'),
        rows: (query) =>
          query.parameters.includes(USER_B) ? [threadRow(THREAD_PRIVATE_OF_B, USER_B)] : [],
      },
      { match: (sql) => sql.includes('chat_thread_folder'), rows: () => [{ id: FOLDER_1 }] },
      {
        match: (sql) => sql.includes('chat_thread_reader_state'),
        rows: () => [{ thread_id: THREAD_PRIVATE_OF_B, pinned_at: new Date(), folder_id: null }],
      },
    ]
    const app = await makeApp()
    const response = await app.inject({
      method: 'PUT',
      url: `/api/chat/threads/${THREAD_PRIVATE_OF_B}/reader-state`,
      payload: { pinned: true, folder_id: FOLDER_1 },
    })
    await app.close()

    expect(response.statusCode).toBe(404)
    expect(response.json().error).toEqual({
      code: 'chat_thread_not_visible',
      message: 'Diese Unterhaltung ist für dich nicht sichtbar.',
      retryable: false,
    })
    // The gate is the canonical check run as the acting reader: same tenant AND (owner OR tenant
    // visibility), with USER_A's id in the parameters — not a bare tenant filter.
    const threadRead = driver.executed.find((query) => query.sql.includes('"chat_threads"'))
    expect(threadRead?.sql).toContain('owner_user_id')
    expect(threadRead?.sql).toContain('visibility')
    expect(threadRead?.parameters).toEqual(
      expect.arrayContaining([THREAD_PRIVATE_OF_B, TENANT_ID, USER_A])
    )
    expect(driver.writes()).toEqual([])
  })

  it('answers 403 for another member’s folder instead of silently filing nowhere', async () => {
    const { db, driver } = fakeDb()
    runtime.db = db
    driver.responders = [
      { match: (sql) => sql.includes('"chat_threads"'), rows: () => [threadRow(THREAD_1, USER_A)] },
      {
        // The ownership read carries the acting reader's id, so USER_B's folder answers nothing.
        match: (sql) => sql.includes('chat_thread_folder'),
        rows: (query) => (query.parameters.includes(USER_B) ? [{ id: FOLDER_OF_B }] : []),
      },
      {
        match: (sql) => sql.includes('chat_thread_reader_state'),
        rows: () => [{ thread_id: THREAD_1, pinned_at: null, folder_id: FOLDER_OF_B }],
      },
    ]
    const app = await makeApp()
    const response = await app.inject({
      method: 'PUT',
      url: `/api/chat/threads/${THREAD_1}/reader-state`,
      payload: { folder_id: FOLDER_OF_B },
    })
    await app.close()

    expect(response.statusCode).toBe(403)
    expect(response.json().error).toEqual({
      code: 'chat_folder_not_owned',
      message: 'Dieser Ordner gehört einer anderen Person.',
      retryable: false,
    })
    // Not a silent downgrade to folder_id null: no state was written at all, and no 200 body claims
    // the conversation was filed.
    expect(response.json().folder_id).toBeUndefined()
    expect(driver.writes()).toEqual([])
  })

  it('maps the 23503 folder race to the same 403, never a 500', async () => {
    const { db, driver } = fakeDb()
    runtime.db = db
    driver.responders = [
      { match: (sql) => sql.includes('"chat_threads"'), rows: () => [threadRow(THREAD_1, USER_A)] },
      // The ownership read still says "yes": the folder is deleted only after the check ran.
      { match: (sql) => sql.includes('chat_thread_folder'), rows: () => [{ id: FOLDER_1 }] },
      { match: (sql) => sql.includes('chat_thread_reader_state'), rows: () => [] },
    ]
    driver.failures = [
      {
        match: (sql) => sql.includes('insert into "chat_thread_reader_state"'),
        error: () =>
          Object.assign(
            new Error(
              'insert or update on table "chat_thread_reader_state" violates foreign key constraint "chat_thread_reader_state_folder_id_fkey"'
            ),
            { code: '23503', constraint: 'chat_thread_reader_state_folder_id_fkey' }
          ),
      },
    ]
    const app = await makeApp()
    const response = await app.inject({
      method: 'PUT',
      url: `/api/chat/threads/${THREAD_1}/reader-state`,
      payload: { folder_id: FOLDER_1 },
    })
    await app.close()

    expect(response.statusCode).toBe(403)
    expect(response.json().error).toEqual({
      code: 'chat_folder_not_owned',
      message: 'Dieser Ordner gehört einer anderen Person.',
      retryable: false,
    })
  })
})

describe('listThreadListExtras', () => {
  it('derives audio / document / chat from the first user message attachments', async () => {
    const { db, driver } = fakeDb()
    driver.responders = [
      {
        match: (sql) => sql.includes('chat_messages'),
        rows: () => [
          { id: 'm1', thread_id: THREAD_1 },
          { id: 'm2', thread_id: THREAD_2 },
        ],
      },
      {
        match: (sql) => sql.includes('chat_message_attachments'),
        rows: () => [
          { message_id: 'm1', mime_snapshot: 'audio/mpeg', filename_snapshot: 'test.mp3' },
          { message_id: 'm2', mime_snapshot: 'application/pdf', filename_snapshot: 'small1mb.pdf' },
        ],
      },
      {
        match: (sql) => sql.includes('ai_knowledge_job'),
        rows: () => [{ conversation_id: THREAD_1 }],
      },
    ]
    const service = new ChatThreadOrganizationService(db)
    const extras = await service.listThreadListExtras(TENANT_ID, [THREAD_1, THREAD_2])
    expect(extras.get(THREAD_1)).toEqual({ kind: 'audio', running_presentation: true })
    expect(extras.get(THREAD_2)).toEqual({ kind: 'document', running_presentation: false })

    const lookupSql = driver.sqlFor(0)
    expect(lookupSql).toContain('unnest($1::uuid[]) AS page_thread(thread_id)')
    expect(lookupSql).toContain('CROSS JOIN LATERAL')
    expect(driver.executed[0]?.parameters).toEqual([[THREAD_1, THREAD_2]])
    expect(lookupSql).toContain(
      "WHERE message.thread_id = page_thread.thread_id AND message.role = 'user'"
    )
    expect(lookupSql).toMatch(/ORDER BY message\.created_at ASC, message\.id ASC\s+LIMIT 1\s+\)/)

    const attachmentReads = driver.executed.filter((query) =>
      query.sql.includes('chat_message_attachments')
    )
    expect(attachmentReads.map((query) => query.parameters)).toEqual([['m1', 'm2', 'asset']])
  })

  it('reports chat and no running dot for a thread without a user message or active job', async () => {
    const { db, driver } = fakeDb()
    const service = new ChatThreadOrganizationService(db)
    const extras = await service.listThreadListExtras(TENANT_ID, [THREAD_1])
    expect(extras.get(THREAD_1)).toEqual({ kind: 'chat', running_presentation: false })
    expect(driver.allSql()).not.toContain('chat_message_attachments')
  })
})
