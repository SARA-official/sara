import { beforeEach, describe, expect, it, vi } from 'vitest'
import { emailProviderUnchanged, providerEmailFlags } from './externalSyncChanges'

const mocks = vi.hoisted(() => {
  const state = { inserted: false, cutoff: undefined as string | undefined, existing: undefined as any, inserts: [] as any[], updates: [] as any[], conflicts: [] as any[] }
  const builder = (table: string): any => {
    const query: any = {
      selectAll: () => query, select: () => query, where: () => query,
      values: (values: any) => { state.inserts.push({ table, values }); return query },
      set: (values: any) => { state.updates.push({ table, values }); return query },
      onConflict: (callback: any) => {
        const conflict: any = { columns: () => conflict, doUpdateSet: (values: any) => {
          state.conflicts.push({ table, values }); return conflict
        } }
        callback(conflict); return query
      },
      returning: () => query,
      executeTakeFirst: async () => state.existing,
      executeTakeFirstOrThrow: async () => ({ id: 'local-1', inserted: state.inserted }),
      execute: async () => [],
    }
    return query
  }
  return {
    state, db: { selectFrom: builder, insertInto: builder, updateTable: builder },
    ingest: vi.fn(async () => ({asset_id:'asset-1'})), registerAsset: vi.fn(), arrival: vi.fn(), thread: vi.fn(async () => ({ id: 'thread-1' })), notify: vi.fn(), immediate: vi.fn(), log: vi.fn(),
    graph: { api: (path: string) => {
      const query: any = { select: () => query, top: () => query, header: () => query,
        get: async () => path === '/me/mailFolders/deleteditems' ? { id: 'trash' }
          : path.startsWith('/me/messages?') ? { value: [{ ...state.existing.raw, receivedDateTime: new Date().toISOString() }] }
          : { value: [], '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/deleted-delta-complete' },
      }
      return query
    } },
  }
})
vi.mock('../config/env', () => ({ env: {get SARA_BACKGROUND_PROCESSING_CUTOFF_UTC() { return mocks.state.cutoff }} }))
vi.mock('./EmailSenderPolicyService', () => ({ emailSenderPolicyService: { resolvePolicyForSender: async () => ({ action: 'none' }) } }))
vi.mock('../config/database', () => ({ getDatabase: () => mocks.db }))
vi.mock('./MicrosoftEmailService', () => ({ createProtectedMicrosoftMailClient: vi.fn(), createMicrosoftGraphClient: () => mocks.graph }))
vi.mock('./prepared-work/PreparedRetrievalPipelineService', () => ({ensurePreparedRetrievalArrival: mocks.arrival}))
vi.mock('./AssetService', () => ({ assetService: {prepareEmailAttachmentIngest:mocks.ingest} }))
vi.mock('./prepared-metadata', () => ({ preparedObjectRegistrationService: {registerEmailDerivedAssetById:mocks.registerAsset} }))
vi.mock('./ImapMailboxService', () => ({ imapMailboxService: {} }))
vi.mock('@microsoft/microsoft-graph-client', () => ({ Client: { initWithMiddleware: () => mocks.graph } }))
vi.mock('./IntegrationAccountService', () => ({ integrationAccountService: {
  startSyncRun: async () => 'run-1', completeSyncRun: vi.fn(), updateDeltaCursor: vi.fn(),
  updateSyncRunProgress: vi.fn(), isSyncRunCancelled: async () => false,
  createSyncItemBatch: (runId: string) => ({ add: (...args: unknown[]) => mocks.log(runId, ...args), flush: async () => {} }),
} }))
vi.mock('./EmailThreadingService', () => ({ emailThreadingService: { resolveThread: mocks.thread, refreshThreadState: vi.fn() } }))
vi.mock('../plugins/dev-control-email-report', () => ({ devControlEmailReportHook: () => ({ notify: mocks.notify }) }))
vi.mock('../heartbeat/immediateEmailDispatch', () => ({ dispatchImmediateEmail: mocks.immediate }))
vi.mock('./DatabaseTenantContext', () => ({ runWithDatabaseTenantContext: (_ctx: unknown, fn: () => unknown) => fn() }))
import { externalSyncService } from './ExternalSyncService'

const service = externalSyncService as any
const source = {
  id: 'provider-1', changeKey: 'version-1', lastModifiedDateTime: '2026-10-22T12:00:00Z',
  parentFolderId: 'inbox', isRead: false, isDraft: false, categories: ['b', 'a'],
  importance: 'normal', hasAttachments: false,
}

beforeEach(() => {
  mocks.state.existing = undefined
  mocks.state.inserted = false; mocks.state.cutoff = undefined
  mocks.state.inserts = []; mocks.state.updates = []; mocks.state.conflicts = []
  vi.clearAllMocks()
})

describe('changed-only provider sync', () => {
  it('uses provider version AND folder/read/categories; classification is outside provider state', () => {
    const stored = { raw: source, source_etag: source.changeKey, source_last_modified_at: new Date(source.lastModifiedDateTime), flags: { triage_step_a: { route: 'important' } } }
    expect(emailProviderUnchanged(stored, 'microsoft', { ...source, categories: ['a', 'b'] })).toBe(true)
    for (const patch of [{ changeKey: 'version-2' }, { parentFolderId: 'archive' }, { isRead: true }, { categories: [] }, { lastModifiedDateTime: '2026-10-22T12:00:01Z' }]) {
      expect(emailProviderUnchanged(stored, 'microsoft', { ...source, ...patch })).toBe(false)
    }
    expect(providerEmailFlags({ isRead: true, triage_step_a: {}, sender_policy: {}, classification: 'important' })).toEqual({ isRead: true })
  })

  it('does not discard payload changes when IMAP has no version or Gmail history is unavailable', () => {
    expect(emailProviderUnchanged({ raw: { flags: { seen: false }, body_text: 'hello' } }, 'imap', { flags: { seen: true }, body_text: 'hello' })).toBe(false)
    expect(emailProviderUnchanged({ raw: { payload: 'old' } }, 'google', { payload: 'new' })).toBe(false)
    expect(emailProviderUnchanged({ raw: { historyId: '123', labelIds: ['INBOX', 'UNREAD'] } }, 'google', { historyId: '123', labelIds: ['UNREAD', 'INBOX'] })).toBe(true)
  })

  it('returns unchanged Gmail before any message/thread/container/attachment mutation', async () => {
    const message = { id: 'provider-1', internalDate: String(Date.now()), historyId: '123', labelIds: ['INBOX'] }
    mocks.state.existing = { id: 'local-1', thread_id: 'thread-1', raw: message }
    const outcome = await service.syncGoogleMessageById({
      tenantId: 'tenant-1', userId: 'user-1', account: { id: 'account-1' },
      gmail: { users: { messages: { get: async () => ({ data: message }) } } },
      messageId: message.id, labelContainerMap: new Map(), immediateArrivals: [],
    })
    expect(outcome.type).toBe('unchanged')
    expect(mocks.thread).not.toHaveBeenCalled()
    expect(mocks.state.inserts).toEqual([])
    expect(mocks.state.updates).toEqual([])
    expect(mocks.notify).not.toHaveBeenCalled()
  })

  it('does not write unchanged Microsoft mail or its related state or another sync_item', async () => {
    mocks.state.existing = {
      id: 'local-1', thread_id: 'thread-1', raw: source, source_etag: source.changeKey,
      source_last_modified_at: new Date(source.lastModifiedDateTime),
      ingested_at: new Date('2026-10-22T12:00Z'), deleted_at: new Date('2026-10-22T12:05Z'),
      sync_state: 'tombstoned',
    }
    const outcome = await service.syncMicrosoftMail('tenant-1', 'user-1', {
      id: 'account-1', provider: 'microsoft', account_email: 'me@example.com', delta_cursor: {},
    }, 'token', { rangeMode: 'all' })
    expect(outcome.errors).toEqual([])
    expect(outcome.skipped).toBe(1)
    expect(mocks.state.inserts).toEqual([])
    expect(mocks.state.updates).toEqual([])
    expect(mocks.thread).not.toHaveBeenCalled()
    expect(mocks.log).not.toHaveBeenCalled()
    expect(mocks.state.existing.deleted_at).toEqual(new Date('2026-10-22T12:05Z'))
    expect(mocks.state.existing.ingested_at).toEqual(new Date('2026-10-22T12:00Z'))
  })

  it('preserves ingestion and tombstone fields on a changed email conflict and merges only provider flags', async () => {
    await service.upsertEmailMessage({
      tenantId: 'tenant-1', userId: 'user-1', threadId: 'thread-1', provider: 'microsoft',
      sourceAccountId: 'account-1', sourceObjectId: 'provider-1', messageIdHeader: null,
      inReplyTo: null, references: [], fromAddr: { email: 'me@example.com' },
      toAddrs: [], ccAddrs: [], bccAddrs: [], replyToAddrs: [], subject: 'hello',
      snippet: null, bodyText: 'hello', bodyHtml: null, sentAt: new Date(), receivedAt: new Date(),
      direction: 'outbound', flags: { isRead: true, triage_step_a: { stale: true } },
      rawHeaders: null, sourceEtag: 'v2', sourceLastModifiedAt: null, deleted: false,
      raw: source, immediateArrivals: [], threadRefresh: 'defer',
    })
    const update = mocks.state.conflicts.find((entry) => entry.table === 'email_message').values
    expect(update).not.toHaveProperty('ingested_at')
    expect(update).not.toHaveProperty('deleted_at')
    expect(update).not.toHaveProperty('sync_state')
    expect(update.last_synced_at).toBeInstanceOf(Date)
    const expression = JSON.stringify(update.flags.toOperationNode())
    expect(expression).toContain('COALESCE(email_message.flags')
    expect(expression).toContain('isRead')
    expect(expression).not.toContain('triage_step_a')
  })

  it.each([
    ['2026-06-15T12:00:00Z', false],
    ['2026-09-29T00:00:00Z', false],
    [null, false],
    ['2026-10-24T12:00:00Z', true],
  ])('stores source %s but admits only post-cutoff mail to AI arrivals (%s)', async (at, allowed) => {
    mocks.state.cutoff = '2026-09-29T00:00:00Z'
    mocks.state.inserted = true
    const arrivals: string[] = []
    const receivedAt = at ? new Date(at) : null
    await service.upsertEmailMessage({
      tenantId:'tenant-1',userId:'user-1',threadId:'thread-1',provider:'imap',
      sourceAccountId:'account-1',sourceObjectId:'message-1',messageIdHeader:null,
      inReplyTo:null,references:[],fromAddr:{email:'sender@example.test'},
      toAddrs:[],ccAddrs:[],bccAddrs:[],replyToAddrs:[],subject:'Stored historical mail',
      snippet:null,bodyText:'Still visible',bodyHtml:null,sentAt:null,receivedAt,
      direction:'inbound',flags:{},rawHeaders:null,sourceEtag:null,sourceLastModifiedAt:null,
      deleted:false,raw:{},immediateArrivals:arrivals,threadRefresh:'defer',
    })
    expect(mocks.state.inserts.find(row=>row.table==='email_message').values.received_at).toEqual(receivedAt)
    expect(arrivals).toEqual(allowed?['local-1']:[])
    expect(mocks.notify).toHaveBeenCalledTimes(allowed?1:0)
    expect(mocks.arrival).toHaveBeenCalledTimes(allowed?1:0)
  })

  it.each([['2026-06-15T12:00:00Z',false],['2026-10-24T12:00:00Z',true]])(
    'keeps attachment metadata for %s and queues processing only when eligible (%s)', async(at,allowed)=>{
      mocks.state.cutoff='2026-09-29T00:00:00Z'
      const result=await service.syncEmailAttachments({
        tenantId:'tenant-1',userId:'user-1',provider:'imap',sourceAccountId:'account-1',
        emailMessageId:'local-1',providerMessageId:'message-1',sourceArrivedAt:new Date(at),
        downloadFiles:true,attachments:[{sourceObjectId:'part-1',filename:'document.pdf',
          mimeType:'application/pdf',sizeBytes:123,isInline:false,contentId:null,disposition:'attachment',
          providerPartId:'1',providerAttachmentId:'1',fetchHint:{folder_path:'INBOX'},raw:{}}],
      })
      expect(mocks.state.inserts.some(row=>row.table==='email_attachment')).toBe(true)
      expect(mocks.state.inserts.some(row=>row.table==='email_attachment_source')).toBe(true)
      expect(mocks.ingest).toHaveBeenCalledTimes(allowed?1:0)
      expect(mocks.registerAsset).toHaveBeenCalledTimes(allowed?1:0)
      expect(result).toMatchObject({metadataCount:1,ingestQueued:allowed?1:0,skippedFiles:allowed?0:1,failedFiles:0})
    }
  )

  it('does not let historical imports postpone a fresh eligible arrival until the next tick',async()=>{
    await service.dispatchMailArrivals('tenant-1','user-1',['fresh-mail'],1000)
    expect(mocks.immediate).toHaveBeenCalledWith(expect.objectContaining({tenantId:'tenant-1',messageId:'fresh-mail',lane:'email.spam_scan'}))
  })

  it('does no second calendar write, preserves first ingestion, and changes cancellation in one explicit update', async () => {
    const input = {
      tenantId: 'tenant-1', userId: 'user-1', provider: 'google', sourceAccountId: 'account-1',
      sourceObjectId: 'event-1', calendarContainerId: 'calendar-1', icalUid: null,
      title: 'Meeting', description: null, location: null, startDateTime: '2026-10-22T13:00:00Z',
      endDateTime: '2026-10-22T14:00:00Z', startDate: null, endDate: null, status: 'confirmed',
      visibility: 'default', recurrenceRule: null, recurrenceRaw: null, seriesMasterSourceObjectId: null,
      recurrenceId: null, originalStartTime: null, conference: null, sourceEtag: 'v1',
      sourceLastModifiedAt: '2026-10-22T12:00:00Z', deleted: false, raw: { id: 'event-1', etag: 'v1' },
    }
    expect((await service.upsertCalendarEvent(input)).type).toBe('created')
    mocks.state.existing = { id: 'local-1', ...mocks.state.inserts[0].values }
    const firstIngested = mocks.state.existing.ingested_at
    mocks.state.inserts = []; mocks.state.conflicts = []
    expect((await service.upsertCalendarEvent(input)).type).toBe('unchanged')
    expect(mocks.state.inserts).toEqual([])
    await service.upsertCalendarEvent({ ...input, sourceEtag: 'v2', raw: { etag: 'v2' } })
    expect(mocks.state.conflicts[0].values).not.toHaveProperty('ingested_at')
    expect(mocks.state.conflicts[0].values).not.toHaveProperty('deleted_at')
    expect(mocks.state.existing.ingested_at).toBe(firstIngested)
    mocks.state.inserts = []
    await service.upsertCalendarEvent({ ...input, deleted: true, status: 'cancelled' })
    expect(mocks.state.inserts).toEqual([])
    expect(mocks.state.updates).toHaveLength(1)
    expect(mocks.state.updates[0].values.sync_state).toBe('tombstoned')
  })

  it('leaves a bulk arrival run entirely to the existing tick, including its first messages', async () => {
    vi.stubEnv('HEARTBEAT_BATCH_SPAM', '2')
    await service.dispatchMailArrivals('tenant-1', 'user-1', ['first', 'second', 'third'], 3)
    expect(mocks.immediate).not.toHaveBeenCalled()
    await service.dispatchMailArrivals('tenant-1', 'user-1', ['single'], 1)
    expect(mocks.immediate).toHaveBeenCalledOnce()
    vi.unstubAllEnvs()
  })
})
