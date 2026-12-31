import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'

const state = vi.hoisted(() => {
  process.env.DATABASE_URL ??= 'postgresql://unit:unit@127.0.0.1:1/unit'
  process.env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC = '2026-09-29T00:00:00Z'
  return {
    db: null as any, importedMail: false, sourceDate: '2026-10-24T12:00:00Z',
    cursor: {uidvalidity:'1', last_uid:18726, last_seen_internaldate:null as Date|null},
    profile: vi.fn(), secret: vi.fn(), start: vi.fn(), complete: vi.fn(), updateCursor: vi.fn(),
    progress: vi.fn(), item: vi.fn(), flushItems: vi.fn(), preview: vi.fn(), fetch: vi.fn(), snapshots: vi.fn(),
    statements: [] as CompiledQuery[],
    existingMessage: null as null | { id: string; folder_role: string; raw: unknown },
  }
})
vi.mock('../config/database', () => ({getDatabase: () => new Proxy({}, {get: (_target, key) => {
  const value = state.db?.[key]
  return typeof value === 'function' ? value.bind(state.db) : value
}})}))
// Repository reads and writes resolve the same isolated connection as the service.
vi.mock('../db/connection', () => ({
  resolveTenantConnection: (tenantId: string) => {
    expect(tenantId).toBe(T)
    return state.db
  },
}))
vi.mock('./AssetService', () => ({assetService:{}}))
vi.mock('../plugins/dev-control-email-report', () => ({devControlEmailReportHook: () => ({notify: vi.fn()})}))
vi.mock('./prepared-metadata', () => ({preparedObjectRegistrationService:{}}))
vi.mock('./IntegrationSyncProfileService', () => ({integrationSyncProfileService:{getProfile:state.profile}}))
vi.mock('./IntegrationAccountService', () => ({integrationAccountService:{
  getImapSecret:state.secret, startSyncRun:state.start, completeSyncRun:state.complete,
  isSyncRunCancelRequested:vi.fn(async () => false),
  updateDeltaCursor:state.updateCursor, updateSyncRunProgress:state.progress,
  createSyncItemBatch: (runId: string) => ({ add: (...args: unknown[]) => state.item(runId, ...args), flush: state.flushItems }),
}}))
vi.mock('./ImapMailboxService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./ImapMailboxService')>()
  return { ...actual, imapMailboxService: {
    selectFolders: actual.imapMailboxService.selectFolders.bind(actual.imapMailboxService),
    previewCounts: state.preview, fetchMessages: state.fetch, snapshotFolderCursors: state.snapshots,
  } }
})

import * as emailMessageSync from '../db/repositories/emailMessage'
import { ExternalSyncService } from './ExternalSyncService'
import { emailMessageSpeakerViewService } from './EmailMessageSpeakerViewService'
import { emailThreadingService } from './EmailThreadingService'
import { IMAP_SYNC_PHASES } from './ImapSyncPhaseTimings'

const T='00000000-0000-4000-8000-000000000001', U='00000000-0000-4000-8000-000000000002'
const A='00000000-0000-4000-8000-000000000003', C='00000000-0000-4000-8000-000000000004'
const folder = {source_id:'INBOX',path:'INBOX',name:'INBOX',delimiter:'/',selectable:true,
  special_use:'\\Inbox',role:'inbox',messages:1,uid_next:18727,uid_validity:'1',flags:[]}
const account = () => ({id:A,tenant_id:T,user_id:U,provider:'imap',status:'active',enabled_products:{mail:true},
  account_email:'owner@example.test',last_full_sync_at:null,capabilities:{folders:[folder]}} as any)
const sourceMessage = {folder:'INBOX',uid:18000,uidvalidity:'1',message_id_header:'fixture@example.test',
  subject:'An existing message',from:{email:'sender@example.test',name:'Fixture Sender'},
  to:[{email:'owner@example.test'}],received_at:'2026-10-24T12:00:00Z',sent_at:'2026-10-24T12:00:00Z',
  body_text:'Fixture',attachments:[],flags:{}}
const canRead = (input:any) => input.rangeMode !== 'future' &&
  (input.cursorByFolder?.get('INBOX')?.lastUid == null || input.cursorByFolder.get('INBOX').lastUid < sourceMessage.uid)
let service: ExternalSyncService
let persist: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  vi.restoreAllMocks()
  vi.clearAllMocks()
  vi.useFakeTimers({toFake:['Date']})
  vi.setSystemTime(new Date('2026-10-25T12:00:00Z'))
  state.importedMail=false
  state.sourceDate='2026-10-24T12:00:00Z'
  state.cursor={uidvalidity:'1',last_uid:18726,last_seen_internaldate:null}
  state.statements=[]
  state.existingMessage=null
  const driver=new DummyDriver()
  driver.acquireConnection=async()=>({executeQuery:async(query:CompiledQuery)=>{
    state.statements.push(query)
    if (query.sql.includes('from "integration_account"') && [T,U,A].every(id => query.parameters.includes(id)))
      return { rows: [{ id: A }] }
    if (state.existingMessage) {
      if (query.sql.startsWith('select ') && query.sql.includes('from "email_message"')
        && query.sql.includes('"source_object_id" =')) return { rows: [state.existingMessage] }
      if (query.sql.startsWith('with "incoming_mail_raw"'))
        return { rows: [{ id: state.existingMessage.id, inserted: false }] }
    }
    if(query.sql.includes('pg_try_advisory_lock')) return {rows:[{acquired:true}]}
    if(query.sql.includes('from "external_container_state"')) return {rows:[{...state.cursor}]}
    if(query.sql.startsWith('select "id" from "email_message"'))
      return {rows:state.importedMail?[{id:'saved-mail'}]:[]}
    return {rows:[],numAffectedRows:1n}
  },streamQuery:async function*(){throw Error('unused')}}) as never
  state.db=new Kysely({dialect:{createAdapter:()=>new PostgresAdapter(),createDriver:()=>driver,
    createIntrospector:db=>new PostgresIntrospector(db),createQueryCompiler:()=>new PostgresQueryCompiler()}})
  state.profile.mockResolvedValue({email_preferences:{range_mode:'months',months_back:6}})
  state.secret.mockResolvedValue({password:'fixture-password',metadata:{host:'imap.example.test',port:993,secure:true,username:'owner@example.test'}})
  state.start.mockResolvedValue('fixture-run')
  state.flushItems.mockReset().mockResolvedValue(undefined)
  state.preview.mockImplementation(async(input:any)=>({total:canRead(input)?1:0,folders:[{folder,count:canRead(input)?1:0}]}))
  state.fetch.mockImplementation(async function*(input:any){
    input.onFolderStart?.(folder)
    if(canRead(input)) {
      try { yield {...sourceMessage,received_at:state.sourceDate,sent_at:state.sourceDate} }
      finally { await input.onFetchPageEnd?.() }
    }
    input.onFolderComplete?.(folder,canRead(input)?1:0)
  })
  state.snapshots.mockResolvedValue([{folder,uidvalidity:'1',uidNext:18727,lastUid:18726}])
  service=new ExternalSyncService()
  vi.spyOn(service as any,'upsertImapFolderContainers').mockResolvedValue(undefined)
  vi.spyOn(service as any,'ensureExternalContainer').mockResolvedValue(C)
  vi.spyOn(service as any,'ensureEmailThread').mockResolvedValue({id:'fixture-thread'})
  persist=vi.spyOn(service as any,'upsertEmailMessage').mockResolvedValue('fixture-mail')
  vi.spyOn(emailMessageSync,'addSyncedMessageContainers').mockResolvedValue(undefined)
  vi.spyOn(service as any,'syncEmailAttachments').mockResolvedValue(undefined)
  vi.spyOn(service as any,'dispatchMailArrivals').mockResolvedValue(undefined)
})
afterEach(async()=>{await state.db.destroy();vi.useRealTimers()})

function expectMode(mode:'full'|'delta') {
  expect(state.start).toHaveBeenCalledWith(T,U,A,'mail',mode,expect.any(Object))
  expect(state.updateCursor).toHaveBeenCalledWith(expect.objectContaining({id:A,tenant_id:T}),'mail',expect.any(Object),mode)
}

describe('IMAP first import through the canonical sync path',()=>{
  it('does not anchor a historical connection and imports past its stale future anchor in the visible default window',async()=>{
    expect(await service.anchorImapFutureSync(T,U,account(),{rangeMode:'months'}))
      .toEqual({success:true,folders_anchored:0})
    expect(state.secret).not.toHaveBeenCalled()
    const result=await service.syncImapMail(T,U,account(),{resumeMode:'continue'})
    expect(result).toMatchObject({success:true,created:1,synced_count:1})
    expectMode('full')
    expect(state.profile).toHaveBeenCalledWith(T,U,'imap')
    const input=state.fetch.mock.calls[0]![0]
    expect(input.rangeMode).toBe('months')
    expect(input.since).toBeInstanceOf(Date)
    expect(input.since.toISOString().slice(0,10)).toBe('2026-04-25')
    expect(input.cursorByFolder.get('INBOX')).toEqual({uidvalidity:'1',lastUid:null})
    expect(persist).toHaveBeenCalledWith(expect.objectContaining({tenantId:T,userId:U,sourceAccountId:A}))
    expect(state.item).toHaveBeenCalledWith('fixture-run','email_message','message-id:fixture@example.test','upsert')
  })

  it('imports pre-cutoff mail inside six months and still rejects mail outside the chosen range',async()=>{
    state.sourceDate='2026-06-15T12:00:00Z'
    let result=await service.syncImapMail(T,U,account(),{rangeMode:'months',monthsBack:6,resumeMode:'restart'})
    expect(result).toMatchObject({success:true,created:1,skipped:0})
    expect(persist).toHaveBeenCalledWith(expect.objectContaining({receivedAt:new Date(state.sourceDate)}))
    persist.mockClear()
    state.sourceDate='2026-03-15T12:00:00Z'
    result=await service.syncImapMail(T,U,account(),{rangeMode:'months',monthsBack:6,resumeMode:'restart'})
    expect(result).toMatchObject({success:true,created:0,skipped:1})
    expect(persist).not.toHaveBeenCalled()
  })

  it('syncs an older mailbox whose row never carried the mail product',async()=>{
    const result=await service.syncImapMail(T,U,{...account(),enabled_products:{mail:false,calendar:false,contacts:false}},{rangeMode:'months',monthsBack:6,resumeMode:'restart'})
    expect(result.success).toBe(true)
  })

  it('keeps an already imported account in delta mode and honors its bookmark',async()=>{
    state.importedMail=true
    const result=await service.syncImapMail(T,U,account(),{rangeMode:'months',monthsBack:6,resumeMode:'continue'})
    expect(result).toMatchObject({success:true,created:0})
    expectMode('delta')
    expect(state.fetch.mock.calls[0]![0].cursorByFolder.get('INBOX').lastUid).toBe(18726)
    expect(persist).not.toHaveBeenCalled()
  })

  it.each(['other', 'sent'])('reimports a flags-only Sent folder with an existing %s role', async (savedRole) => {
    // An opaque name ensures the provider flag is the only Sent-role evidence.
    const sentFolder = { ...folder, source_id: 'Archive-42', path: 'Archive-42', name: 'Archive-42',
      special_use: null, role: 'other', flags: ['\\Sent'] }
    const message = { ...sourceMessage, folder: sentFolder.path }
    state.importedMail = true
    state.existingMessage = { id: 'saved-mail', folder_role: savedRole, raw: message }
    const existingAccount = { ...account(), last_full_sync_at: new Date('2026-10-24T12:00:00Z'),
      capabilities: { folders: [sentFolder] } }
    state.preview.mockImplementation(async (input: any) => ({ total: 1,
      folders: input.folders.map((selected: any) => ({ folder: selected, count: 1 })) }))
    state.fetch.mockImplementation(async function* (input: any) {
      expect(input.folders).toEqual([expect.objectContaining({ path: sentFolder.path, role: 'sent' })])
      expect(input.cursorByFolder).toBeUndefined()
      input.onFolderStart?.(input.folders[0])
      try { yield message } finally { await input.onFetchPageEnd?.() }
      input.onFolderComplete?.(input.folders[0], 1)
    })
    // Keep the real message upsert and SQL conflict-update builder under test.
    persist.mockRestore()
    vi.spyOn(emailMessageSpeakerViewService, 'loadOriginals').mockResolvedValue({
      originals: [], addressRoles: new Map(),
    })
    vi.spyOn(emailMessageSpeakerViewService, 'project').mockResolvedValue({
      view_text: 'TEST fixture', view_hash: 'a'.repeat(64), segments_hash: 'b'.repeat(64),
      segments_version: 2, source_kind: 'text', segments: [],
    } as never)
    vi.spyOn(emailThreadingService, 'refreshThreadState').mockResolvedValue(undefined)

    const result = await service.syncImapMail(T, U, existingAccount, {
      rangeMode: 'months', monthsBack: 6, resumeMode: 'restart',
    })
    expect(result).toMatchObject({ success: true, created: 0, updated: savedRole === 'other' ? 1 : 0,
      skipped: savedRole === 'other' ? 0 : 1, errors: [] })
    const writes = state.statements.filter(query => query.sql.startsWith('with "incoming_mail_raw"'))
    if (savedRole === 'sent') {
      expect(writes).toHaveLength(0)
      return
    }
    expect(writes).toHaveLength(1)
    const write = writes[0]!
    expect(write.sql).toContain('on conflict ("tenant_id", "user_id", "source_provider", "source_account_id", "source_object_id") do update set')
    const update = write.sql.split(' do update set ')[1]!
    const roleParameter = update.match(/"folder_role" = \$(\d+)/)
    expect(roleParameter).not.toBeNull()
    expect(write.parameters[Number(roleParameter![1]) - 1]).toBe('sent')
    expect(emailMessageSync.addSyncedMessageContainers).toHaveBeenCalledWith(T, U, 'saved-mail', [C])
    expect(state.item).toHaveBeenCalledWith('fixture-run', 'email_message', 'message-id:fixture@example.test', 'upsert')
  })

  it('preserves a confirmed partial walk rather than restarting its first import',async()=>{
    state.cursor={uidvalidity:'1',last_uid:17000,last_seen_internaldate:new Date('2026-10-23T12:00:00Z')}
    const result=await service.syncImapMail(T,U,account(),{rangeMode:'months',monthsBack:6,resumeMode:'continue'})
    expect(result).toMatchObject({success:true,created:1})
    expectMode('full')
    expect(state.fetch.mock.calls[0]![0].cursorByFolder.get('INBOX').lastUid).toBe(17000)
  })

  it('honors an explicit all-history choice instead of replacing it with the profile default',async()=>{
    const result=await service.syncImapMail(T,U,account(),{rangeMode:'all',resumeMode:'continue'})
    expect(result).toMatchObject({success:true,created:1})
    expectMode('full')
    expect(state.fetch.mock.calls[0]![0].since).toBeNull()
    expect(state.profile).not.toHaveBeenCalled()
  })

  it('preserves an explicit future-only choice and never starts historical import for it',async()=>{
    const result=await service.syncImapMail(T,U,account(),{rangeMode:'future',resumeMode:'continue'})
    expect(result).toMatchObject({success:true,created:0})
    expectMode('delta')
    expect(state.snapshots).toHaveBeenCalledTimes(1)
    expect(state.fetch.mock.calls[0]![0]).toMatchObject({rangeMode:'future',since:null})
    expect(persist).not.toHaveBeenCalled()
  })

  it('does not bootstrap an empty account again after its successful full run',async()=>{
    const existing=account();existing.last_full_sync_at=new Date('2026-10-24T12:00:00Z')
    await service.syncImapMail(T,U,existing,{rangeMode:'months',resumeMode:'continue'})
    expectMode('delta')
    expect(state.statements.some(query=>query.sql.startsWith('select "id" from "email_message"'))).toBe(false)
    expect(state.fetch.mock.calls[0]![0].cursorByFolder.get('INBOX').lastUid).toBe(18726)
  })
})


describe('IMAP additive timing counters', () => {
  function assertTimings(counters: Record<string, any>) {
    expect(Object.keys(counters.imap_phase_ms)).toEqual([...IMAP_SYNC_PHASES])
    expect(Object.keys(counters.imap_phase_messages)).toEqual([...IMAP_SYNC_PHASES])
    for (const phase of IMAP_SYNC_PHASES) {
      expect(Number.isFinite(counters.imap_phase_ms[phase])).toBe(true)
      expect(counters.imap_phase_ms[phase]).toBeGreaterThanOrEqual(0)
      expect(Number.isInteger(counters.imap_phase_messages[phase])).toBe(true)
    }
    const { imap_phase_ms, imap_phase_messages, imap_elapsed_ms, imap_unattributed_ms, ...existing } = counters
    return existing
  }

  it('keeps every existing terminal counter and passes the same collector to the producer', async () => {
    const result = await service.syncImapMail(T, U, account(), { rangeMode: 'all' })
    expect(result).toEqual({ success: true, synced_count: 1, created: 1, updated: 0, deleted: 0, skipped: 0, errors: [] })
    const counters = state.complete.mock.calls.at(-1)![2]
    expect(assertTimings(counters)).toEqual({
      fetched: 1, upserted: 1, deleted: 0, skipped: 0, errors: 0,
      expected_total: 1, limit_reached: false, requested_max_results: null,
      current_folder: null, completed_folders: ['INBOX'], folder_totals: { INBOX: 1 },
      folder_progress: { INBOX: 1 }, folder_roles: { INBOX: 'inbox' }, progress_percent: 100, resumable: true,
    })
    expect(state.fetch.mock.calls[0]![0].timings).toBeDefined()
    expect(persist.mock.calls[0]![0].raw).toEqual(sourceMessage)
    expect(persist.mock.calls[0]![0].raw).not.toHaveProperty('timings')
    for (const call of state.progress.mock.calls) assertTimings(call[1])
  })

  it('keeps partial failure/cursor counters while saving the accumulated phase observations', async () => {
    const error = new Error('fixture transport ended')
    state.fetch.mockImplementation(async function* (input: any) {
      input.onFolderStart?.(folder)
      try {
        yield sourceMessage
        throw error
      } finally { await input.onFetchPageEnd?.() }
    })
    const result = await service.syncImapMail(T, U, account(), { rangeMode: 'all' })
    expect(result).toMatchObject({ success: false, created: 1, errors: [error.message] })
    const counters = state.complete.mock.calls.at(-1)![2]
    expect(assertTimings(counters)).toEqual({
      fetched: 1, upserted: 1, deleted: 0, skipped: 0, errors: 1, expected_total: 1,
      current_folder: 'INBOX', completed_folders: [], folder_totals: { INBOX: 1 },
      folder_progress: { INBOX: 1 }, folder_roles: { INBOX: 'inbox' }, progress_percent: 100, resumable: true,
    })
    expect(counters.imap_phase_messages).toMatchObject({ upsert: 1, normalise_attachments: 1, per_message_jobs: 1, waits: 1 })
    expect(state.statements.some(query => query.sql.includes('update "external_container_state"'))).toBe(true)
  })

  it('leaves the UID checkpoint untouched if the page audit cannot be saved', async () => {
    state.flushItems.mockRejectedValueOnce(new Error('fixture audit and retention failed'))

    const result = await service.syncImapMail(T, U, account(), { rangeMode: 'all' })

    expect(result).toMatchObject({ success: false, created: 1, errors: ['fixture audit and retention failed'] })
    expect(state.item).toHaveBeenCalledWith('fixture-run', 'email_message', 'message-id:fixture@example.test', 'upsert')
    expect(state.statements.some(query => query.sql.includes('update "external_container_state"'))).toBe(false)
    expect(state.updateCursor).not.toHaveBeenCalled()
    expect(state.complete).toHaveBeenCalledWith('fixture-run', 'partial', expect.any(Object), expect.any(Object))
  })
})
