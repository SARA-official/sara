/**
 * Attaching an existing DAM asset by id must produce the SAME `chat_message_attachments` row an
 * upload produces — same `type`/`ref_id`/version/snapshots/`display_order`/`uploaded_by` — while
 * consuming no draft and moving no lifecycle row, and a file the sender may not read (or that is
 * deleted, not ready, empty, or flagged `no_ai_usage`) must refuse the whole send with its reason
 * named instead of being dropped.
 *
 * Harness: no database. The Kysely surface `createMessage` touches is faked and routed by table
 * (`assets as a` → the rows `loadAttachableAssets` reads, `chat_upload_draft` → the draft rows,
 * inserts/updates captured), the thread is passed preloaded so no thread query runs, and the tenant
 * upload policy is stubbed. `sender_may_read` is a row value here because in the real system the
 * database computes it from the SQL predicate in `loadAttachableAssets`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createRecordingKysely } from '../tests/recording-kysely'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const USER_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_USER_ID = '99999999-9999-4999-8999-999999999999'
const THREAD_ID = '33333333-3333-4333-8333-333333333333'
const ASSET_ID = '44444444-4444-4444-8444-444444444444'
const VERSION_ID = '55555555-5555-4555-8555-555555555555'
const CAPTURE_ID = '66666666-6666-4666-8666-666666666666'
const DRAFT_ID = '77777777-7777-4777-8777-777777777777'

const state = vi.hoisted(() => ({
  assetRows: [] as Array<Record<string, unknown>>,
  draftRows: [] as Array<Record<string, unknown>>,
  /** One entry per `chat_message_attachments` insert, holding the whole `values(...)` batch. */
  attachmentBatches: [] as Array<Array<Record<string, unknown>>>,
  messageInserts: [] as Array<Record<string, unknown>>,
  updates: [] as Array<{ table: string; patch: Record<string, unknown> }>,
  maxFilesPerMessage: 10,
  /** The conversation the message goes into; 'tenant' makes it a shared one. */
  threadVisibility: 'private' as string,
}))

vi.mock('../config/database', () => ({ getDatabase: () => null }))

// `../config/env` validates eagerly at import and `process.exit(1)`s on a missing DATABASE_URL,
// which this checkout has no `.env` for. Nothing under test reads configuration, so the eager value
// is replaced by a pass-through to the real process environment — no configuration is invented.
vi.mock('../config/env', async () => {
  const loader = await import('../config/env-loader')
  return {
    ...loader,
    env: new Proxy({} as Record<string, unknown>, {
      get: (_target, key) =>
        typeof key === 'string' ? ((process.env as Record<string, unknown>)[key] ?? undefined) : undefined,
    }),
    isDevelopment: () => false,
    isProduction: () => false,
    isTest: () => true,
  }
})

// Both are module-load-only dependencies of ChatService that `createMessage` never calls, and in
// this checkout they pull `src/plugins/**` → `@sara/plugin-contracts`, whose source cannot resolve
// `ajv-formats` because `packages/*/node_modules` is not installed in this worktree.
vi.mock('../ai-employees/registry', () => ({
  getDefaultNewChatAgentLoopVersionId: () => null,
}))
vi.mock('../toolbroker/runtime', () => ({
  getToolBrokerHarnessReadiness: async () => ({ ready: true, reasons: [] }),
}))

vi.mock('../settings/upload-limits', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    chatUploadLimitsService: {
      getTenantPolicy: async () => ({
        effective: {
          maxFilesPerMessage: state.maxFilesPerMessage,
          maxAggregateBytes: 100_000_000,
        },
      }),
    },
  }
})

import { ChatService } from './ChatService'

function assetRow(overrides: Record<string, unknown> = {}) {
  return {
    asset_id: ASSET_ID,
    owner_id: USER_ID,
    work_capture_id: null,
    no_ai_usage: false,
    asset_deleted_at: null,
    version_id: VERSION_ID,
    version_status: 'ready',
    version_deleted_at: null,
    filename: 'angebot.pdf',
    mime: 'application/pdf',
    size_bytes: 2048,
    sender_may_read: true,
    ...overrides,
  }
}

function draftRow(overrides: Record<string, unknown> = {}) {
  return {
    id: DRAFT_ID,
    tenant_id: TENANT_ID,
    user_id: USER_ID,
    thread_id: THREAD_ID,
    asset_id: '88888888-8888-4888-8888-888888888888',
    asset_version_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    original_filename: 'hochgeladen.pdf',
    mime_snapshot: 'application/pdf',
    size_bytes: 1024,
    checksum: 'checksum-1',
    ...overrides,
  }
}

function makeDb() {
  const selectFrom = (table: string) => {
    const query: any = {}
    for (const method of [
      'select',
      'selectAll',
      'where',
      'whereRef',
      'forUpdate', 'forNoKeyUpdate',
      'orderBy',
      'limit',
      'offset',
      'innerJoin',
      'leftJoin',
    ]) {
      query[method] = () => query
    }
    query.execute = async () => {
      if (table === 'assets as a') return state.assetRows
      if (table === 'chat_upload_draft') return state.draftRows
      // The conversation's visibility decides whether a private Work capture may be attached at all.
      if (table === 'chat_threads') return [{ visibility: state.threadVisibility }]
      // Read-model projections after the write (asset_text, extraction jobs, ...) are not under test.
      return []
    }
    query.executeTakeFirst = async () => (await query.execute())[0]
    query.executeTakeFirstOrThrow = async () => {
      const row = (await query.execute())[0]
      if (!row) throw new Error(`No row from ${table}`)
      return row
    }
    return query
  }

  const insertInto = (table: string) => {
    let pending: any = null
    const query: any = {}
    for (const method of ['returningAll', 'onConflict', 'returning']) {
      query[method] = () => query
    }
    query.values = (values: any) => {
      pending = values
      return query
    }
    query.execute = async () => {
      if (table === 'chat_message_attachments') {
        state.attachmentBatches.push(pending)
      }
      return []
    }
    query.executeTakeFirstOrThrow = async () => {
      if (table !== 'chat_messages') throw new Error(`Unexpected insert ${table}`)
      state.messageInserts.push(pending)
      return { ...pending, ai_context_enabled: false }
    }
    return query
  }

  const updateTable = (table: string) => {
    let patch: Record<string, unknown> = {}
    const query: any = {}
    for (const method of ['where', 'whereRef', 'returningAll']) {
      query[method] = () => query
    }
    query.set = (values: Record<string, unknown>) => {
      patch = values
      return query
    }
    query.execute = async () => {
      state.updates.push({ table, patch })
      return []
    }
    return query
  }

  const db: any = {
    transaction: () => ({ execute: async (work: (trx: any) => unknown) => work(db) }),
    selectFrom,
    insertInto,
    updateTable,
  }
  return db
}

async function createMessage(data: Record<string, unknown>, userId: string | null = USER_ID) {
  const service = new ChatService(makeDb())
  return service.createMessage(
    THREAD_ID,
    TENANT_ID,
    data as never,
    userId,
    // The caller already authorized this thread; passing it keeps the test off the thread query.
    { preloadedThread: { id: THREAD_ID, tenant_id: TENANT_ID } }
  )
}

beforeEach(() => {
  state.assetRows = []
  state.draftRows = []
  state.attachmentBatches = []
  state.messageInserts = []
  state.updates = []
  state.maxFilesPerMessage = 10
})

describe('ChatService.createMessage — attaching an existing DAM asset', () => {
  it('checks existing chat access before writing a new attachment', async () => {
    const { db, queries } = createRecordingKysely(() => [])
    await expect(new ChatService(db).createMessage(
      THREAD_ID, TENANT_ID, {
        role: 'user', content: 'File', asset_ids: [ASSET_ID], reasoning_content: null,
        used_snippets: [], sources: [], agent_session_id: null, agent_session_run_id: null,
      },
      USER_ID, { preloadedThread: { id: THREAD_ID, tenant_id: TENANT_ID } }
    )).rejects.toMatchObject({ code: 'CHAT_ASSET_REFERENCE_NOT_FOUND' })
    const lookup = queries.find(query => query.sql.includes('from "assets" as "a"'))!
    expect(lookup.sql).toContain('chat_message_attachments')
    expect(lookup.sql).toContain('chat_upload_draft')
    expect(lookup.sql).toContain('asset_entity_links')
    expect(lookup.sql).toContain('owner_user_id')
    expect(lookup.sql).toContain('visibility')
    expect(lookup.parameters).toContain(USER_ID)
    expect(queries.some(query => query.sql.startsWith('insert'))).toBe(false)
  })

  /* A private Work capture in a conversation everybody can read would show its name to every member
     and let SARA quote it in an answer they all see. Visibility is read in the transaction. */
  it('attaches a private Work capture in a PRIVATE conversation', async () => {
    state.threadVisibility = 'private'
    state.assetRows = [
      assetRow({ work_capture_id: CAPTURE_ID, owner_id: USER_ID, sender_may_read: true }),
    ]

    await createMessage({ role: 'user', content: 'Meine Aufnahme', asset_ids: [ASSET_ID] })

    expect(state.attachmentBatches).toHaveLength(1)
    expect(state.attachmentBatches[0]![0]).toMatchObject({ type: 'asset', ref_id: ASSET_ID })
  })

  it('refuses a private Work capture in a TENANT-VISIBLE conversation and inserts nothing', async () => {
    state.threadVisibility = 'tenant'
    state.assetRows = [
      assetRow({ work_capture_id: CAPTURE_ID, owner_id: USER_ID, sender_may_read: true }),
    ]

    await expect(
      createMessage({ role: 'user', content: 'Meine Aufnahme', asset_ids: [ASSET_ID] })
    ).rejects.toMatchObject({ code: 'CHAT_ASSET_REFERENCE_PRIVATE_IN_SHARED_THREAD' })
    await expect(
      createMessage({ role: 'user', content: 'Meine Aufnahme', asset_ids: [ASSET_ID] })
    ).rejects.toThrow(/nur in einer privaten Unterhaltung/)
    expect(state.attachmentBatches).toHaveLength(0)
    state.threadVisibility = 'private'
  })

  it('attaches an ordinary asset in a TENANT-VISIBLE conversation', async () => {
    state.threadVisibility = 'tenant'
    state.assetRows = [assetRow({ work_capture_id: null, sender_may_read: true })]

    await createMessage({ role: 'user', content: 'Für alle', asset_ids: [ASSET_ID] })

    expect(state.attachmentBatches).toHaveLength(1)
    expect(state.attachmentBatches[0]![0]).toMatchObject({
      type: 'asset',
      ref_id: ASSET_ID,
      asset_version_id: VERSION_ID,
    })
    state.threadVisibility = 'private'
  })

  it('writes the same attachment row shape an upload writes, and consumes no draft', async () => {
    state.assetRows = [assetRow()]

    const message = await createMessage({
      role: 'user',
      content: 'Schau dir das an',
      asset_ids: [ASSET_ID],
    })

    expect(state.attachmentBatches).toHaveLength(1)
    const [row] = state.attachmentBatches[0]
    expect(row).toMatchObject({
      tenant_id: TENANT_ID,
      message_id: message.id,
      type: 'asset',
      ref_id: ASSET_ID,
      asset_version_id: VERSION_ID,
      filename_snapshot: 'angebot.pdf',
      mime_snapshot: 'application/pdf',
      size_bytes_snapshot: 2048,
      display_order: 0,
      uploaded_by: USER_ID,
      metadata_json: {
        origin: 'dam_asset_reference',
        asset_id: ASSET_ID,
        asset_version_id: VERSION_ID,
      },
    })
    expect(typeof row.id).toBe('string')
    expect(row.created_at).toBeInstanceOf(Date)

    // Only the thread touch update ran: no draft was consumed and no lifecycle row moved.
    expect(state.updates.map((update) => update.table)).toEqual(['chat_threads'])
  })

  it('refuses a private Work capture the sender may not read, and inserts nothing', async () => {
    state.assetRows = [
      assetRow({
        owner_id: OTHER_USER_ID,
        work_capture_id: CAPTURE_ID,
        sender_may_read: false,
      }),
    ]

    await expect(
      createMessage({ role: 'user', content: 'anbei', asset_ids: [ASSET_ID] })
    ).rejects.toMatchObject({
      code: 'CHAT_ASSET_REFERENCE_NOT_READABLE',
      message: 'Diese Aufnahme gehört zu einem privaten Eingang und darf nicht angehängt werden.',
    })

    expect(state.attachmentBatches).toEqual([])
    expect(state.messageInserts).toEqual([])
    expect(state.updates).toEqual([])
  })

  it('attaches an ordinary asset of the tenant that somebody else owns', async () => {
    // `sender_may_read` is what the predicate in `loadAttachableAssets` computes for a non-capture
    // asset: true, whatever `owner_id` says. The picker lists it, so the send must accept it.
    state.assetRows = [assetRow({ owner_id: OTHER_USER_ID, work_capture_id: null })]

    await createMessage({ role: 'user', content: 'anbei', asset_ids: [ASSET_ID] })

    expect(state.attachmentBatches).toHaveLength(1)
    expect(state.attachmentBatches[0][0]).toMatchObject({
      ref_id: ASSET_ID,
      uploaded_by: USER_ID,
      display_order: 0,
    })
  })

  it.each(['uploaded', 'processing', 'failed'])(
    'attaches a stored file whose text preparation is %s', async (status) => {
      state.assetRows = [assetRow({ version_status: status })]

      await createMessage({ role: 'user', content: 'anbei', asset_ids: [ASSET_ID] })

      expect(state.attachmentBatches).toHaveLength(1)
    })

  it('names the refused file by id', async () => {
    state.assetRows = [assetRow({ version_status: 'uploading' })]

    await expect(
      createMessage({ role: 'user', content: 'anbei', asset_ids: [ASSET_ID] })
    ).rejects.toMatchObject({ code: 'CHAT_ASSET_REFERENCE_NOT_READY', params: { asset_id: ASSET_ID } })
  })

  it('names the reason for each unusable asset state instead of dropping it', async () => {
    const cases: Array<{ name: string; rows: Array<Record<string, unknown>>; code: string }> = [
      { name: 'no row at all', rows: [], code: 'CHAT_ASSET_REFERENCE_NOT_FOUND' },
      {
        name: 'deleted asset',
        rows: [assetRow({ asset_deleted_at: new Date('2026-10-01T00:00:00.000Z') })],
        code: 'CHAT_ASSET_REFERENCE_NOT_FOUND',
      },
      {
        name: 'current version not ready',
        rows: [assetRow({ version_status: 'pending' })],
        code: 'CHAT_ASSET_REFERENCE_NOT_READY',
      },
      {
        name: 'current version deleted',
        rows: [assetRow({ version_deleted_at: new Date('2026-10-01T00:00:00.000Z') })],
        code: 'CHAT_ASSET_REFERENCE_NOT_READY',
      },
      { name: 'empty file', rows: [assetRow({ size_bytes: 0 })], code: 'CHAT_ASSET_REFERENCE_EMPTY' },
      {
        name: 'flagged no_ai_usage',
        rows: [assetRow({ no_ai_usage: true })],
        code: 'CHAT_ASSET_REFERENCE_NO_AI_USAGE',
      },
    ]

    for (const testCase of cases) {
      state.assetRows = testCase.rows
      state.attachmentBatches = []
      state.messageInserts = []
      await expect(
        createMessage({ role: 'user', content: 'anbei', asset_ids: [ASSET_ID] })
      ).rejects.toMatchObject({ code: testCase.code })
      expect(state.attachmentBatches, testCase.name).toEqual([])
      expect(state.messageInserts, testCase.name).toEqual([])
    }
  })

  it('orders references after the drafts of the same message and writes both in one insert', async () => {
    state.draftRows = [draftRow()]
    state.assetRows = [assetRow()]

    await createMessage({
      role: 'user',
      content: 'zwei Dateien',
      upload_draft_ids: [DRAFT_ID],
      asset_ids: [ASSET_ID],
    })

    expect(state.attachmentBatches).toHaveLength(1)
    const batch = state.attachmentBatches[0]
    expect(batch).toHaveLength(2)
    expect(batch[0]).toMatchObject({
      ref_id: draftRow().asset_id,
      display_order: 0,
      uploaded_by: USER_ID,
      metadata_json: { upload_draft_id: DRAFT_ID, checksum: 'checksum-1' },
    })
    expect(batch[1]).toMatchObject({
      ref_id: ASSET_ID,
      asset_version_id: VERSION_ID,
      display_order: 1,
      uploaded_by: USER_ID,
      metadata_json: { origin: 'dam_asset_reference', asset_id: ASSET_ID },
    })
    // The draft was consumed; the referenced asset moved nothing.
    expect(state.updates.map((update) => update.table)).toEqual([
      'chat_upload_draft',
      'upload_resource_lifecycle',
      'chat_threads',
    ])
  })

  it('counts drafts and references against the same per-message file limit', async () => {
    state.maxFilesPerMessage = 1
    state.assetRows = [assetRow()]

    await expect(
      createMessage({
        role: 'user',
        content: 'zu viel',
        upload_draft_ids: [DRAFT_ID],
        asset_ids: [ASSET_ID],
      })
    ).rejects.toMatchObject({ code: 'CHAT_UPLOAD_FILE_COUNT_EXCEEDED' })

    expect(state.attachmentBatches).toEqual([])
    expect(state.messageInserts).toEqual([])
  })

  it('refuses to attach an asset to a message that has no sending user', async () => {
    state.assetRows = [assetRow()]

    await expect(
      createMessage({ role: 'assistant', content: 'ich hänge an', asset_ids: [ASSET_ID] }, null)
    ).rejects.toMatchObject({ code: 'CHAT_ASSET_REFERENCE_OWNER_REQUIRED' })

    expect(state.attachmentBatches).toEqual([])
    expect(state.messageInserts).toEqual([])
  })
})

describe('ChatService existing message attachments', () => {
  const messageId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
  const attachmentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2'
  const run = { type: 'run' as const, ref_id: VERSION_ID }

  it('refuses both operations without a human requester before reading anything', async () => {
    const { db, queries } = createRecordingKysely(() => [])
    const service = new ChatService(db)
    await expect(service.addMessageAttachment(messageId, TENANT_ID, run, '')).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    })
    await expect(service.retryMessageAssetAttachmentPreparation({
      tenantId: TENANT_ID, userId: '', messageId, attachmentId,
    })).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    expect(queries).toEqual([])
  })

  it.each(['attach run', 'retry asset'])('uses S1 sender evidence before allowing %s', async operation => {
    const { db, queries } = createRecordingKysely(() => [])
    const service = new ChatService(db)
    const result = operation === 'attach run'
      ? service.addMessageAttachment(messageId, TENANT_ID, run, OTHER_USER_ID)
      : service.retryMessageAssetAttachmentPreparation({
        tenantId: TENANT_ID, userId: OTHER_USER_ID, messageId, attachmentId,
      })
    await expect(result).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(queries).toHaveLength(1)
    const [target] = queries
    expect(target?.parameters).toEqual(expect.arrayContaining([TENANT_ID, OTHER_USER_ID, messageId]))
    expect(target?.sql).toContain('"thread"."owner_user_id" =')
    expect(target?.sql).toContain('"turn"."tenant_id" = "thread"."tenant_id"')
    expect(target?.sql).toContain('"turn"."thread_id" = "message"."thread_id"')
    expect(target?.sql).toContain('"turn"."user_message_id" = "message"."id"')
    expect(target?.sql).toContain('"turn"."requested_by_user_id" =')
    expect(target?.sql).toContain('for update of "message"')
    expect(target?.sql).toContain('for no key update of "thread"')
  })

  it('keeps the existing retired Proactive and no-AI asset fences before writes', async () => {
    const retired = createRecordingKysely(index => index === 0
      ? [{ thread_id: THREAD_ID }]
      : [{ user_id: USER_ID, value: { thread_id: 'new-thread' } }])
    await expect(new ChatService(retired.db).addMessageAttachment(messageId, TENANT_ID, run, USER_ID))
      .rejects.toMatchObject({ code: 'PROACTIVE_THREAD_RETIRED' })
    expect(retired.queries).toHaveLength(2)

    const noAi = createRecordingKysely(index => index === 0
      ? [{ thread_id: THREAD_ID, no_ai_usage: true }]
      : [])
    await expect(new ChatService(noAi.db).retryMessageAssetAttachmentPreparation({
      tenantId: TENANT_ID, userId: USER_ID, messageId, attachmentId,
    })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    expect(noAi.queries).toHaveLength(2)
  })
})
