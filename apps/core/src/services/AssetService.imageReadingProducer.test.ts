import { getProviderBudgetSource, withProviderBudgetSource } from '../ai-runtime/usage/budget/ProviderBudgetSourceContext'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Database } from '../config/database'

const ports = vi.hoisted(() => ({ notify: vi.fn(), readiness: vi.fn(), extract: vi.fn(), lookup: vi.fn() }))
vi.mock('../ai-employees/canonical/tools/executor/sourceDetailTools', () => ({ executeCanonicalAgentSourceDetailTool: ports.lookup }))
vi.mock('../config/env', async () => ({ ...await import('../config/env-loader'), env: {} }))
vi.mock('../lib/auth', () => ({ getSupabaseServiceClient: () => ({ storage: { from: () => ({ download: async () => ({ data: { arrayBuffer: async () => new ArrayBuffer(4) }, error: null }) }) } }) }))
vi.mock('./chat/ChatTurnLifecycleService', () => ({ ChatTurnLifecycleService: class { notifyAssetReadingReady = ports.notify } }))
vi.mock('./prepared-work/PreparedAssetReadinessService', async (original) => ({
  ...await original<typeof import('./prepared-work/PreparedAssetReadinessService')>(),
  PreparedAssetReadinessService: class { resolve = ports.readiness },
}))
vi.mock('./assetTextExtraction', async (original) => ({ ...await original<typeof import('./assetTextExtraction')>(), extractTextFromBytes: ports.extract }))
vi.mock('./document-ocr/imagePageRead', () => ({ documentImageReader: () => vi.fn() }))
vi.mock('./prepared-work/PreparedRetrievalPipelineService', () => ({ ensurePreparedRetrievalArrival: vi.fn().mockResolvedValue(undefined) }))
vi.mock('./prepared-metadata', () => ({ preparedObjectRegistrationService: { registerAssetById: vi.fn().mockResolvedValue(undefined) } }))

import { shouldRunOcrForCurrentText } from './assetTextExtraction'
import { AssetService } from './AssetService'

const TENANT = '00000000-0000-4000-8000-0000000000a1'
const OTHER_TENANT = '00000000-0000-4000-8000-0000000000a2'
const OWNER = '00000000-0000-4000-8000-0000000000a3'
const ADMIN = '00000000-0000-4000-8000-0000000000a4'
const JOB = '00000000-0000-4000-8000-0000000000a5'
const ASSET = '00000000-0000-4000-8000-0000000000a6'
const VERSION = '00000000-0000-4000-8000-0000000000a7'
const READING = { tenantId: TENANT, assetId: ASSET, assetVersionId: VERSION, jobId: JOB }

/** Real Kysely transactions and compiled tenant/owner filters, with no network or persistence. */
function fixture() {
  const queries: CompiledQuery[] = [], events: string[] = []
  const state = { payload: {} as Record<string, unknown>, jobType: 'ocr', status: 'running', lastError: null as unknown, returnUpdated: true,
    noAi: false, capture: null as string | null, canonicalDual: false, auditCount: 0, coverage: null as string | null, noJobs: false, mail: false, allowed: false }
  const job = () => ({ id: JOB, tenant_id: TENANT, asset_id: ASSET, asset_version_id: VERSION,
    prepared_job_id: null, payload: state.payload, job_type: state.jobType, status: state.status, attempts: 1,
    max_attempts: 5, last_error: state.lastError, locked_by: 'worker', owner_id: OWNER })
  const driver = new DummyDriver()
  driver.beginTransaction = async () => { events.push('begin') }
  driver.commitTransaction = async () => { events.push('commit') }
  driver.rollbackTransaction = async () => { events.push('rollback') }
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    queries.push(query)
    const text = query.sql.toLowerCase(), p = query.parameters
    if (text.includes('from "asset_processing_jobs" as "job"')) {
      const visible = p.includes(JOB) && p.includes(TENANT) && p.includes(state.jobType) &&
        (!text.includes('"asset"."owner_id" =') || p.includes(OWNER))
      return { rows: visible ? [job()] : [] }
    }
    if (text.includes('from "asset_processing_jobs"')) return { rows: state.noJobs ? [] : [job()] }
    if (text.startsWith('update "asset_processing_jobs"')) {
      if (!state.returnUpdated) return { rows: [] }
      events.push('job_update')
      if (text.includes('"attempts" =')) { state.status = 'failed'; state.lastError = { code: 'ASSET_JOB_CANCELLED_BY_USER' } }
      return { rows: [job()] }
    }
    if (text.includes('from "asset_versions" as "version"')) return { rows: [{ id: VERSION, asset_id: ASSET,
      storage_bucket: 'synthetic', storage_path: 'synthetic/source', filename: 'fictional.png', mime: 'image/png', owner_id: OWNER, is_mail_attachment: state.mail }] }
    if (text.includes('as file_part')) return { rows: [{ allowed: state.allowed }] }
    if (text.includes('from "assets"')) return { rows: [{ work_capture_id: state.capture, processing_authorized_at: null, no_ai_usage: state.noAi }] }
    if (text.includes('from "asset_text_segment"')) return { rows: [] }
    if (text.includes('from "asset_text"')) return { rows: [{ coverage_status: state.coverage, text_plain: 'Fiktiver Text', metadata_json: { dual_reading: state.canonicalDual } }] }
    if (text.startsWith('insert into "asset_processing_jobs"') && text.includes('returning')) return { rows: [{id:JOB}] }
    if (text.startsWith('insert into "asset_audit_log"')) state.auditCount++
    return { rows: [] }
  }, streamQuery: async function* () { throw Error('No streaming in producer proof') } }) as never
  const db = new Kysely<Database>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler() } })
  const service = new AssetService(db)
  ports.notify.mockImplementation(async () => { events.push('notify') })
  return { db, service, internal: service as any, state, queries, events }
}

const readingResult = (dual = true) => ({ source: 'ocr', status: 'completed', qualityState: 'usable',
  text: 'Fiktiver vollständig gelesener Vertrag. '.repeat(8), normalizedText: 'Fiktiver Vertrag',
  charCount: 300, normalizedCharCount: 300, pageCount: 1, confidence: .96, warnings: [], errors: [],
  metadata: { dual_reading: dual, coverage_status: 'complete', covered_pages: 1 } })

beforeEach(() => { vi.clearAllMocks(); ports.readiness.mockResolvedValue({ state: 'missing' }); ports.extract.mockResolvedValue(readingResult()); ports.lookup.mockResolvedValue(JSON.stringify({asset:{id:ASSET,no_ai_usage:false}})) })

describe('AssetService image reading producer', () => {
  it('restores the original chat from the queued upload payload in an independent worker', async () => {
    const { internal, queries } = fixture()
    const source = { tenantId: TENANT, threadId: 'original' }
    await withProviderBudgetSource(source, () =>
      internal.enqueuePostUploadJobs(TENANT, ASSET, VERSION, 'image/png', 'image.png'))
    const insert = queries.find(q => q.sql.includes('insert into "asset_processing_jobs"') && q.parameters.includes('ocr'))!
    const payload = insert.parameters.find(p => p !== null && typeof p === 'object' && 'budget_source_thread_id' in p)
    expect(payload).toMatchObject({ budget_source_thread_id: 'original' })
    const seen: unknown[] = []
    vi.spyOn(internal, 'processTextExtractionJob').mockImplementation(async () => { seen.push(getProviderBudgetSource(TENANT)) })
    const job = { id: JOB, tenant_id: TENANT, asset_id: ASSET, asset_version_id: VERSION, job_type: 'ocr' }
    await withProviderBudgetSource({ tenantId: TENANT, threadId: 'reader' }, async () => {
      await internal.executeProcessingJob({ ...job, payload })
      await internal.executeProcessingJob({ ...job, payload: {} })
    })
    expect(seen).toEqual([source, { tenantId: TENANT }])
  })

  it.each(['jpeg', 'png', 'webp', 'heic'])('queues %s OCR through canonical readiness and existing conflict dedupe', async format => {
    const { internal, queries } = fixture()
    await internal.enqueuePostUploadJobs(TENANT, ASSET, VERSION, `image/${format}`, `fictional.${format}`)
    expect(ports.readiness).toHaveBeenCalledWith(expect.objectContaining({ tenantId: TENANT, assetId: ASSET, assetVersionId: VERSION, requirement: 'ocr' }))
    const inserts = queries.filter(q => q.sql.includes('insert into "asset_processing_jobs"'))
    expect(inserts.some(q => q.parameters.includes('ocr'))).toBe(true)
    expect(inserts.some(q => q.parameters.includes('text_extract'))).toBe(false)
    expect(inserts.every(q => q.parameters.includes(TENANT) && q.parameters.includes(ASSET) && q.parameters.includes(VERSION) && q.sql.includes('on conflict do nothing'))).toBe(true)
    expect(ports.notify).not.toHaveBeenCalled()
  })

  it.each(['ready_reusable', 'in_progress', 'blocked_unsupported'])('does not enqueue another OCR job when readiness is %s', async state => {
    ports.readiness.mockResolvedValue({ state })
    const { internal, queries } = fixture()
    await internal.enqueuePostUploadJobs(TENANT, ASSET, VERSION, 'image/png', 'fictional.png')
    expect(queries.some(q => q.sql.includes('insert into "asset_processing_jobs"') && q.parameters.includes('ocr'))).toBe(false)
  })

  it('does not bypass a no-AI work-capture gate or send unsupported images into OCR', async () => {
    const { internal, state, queries } = fixture(); state.capture = 'capture'; state.noAi = true
    await internal.enqueuePostUploadJobs(TENANT, ASSET, VERSION, 'image/png', 'fictional.png')
    expect(queries.some(q => q.sql.includes('insert into "asset_processing_jobs"'))).toBe(false)
    expect(ports.readiness).not.toHaveBeenCalled()
    state.capture = null; state.noAi = false
    await internal.enqueuePostUploadJobs(TENANT, ASSET, VERSION, 'image/gif', 'fictional.gif')
    expect(queries.some(q => q.sql.includes('insert into "asset_processing_jobs"') && q.parameters.includes('ocr'))).toBe(false)
    expect(ports.readiness).not.toHaveBeenCalled()
  })

  function extractionFixture() {
    const f = fixture()
    vi.spyOn(f.internal, 'assertAssetPreparationAllowed').mockResolvedValue(undefined)
    vi.spyOn(f.internal, 'loadCanonicalAssetText').mockResolvedValue(null)
    vi.spyOn(f.internal, 'recordTextExtractionAttempt').mockResolvedValue(undefined)
    vi.spyOn(f.internal, 'promoteAssetText').mockImplementation(async () => { f.events.push('promote') })
    vi.spyOn(f.internal, 'insertAuditLog').mockResolvedValue(undefined)
    vi.spyOn(f.internal, 'queueAssetKnowledgeRefresh').mockImplementation(() => {})
    return f
  }

  it('notifies with exact canonical references only after dual-reading promotion commits', async () => {
    const f = extractionFixture()
    await f.internal.processTextExtractionJob(JOB, 'ocr', VERSION, {}, 'worker')
    expect(ports.notify).toHaveBeenCalledTimes(1); expect(ports.notify).toHaveBeenCalledWith(READING)
    expect(f.events).toEqual(['begin', 'promote', 'commit', 'notify'])
  })

  it('keeps the Tesseract text of a mail picture and lets only the image model wait for an admitted mail', async () => {
    const f = extractionFixture(); f.state.mail = true
    ports.extract.mockResolvedValue({ ...readingResult(false), metadata: { coverage_status: 'partial', covered_pages: 1 } })
    await expect(f.internal.processTextExtractionJob(JOB, 'ocr', VERSION, {}, 'worker')).rejects.toMatchObject({ code: 'MAIL_NOT_ADMITTED' })
    expect(ports.extract.mock.calls[0][0].imageModelCutoff).toMatchObject({ skipped: true, reason: 'mail_not_admitted' })
    expect(f.events).toEqual(['begin', 'promote', 'commit'])
  })

  it.each([['an admitted mail', {}, true], ['a read that somebody asked for', { requested_by_chat_read: 'read' }, false]] as const)(
    'reads the picture completely for %s', async (_name, payload, allowed) => {
      const f = extractionFixture(); f.state.mail = true; f.state.allowed = allowed
      await f.internal.processTextExtractionJob(JOB, 'ocr', VERSION, payload, 'worker')
      expect(ports.extract.mock.calls[0][0].imageModelCutoff).toBeUndefined()
    })

  it('promotes the complete exact-version chat reuse marker atomically with the reading', async () => {
    const f = extractionFixture()
    await f.internal.processTextExtractionJob(JOB, 'ocr', VERSION, { requested_by_chat_read:'chat-read' }, 'worker')
    expect(f.internal.promoteAssetText).toHaveBeenCalledWith(VERSION,
      expect.objectContaining({metadata:expect.objectContaining({chat_read_completed:{read_id:'chat-read'}})}), expect.anything())
    expect(f.events).toEqual(['begin','promote','commit','notify'])
  })

  it('marks a full final page checkpoint before promotion, while partial checkpoints stay unmarked', async () => {
    const f = extractionFixture()
    ports.extract.mockImplementation(async (input) => {
      const partial=readingResult();partial.metadata.coverage_status='partial'
      await input.onOcrProgress(partial)
      const complete=readingResult();await input.onOcrProgress(complete)
      return complete
    })
    await f.internal.processTextExtractionJob(JOB,'ocr',VERSION,{requested_by_chat_read:'checkpoint-read'},'worker')
    const calls=f.internal.promoteAssetText.mock.calls
    expect(calls[0][1].metadata.chat_read_completed).toBeUndefined()
    expect(calls[1][1].metadata.chat_read_completed).toEqual({read_id:'checkpoint-read'})
    expect(calls.at(-1)[1].metadata.chat_read_completed).toEqual({read_id:'checkpoint-read'})
  })

  it('does not notify after promotion rollback or ordinary single-reading text', async () => {
    const f = extractionFixture()
    f.internal.promoteAssetText.mockRejectedValueOnce(Error('synthetic promotion failure'))
    await expect(f.internal.processTextExtractionJob(JOB, 'ocr', VERSION, {}, 'worker')).rejects.toThrow('synthetic promotion failure')
    expect(f.events).toEqual(['begin', 'rollback']); expect(ports.notify).not.toHaveBeenCalled()
    ports.extract.mockResolvedValue(readingResult(false))
    await f.internal.processTextExtractionJob(JOB, 'ocr', VERSION, {}, 'worker')
    expect(ports.notify).not.toHaveBeenCalled()
  })

  it.each([false, true])('retry skip wakes only actual canonical dual_reading=%s', async dual => {
    const f = extractionFixture(); f.state.canonicalDual = dual
    f.internal.loadCanonicalAssetText.mockResolvedValue({ textSource: 'ocr', textPlain: 'Bereits lesbarer Vertrag. '.repeat(10), coverageStatus: 'complete' })
    await f.internal.processTextExtractionJob(JOB, 'ocr', VERSION, {}, 'worker')
    expect(ports.extract).not.toHaveBeenCalled()
    expect(ports.notify).toHaveBeenCalledTimes(dual ? 1 : 0)
    if (dual) { expect(ports.notify).toHaveBeenCalledWith(READING); expect(f.events).toEqual(['begin', 'commit', 'notify']) }
  })

  it.each([['ocr', 1, true, false], ['ocr', 5, true, true], ['ocr', 5, false, false], ['image_transform', 5, true, false], ['text_extract', 5, true, false]] as const)(
    'terminal failure notification: %s attempts=%s updated=%s expected=%s', async (jobType, attempts, updated, expected) => {
      const f = fixture(); f.state.jobType = jobType; f.state.returnUpdated = updated
      vi.spyOn(f.internal, 'finalizeAssetVersionStatus').mockResolvedValue(undefined)
      await f.internal.markProcessingJobFailure({ id: 'requested-job', asset_version_id: 'requested-version', attempts, max_attempts: 5, locked_by: 'worker', job_type: jobType }, Error('synthetic failure'))
      expect(ports.notify).toHaveBeenCalledTimes(expected ? 1 : 0)
      if (expected) { expect(ports.notify).toHaveBeenCalledWith(READING); expect(f.events).toEqual(['job_update', 'notify']) }
    })

  it.each([['IMAGE_READING_INVALID', 'provider'], ['PDF_PASSWORD_REQUIRED', 'source'], ['SOMETHING_NEW', 'unknown']])(
    'stores the cause %s of a failed reading, never the words of the error', async (code, group) => {
      const f = fixture()
      vi.spyOn(f.internal, 'finalizeAssetVersionStatus').mockResolvedValue(undefined)
      await f.internal.markProcessingJobFailure({ id: JOB, asset_version_id: VERSION, attempts: 1, max_attempts: 5, locked_by: 'worker', job_type: 'ocr' },
        Object.assign(new Error('private words'), { code }))
      const stored = JSON.stringify(f.queries.map(query => query.parameters))
      expect(stored).toContain(group === 'unknown' ? 'UNKNOWN' : code)
      expect(stored).toContain(group)
      expect(stored).not.toContain('private words')
      expect(stored).not.toContain('SOMETHING_NEW')
    })

  it.each([false, true])('owner/admin OCR cancellation notifies after commit, including repeat; admin=%s', async admin => {
    const f = fixture()
    const input = { tenantId: TENANT, jobId: JOB, actorId: admin ? ADMIN : OWNER, allowTenantAdmin: admin }
    await expect(f.service.cancelTextExtractionJob(input)).resolves.toEqual({ status: 'cancelled' })
    expect(f.events).toEqual(['begin', 'job_update', 'commit', 'notify'])
    await expect(f.service.cancelTextExtractionJob(input)).resolves.toEqual({ status: 'already_cancelled' })
    expect(ports.notify).toHaveBeenCalledTimes(2); expect(ports.notify).toHaveBeenLastCalledWith(READING)
    expect(f.state.auditCount).toBe(1)
  })

  it.each([[OTHER_TENANT, OWNER, false], [TENANT, ADMIN, false], [OTHER_TENANT, ADMIN, true]] as const)(
    'denies cancellation tenant=%s actor=%s admin=%s without a wake', async (tenantId, actorId, allowTenantAdmin) => {
      const f = fixture()
      await expect(f.service.cancelTextExtractionJob({ tenantId, jobId: JOB, actorId, allowTenantAdmin })).resolves.toEqual({ status: 'not_found' })
      expect(f.events).toEqual(['begin', 'commit']); expect(ports.notify).not.toHaveBeenCalled()
    })

  it.each(['text_extract', 'image_transform'])('does not wake image reading for %s cancellation', async type => {
    const f = fixture(); f.state.jobType = type
    await f.service.cancelTextExtractionJob({ tenantId: TENANT, jobId: JOB, actorId: OWNER, allowTenantAdmin: false })
    expect(ports.notify).not.toHaveBeenCalled()
  })
})


describe('waiting chat immediate exact-version read', () => {
  function chatFixture() {
    const f = fixture()
    vi.spyOn(f.internal, 'assertChatFileAccess').mockResolvedValue(true)
    vi.spyOn(f.internal, 'assertAssetPreparationAllowed').mockResolvedValue(undefined)
    const process = vi.spyOn(f.service, 'processClaimedJob').mockImplementation(async () => {
      f.events.push('read_now'); f.state.coverage = 'complete'; f.state.canonicalDual = true
      return { status: 'completed', asset_id: ASSET, asset_version_id: VERSION }
    })
    const input = { tenantId:TENANT,userId:OWNER,assetId:ASSET,assetVersionId:VERSION,signal:new AbortController().signal }
    return { ...f, process, input }
  }
  it.each(['pending', 'failed'])('keeps the first chat as owner of %s OCR even when another runs it', async status => {
    const f = chatFixture()
    f.state.status = status
    f.state.payload = { budget_source_thread_id: 'original' }
    await withProviderBudgetSource({ tenantId: TENANT, threadId: 'reader', messageId: 'other', runId: 'later' },
      () => f.service.readAssetNowForChat(f.input))
    const update = f.queries.find(q => q.sql.startsWith('update "asset_processing_jobs"'))!
    const payload = update.parameters.find(p => p !== null && typeof p === 'object' && 'force_ocr' in p)
    expect(payload).toEqual({ budget_source_thread_id: 'original', force_ocr: true, requested_by_chat_read: expect.any(String) })
  })
  it('executes pending OCR directly after committed claim, returns canonical text and reuses it next time', async () => {
    const f = chatFixture(); f.state.status = 'pending'
    const reading = await f.service.readAssetNowForChat(f.input)
    expect(f.events).toEqual(['begin','job_update','commit','read_now'])
    expect(f.process).toHaveBeenCalledWith(expect.objectContaining({jobId:JOB,tenantId:TENANT,workerId:expect.stringMatching(/^chat:/)}))
    expect(reading.assetVersionId).toBe(VERSION); expect(reading.text.text_plain).toBe('Fiktiver Text')
    await f.service.readAssetNowForChat(f.input)
    expect(f.process).toHaveBeenCalledTimes(1)
  })
  it('creates only a running durable attempt when no queue job exists, then executes it directly', async () => {
    const f = chatFixture(); f.state.noJobs = true
    await f.service.readAssetNowForChat(f.input)
    const q=f.queries.find(q=>q.sql.startsWith('insert into "asset_processing_jobs"'))!
    expect(q.parameters).toContain('running'); expect(q.parameters).toContain('ocr')
    expect(q.parameters).not.toContain('pending'); expect(f.process).toHaveBeenCalledTimes(1)
  })
  afterEach(() => vi.useRealTimers())
  it('waits for an existing exact-version OCR, then returns canonical text without a second read', async () => {
    vi.useFakeTimers()
    const f=chatFixture();f.state.status='running'
    let settled=false
    const reading=f.service.readAssetNowForChat(f.input).then(result => { settled=true; return result })
    await vi.advanceTimersByTimeAsync(500)
    expect(settled).toBe(false)
    f.state.status='completed';f.state.coverage='complete';f.state.canonicalDual=true
    await vi.advanceTimersByTimeAsync(500)
    await expect(reading).resolves.toMatchObject({assetId:ASSET,assetVersionId:VERSION,text:{text_plain:'Fiktiver Text'}})
    expect(f.process).not.toHaveBeenCalled()
    expect(f.queries.some(q=>/^(insert into|update) "asset_processing_jobs"/.test(q.sql))).toBe(false)
    const waits=f.queries.filter(q=>q.sql.startsWith('select "status", "last_error"'))
    expect(waits.length).toBeGreaterThan(0)
    expect(waits.every(q=>[TENANT,ASSET,VERSION,'ocr',JOB].every(value=>q.parameters.includes(value)))).toBe(true)
  })
  it.each(['failed','dead_letter'])('propagates existing producer %s without reading again', async status => {
    vi.useFakeTimers()
    const f=chatFixture();const reading=f.service.readAssetNowForChat(f.input)
    const rejected=expect(reading).rejects.toMatchObject({code:'FAILED'})
    await vi.advanceTimersByTimeAsync(500)
    f.state.status=status
    await vi.advanceTimersByTimeAsync(500)
    await rejected;expect(f.process).not.toHaveBeenCalled()
  })
  it('preserves abort while waiting without cancelling or replacing the producer', async () => {
    vi.useFakeTimers()
    const f=chatFixture(),controller=new AbortController()
    const rejected=expect(f.service.readAssetNowForChat({...f.input,signal:controller.signal})).rejects.toMatchObject({code:'ABORTED'})
    await vi.advanceTimersByTimeAsync(500);controller.abort()
    await vi.advanceTimersByTimeAsync(0);await rejected
    expect(f.process).not.toHaveBeenCalled()
    expect(f.queries.some(q=>/^(insert into|update) "asset_processing_jobs"/.test(q.sql))).toBe(false)
  })
  it('rechecks access and canonical completeness after the existing OCR ends', async () => {
    vi.useFakeTimers()
    const f=chatFixture();const rejected=expect(f.service.readAssetNowForChat(f.input)).rejects.toMatchObject({code:'CHAT_PERMISSION_DENIED'})
    await vi.advanceTimersByTimeAsync(500)
    f.state.status='completed';f.state.coverage='complete';f.state.canonicalDual=true
    ports.lookup.mockResolvedValue('null')
    await vi.advanceTimersByTimeAsync(500);await rejected
    const incomplete=chatFixture();ports.lookup.mockResolvedValue(JSON.stringify({asset:{id:ASSET,no_ai_usage:false}}))
    const incompleteRejected=expect(incomplete.service.readAssetNowForChat(incomplete.input)).rejects.toMatchObject({code:'FAILED'})
    await vi.advanceTimersByTimeAsync(500);incomplete.state.status='completed'
    await vi.advanceTimersByTimeAsync(500);await incompleteRejected
    expect(f.process).not.toHaveBeenCalled();expect(incomplete.process).not.toHaveBeenCalled()
  })
  it('preserves an owner cancellation while waiting even if a partial reading exists', async () => {
    vi.useFakeTimers()
    const f=chatFixture();const rejected=expect(f.service.readAssetNowForChat(f.input)).rejects.toMatchObject({code:'CANCELLED'})
    await vi.advanceTimersByTimeAsync(500)
    f.state.status='failed';f.state.lastError={code:'ASSET_JOB_CANCELLED_BY_USER'}
    await vi.advanceTimersByTimeAsync(500);await rejected
    expect(f.process).not.toHaveBeenCalled()
  })
  it('keeps an already exhausted producer as an error', async () => {
    const f=chatFixture();f.state.status='dead_letter'
    await expect(f.service.readAssetNowForChat(f.input)).rejects.toMatchObject({code:'FAILED'})
    expect(f.process).not.toHaveBeenCalled()
  })
  it('respects explicit owner cancellation and does not admit a job after access denial or abort', async () => {
    const f=chatFixture();f.state.lastError={code:'ASSET_JOB_CANCELLED_BY_USER'}
    await expect(f.service.readAssetNowForChat(f.input)).rejects.toMatchObject({code:'CANCELLED'})
    expect(f.process).not.toHaveBeenCalled()
    const denied=chatFixture();ports.lookup.mockResolvedValue('null')
    await expect(denied.service.readAssetNowForChat(denied.input)).rejects.toMatchObject({code:'CHAT_PERMISSION_DENIED'})
    expect(denied.queries).toHaveLength(0)
    const aborted=chatFixture();const controller=new AbortController();controller.abort()
    await expect(aborted.service.readAssetNowForChat({...aborted.input,signal:controller.signal})).rejects.toThrow('aborted')
    expect(aborted.queries).toHaveLength(0)
  })
  it('reuses even short fully read OCR; partial readings and explicit force remain readable', () => {
    const text={textSource:'ocr' as const,textPlain:'⟦?⟧',confidence:null,coverageStatus:'complete',readInChat:true}
    expect(shouldRunOcrForCurrentText(text)).toBe(false)
    expect(shouldRunOcrForCurrentText({...text,coverageStatus:'partial'})).toBe(true)
    expect(shouldRunOcrForCurrentText(text,{force_ocr:true})).toBe(true)
  })
})
