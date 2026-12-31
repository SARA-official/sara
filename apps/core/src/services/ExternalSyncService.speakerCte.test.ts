import { expect, it, vi } from 'vitest'
import {
  DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'

vi.hoisted(() => {
  process.env.DATABASE_URL ??= 'postgresql://unit:unit@127.0.0.1:1/unit'
})
vi.mock('../config/database', () => ({ getDatabase: vi.fn() }))
vi.mock('./AssetService', () => ({ assetService: {} }))
vi.mock('./prepared-metadata', () => ({ preparedObjectRegistrationService: {} }))

import { ExternalSyncService } from './ExternalSyncService'
import { emailMessageSpeakerViewService } from './EmailMessageSpeakerViewService'

it('parenthesizes both speaker INSERT CTE bodies in the compiled mail import SQL', async () => {
  const statements: CompiledQuery[] = []
  const compiled = new Error('SQL compilation captured; do not execute')
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({
    executeQuery: async (query: CompiledQuery) => {
      statements.push(query)
      throw compiled
    },
    streamQuery: async function* () { throw Error('unused') },
  }) as never
  const db = new Kysely({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: d => new PostgresIntrospector(d),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
  vi.spyOn(emailMessageSpeakerViewService, 'loadOriginals').mockResolvedValue({
    originals: [], addressRoles: new Map(),
  })
  vi.spyOn(emailMessageSpeakerViewService, 'project').mockResolvedValue({
    view_text: 'TEST fixture', view_hash: 'a'.repeat(64), segments_hash: 'b'.repeat(64),
    segments_version: 2, source_kind: 'text', segments: [],
  } as never)
  // Exercise the real import builder; the dummy driver stops before any DB or follow-up work.
  const service = Object.assign(Object.create(ExternalSyncService.prototype), { db })
  try {
    await expect(service.upsertEmailMessage({
      immediateArrivals: [], tenantId: 'tenant-fixture', userId: 'user-fixture',
      threadId: 'thread-fixture', provider: 'google', sourceAccountId: 'account-fixture',
      sourceObjectId: 'message-fixture', messageIdHeader: null, inReplyTo: null, references: [],
      fromAddr: { email: 'owner@example.test' }, toAddrs: [], ccAddrs: [], bccAddrs: [],
      replyToAddrs: [], subject: 'TEST fixture', snippet: null, bodyText: 'TEST fixture',
      bodyHtml: null, sentAt: new Date('2026-01-01T00:00:00Z'), receivedAt: null,
      direction: 'outbound', folderRole: 'sent', flags: {}, rawHeaders: null,
      sourceEtag: null, sourceLastModifiedAt: null, deleted: false, raw: {},
    })).rejects.toBe(compiled)
    expect(statements).toHaveLength(1)
    expect(statements[0].sql).toMatch(/"saved_speaker_view" as \(\s*INSERT INTO/i)
    expect(statements[0].sql).toMatch(/"saved_speaker_segments" as \(\s*INSERT INTO/i)
  } finally {
    vi.restoreAllMocks()
    await db.destroy()
  }
})
