import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdtemp, rm, statfs, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { Job } from 'bullmq'
import { sql } from 'kysely'
import { simpleParser } from 'mailparser'
import { getDatabase } from '../config/database'
import { getSupabaseServiceClient } from '../lib/auth'
import { getHeartbeatConnectorQueue } from '../queues'
import { heartbeatJobOptions } from '../heartbeat/jobOptions'
import type { LaneExecutorJobData } from '../heartbeat/lanes/types'
import type { ConnectorFetchResult } from '../heartbeat/executors/connectorFetchExecutor'
import { integrationAccountService, type IntegrationAccountRecord } from './IntegrationAccountService'
import { externalSyncService } from './ExternalSyncService'
import { emailThreadingService } from './EmailThreadingService'
import { openOlmArchive, type OlmArchiveMessage } from './mail/import/olmToRfc822'
import { redactSensitiveText } from './logging/SensitiveLogRedaction'

const ARCHIVE_MAX_BYTES = 5_368_709_120
const BATCH_SIZE = 100

// Both branches use the same server-owned scope. The NULL branch keeps old rows
// reachable until the resumable backfill has visited them (and for missing keys).
function importRunIds(tenantId: string, userId: string, kind: 'job' | 'asset', value: string) {
  const db = getDatabase()
  const column = kind === 'job' ? sql<string>`import_job_id` : sql<string>`import_asset_id`
  const legacy = kind === 'job' ? sql<string>`request_profile ->> 'mail_import_job_id'` : sql<string>`request_profile ->> 'asset_id'`
  const hasLegacyKey = kind === 'job'
    ? sql<boolean>`request_profile ? 'mail_import_job_id'`
    : sql<boolean>`request_profile ? 'asset_id'`
  const scoped = () => db.selectFrom('sync_run').select('id')
    .where('tenant_id', '=', tenantId).where('user_id', '=', userId)
  return scoped().where(column, '=', value).unionAll(
    scoped().where(column, 'is', null).where(hasLegacyKey).where(legacy, '=', value),
  )
}
export type MailImportJobData = LaneExecutorJobData & {
  user_id: string
  mail_import: { asset_id: string; version_id: string; job_id: string }
}
type Decision = { cursor: number; message_id?: string; action: 'import' | 'duplicate' | 'failed'; reason?: string }
type ImportCounters = {
  expected_total: number
  imported: number
  skipped_duplicate: number
  duplicate_zip_entry_identical?: number
  failed: number
  failed_reasons: Record<string, number>
  skipped_duplicate_reasons: Record<string, number>
  body_preview_only: number
  xml_body_absent: number
  original_source_preserved: number
  attachments_absent_in_export: number
  cursor: number
  inflight: Decision[] | null
  account_ids: string[]
}

export class MailImportError extends Error {
  constructor(readonly code: string, readonly statusCode = 400) { super(code) }
}

/** Asset ownership is checked before privileged storage access, including on every retry. */
async function ownedAsset(tenantId: string, userId: string, assetId: string, versionId?: string) {
  const db = getDatabase()
  let query = db.selectFrom('assets as a').innerJoin('asset_versions as v', 'v.asset_id', 'a.id')
    .select(['a.id', 'a.original_filename', 'a.size_bytes', 'v.id as version_id',
      'v.storage_bucket', 'v.storage_path', 'v.size_bytes as version_size_bytes', 'v.checksum'])
    .where('a.id', '=', assetId).where('a.tenant_id', '=', tenantId).where('a.owner_id', '=', userId)
    .where('a.deleted_at', 'is', null).where('v.deleted_at', 'is', null)
    .where('v.status', 'in', ['uploaded', 'processing', 'ready'])
  query = versionId ? query.where('v.id', '=', versionId) : query.whereRef('v.version_number', '=', 'a.current_version')
  const asset = await query.executeTakeFirst()
  if (!asset) throw new MailImportError('MAIL_IMPORT_NOT_FOUND', 404)
  return asset
}

export async function enqueueMailImport(tenantId: string, userId: string, assetId: string) {
  const asset = await ownedAsset(tenantId, userId, assetId)
  if (!['.olm', '.pst'].includes(extname(asset.original_filename).toLowerCase())) throw new MailImportError('MAIL_IMPORT_FORMAT_UNSUPPORTED')
  const size = Number(asset.version_size_bytes ?? asset.size_bytes)
  if (!Number.isSafeInteger(size) || size <= 0) throw new MailImportError('MAIL_IMPORT_ASSET_SIZE_INVALID')
  if (size > ARCHIVE_MAX_BYTES) throw new MailImportError('MAIL_IMPORT_SIZE_EXCEEDS_5368709120_BYTES', 413)
  await getDatabase().updateTable('assets').set({ read_only: true, no_ai_usage: true })
    .where('id', '=', asset.id).where('tenant_id', '=', tenantId).where('owner_id', '=', userId).execute()
  const jobId = `mail-import-${randomUUID()}`
  const now = new Date().toISOString()
  const data: MailImportJobData = { tenant_id: tenantId, user_id: userId, lane: 'connector.fetch',
    item_id: asset.id, item_type: 'asset_processing_job', worker_id: 'manual-mail-import',
    claimed_at: now, lease_until: now, mail_import: { asset_id: asset.id, version_id: asset.version_id, job_id: jobId } }
  await getHeartbeatConnectorQueue().add('mail_import.run', data, heartbeatJobOptions({
    jobId, attempts: 3, backoff: { type: 'exponential', delay: 30_000 },
  }))
  return { id: jobId, asset_id: asset.id, status: 'queued' }
}

export async function getMailImport(tenantId: string, userId: string, id: string) {
  const job = await getHeartbeatConnectorQueue().getJob(id)
  const data = job?.data as MailImportJobData | undefined
  const runs = await getDatabase().selectFrom('sync_run').selectAll()
    .where('tenant_id', '=', tenantId).where('user_id', '=', userId).where('product', '=', 'mail')
    .where('id', 'in', importRunIds(tenantId, userId, 'job', id)).execute()
  const ownsJob = data?.tenant_id === tenantId && data?.user_id === userId && data?.mail_import?.job_id === id
  if (!ownsJob && runs.length === 0) throw new MailImportError('MAIL_IMPORT_NOT_FOUND', 404)
  const assetId = ownsJob ? data!.mail_import.asset_id : runs[0].request_profile.asset_id
  await ownedAsset(tenantId, userId, assetId)
  const items = runs.length ? await getDatabase().selectFrom('sync_item')
    .select(['source_object_id', 'action', 'error']).where('sync_run_id', 'in', runs.map(r => r.id))
    .where('action', 'in', ['skip', 'error']).orderBy('created_at', 'asc').execute() : []
  // Every duplicate/failure is reachable here; no silent sample cap or result truncation.
  return { id, asset_id: assetId, status: ownsJob ? await job!.getState() : runs[0].status,
    progress: ownsJob ? job!.progress : null, failed_reason: ownsJob ? job!.failedReason || null : null,
    runs: runs.map(r => ({ id: r.id, account_id: r.integration_account_id, status: r.status,
      counters: r.counters, error: r.error, started_at: r.started_at, finished_at: r.finished_at })), items }
}

function reasonCode(error: unknown): string {
  const code = error instanceof MailImportError ? error.code :
    (error as { code?: unknown } | null)?.code ?? (error instanceof Error ? error.message : undefined)
  if (typeof code === 'string' && /^[A-Za-z][A-Za-z0-9_]+$/.test(code)) return code
  return 'MAIL_IMPORT_MESSAGE_FAILED'
}
function failureDetail(error: unknown): string {
  const errorClass = error instanceof Error ? error.constructor.name : typeof error
  const message = error instanceof Error ? error.message : String(error)
  // Redact before truncating so an address or credential crossing the boundary cannot leak.
  const mask = (value: string) => redactSensitiveText(value)
    .replace(/[^\s<>(),;:@]+@[^\s<>(),;:@]+/gu, '[redacted-email]')
  return `${mask(errorClass)}: ${mask(message).slice(0, 200)}`
}
function normalizedMessageId(id: string | undefined): string | null {
  const value = id?.trim().replace(/^<|>$/g, '').trim().toLowerCase()
  return value ? `<${value}>` : null
}

async function downloadArchive(asset: Awaited<ReturnType<typeof ownedAsset>>, directory: string) {
  const size = Number(asset.version_size_bytes ?? asset.size_bytes)
  const space = await statfs(directory, { bigint: true })
  if (space.bavail * space.bsize < BigInt(size) * 3n) throw new MailImportError('insufficient_temp_disk')
  const signed = await getSupabaseServiceClient().storage.from(asset.storage_bucket).createSignedUrl(asset.storage_path, 600)
  if (signed.error || !signed.data?.signedUrl) throw new MailImportError('MAIL_IMPORT_ASSET_DOWNLOAD_FAILED')
  const response = await fetch(signed.data.signedUrl, { signal: AbortSignal.timeout(30 * 60_000) })
  if (!response.ok || !response.body) throw new MailImportError('MAIL_IMPORT_ASSET_DOWNLOAD_FAILED')
  let bytes = 0
  const checksum = createHash('sha256')
  const meter = new Transform({ transform(chunk, _encoding, callback) {
    bytes += chunk.length
    checksum.update(chunk)
    callback(bytes > size ? new MailImportError('MAIL_IMPORT_ASSET_SIZE_MISMATCH') : null, chunk)
  } })
  const path = join(directory, `archive${extname(asset.original_filename).toLowerCase()}`)
  await pipeline(Readable.fromWeb(response.body as any), meter, createWriteStream(path, { flags: 'wx', mode: 0o600 }))
  if ((await stat(path)).size !== size) throw new MailImportError('MAIL_IMPORT_ASSET_SIZE_MISMATCH')
  const digest = checksum.digest('hex')
  if (asset.checksum && asset.checksum !== digest) throw new MailImportError('MAIL_IMPORT_ASSET_CHECKSUM_MISMATCH')
  return path
}

/** Checkpointed decisions precede writes, so replay never relabels our own stored mail as a duplicate. */
async function processBatch(input: {
  batch: OlmArchiveMessage[]; counters: ImportCounters; tenantId: string; userId: string;
  runId: string; importId: string; accounts: Map<string, IntegrationAccountRecord>
}) {
  const { batch, counters, tenantId, userId, runId, importId, accounts } = input
  let decisions = counters.inflight
  if (!decisions) {
    const ids = new Map<number, string>()
    const errors = new Map<number, string>()
    for (const item of batch) {
      if (item.error || !item.rfc822) { errors.set(item.cursor, item.error || 'MAIL_IMPORT_MESSAGE_INVALID'); continue }
      try {
        const parsed = await simpleParser(item.rfc822, { skipHtmlToText: true, skipTextToHtml: true })
        const id = normalizedMessageId(parsed.messageId)
        if (id) ids.set(item.cursor, id)
      } catch { errors.set(item.cursor, 'MAIL_IMPORT_MIME_INVALID') }
    }
    const idValues = [...new Set(ids.values())]
    const existing = idValues.length ? await getDatabase().selectFrom('email_message as message')
      .leftJoin('email_message_raw as raw', join => join.onRef('raw.email_message_id', '=', 'message.id')
        .onRef('raw.tenant_id', '=', 'message.tenant_id'))
      .select(['message.internet_message_id', 'message.source_account_id', sql<string | null>`raw.eml_status`.as('eml_status')])
      .where('message.tenant_id', '=', tenantId).where('message.user_id', '=', userId)
      .where(sql<string>`lower(message.internet_message_id)`, 'in', idValues).execute() : []
    const seen = new Map(existing.map(row => [normalizedMessageId(row.internet_message_id ?? undefined)!, row]))
    const run = await getDatabase().selectFrom('sync_run').select('request_profile').where('id', '=', runId)
      .where('tenant_id', '=', tenantId).where('user_id', '=', userId).executeTakeFirstOrThrow()
    const receipts = await getDatabase().selectFrom('sync_item as item').innerJoin('sync_run as run', 'run.id', 'item.sync_run_id')
      .select(['item.source_object_id', 'item.action']).where('run.tenant_id', '=', tenantId)
      .where('run.user_id', '=', userId).where('run.id', '!=', runId).where('item.entity_type', '=', 'mail_import')
      .where('run.id', 'in', importRunIds(tenantId, userId, 'asset', String(run.request_profile.asset_id)))
      .where('item.source_object_id', 'in', batch.map(item => item.sourcePath)).orderBy('item.created_at', 'desc').execute()
    const latest = new Map<string, string>()
    for (const receipt of receipts) if (!latest.has(receipt.source_object_id)) latest.set(receipt.source_object_id, receipt.action)
    const skippedEarlier = idValues.length ? await getDatabase().selectFrom('sync_item')
      .select(sql<string>`error ->> 'message_id'`.as('message_id')).where('sync_run_id', '=', runId)
      .where('entity_type', '=', 'mail_import').where('action', '=', 'skip')
      .where(sql<string>`error ->> 'message_id'`, 'in', idValues).execute() : []
    const archiveSeen = new Set(skippedEarlier.map(row => row.message_id))
    const planned = new Set<string>()
    decisions = batch.map(item => {
      const id = ids.get(item.cursor)
      const identity = { cursor: item.cursor, ...(id ? { message_id: id } : {}) }
      if (errors.has(item.cursor)) return { ...identity, action: 'failed', reason: errors.get(item.cursor) }
      if (id && archiveSeen.has(id)) return { ...identity, action: 'duplicate', reason: 'same_message_id_in_archive' }
      if (id) archiveSeen.add(id)
      const account = accounts.get(item.accountAddress.toLowerCase())!
      const prior = id ? seen.get(id) : undefined
      // A failed partial write is repairable, never a successful duplicate on the next import.
      const repair = !planned.has(id || '') && prior?.source_account_id === account.id &&
        (prior.eml_status !== 'stored' || latest.get(item.sourcePath) === 'error')
      if (prior && !repair) return { ...identity, action: 'duplicate',
        reason: prior.source_account_id === account.id ? 'same_message_id_in_archive' : 'already_in_other_account' }
      if (id) {
        planned.add(id)
        seen.set(id, { internet_message_id: id, source_account_id: account.id, eml_status: 'stored' })
      }
      return { ...identity, action: 'import' }
    })
    counters.inflight = decisions
    await integrationAccountService.updateSyncRunProgress(runId, counters)
  }
  if (decisions.length !== batch.length || decisions.some((d,i) => d.cursor !== batch[i].cursor)) {
    throw new MailImportError('MAIL_IMPORT_CHECKPOINT_MISMATCH')
  }
  // Rebuild from the persisted committed counters after a crash, never from partial in-memory totals.
  const next: ImportCounters = JSON.parse(JSON.stringify(counters))
  const touchedThreadIds = new Set<string>()
  for (let i = 0; i < batch.length; i++) {
    const item = batch[i], decision = decisions[i]
    if (item.previewOnly) next.body_preview_only++
    if (item.xmlBodyAbsent) next.xml_body_absent++
    if (item.sourcePreserved) next.original_source_preserved++
    next.attachments_absent_in_export += item.attachmentsAbsentInExport
    let action: 'upsert' | 'skip' | 'error', reason = decision.reason
    let failure: { code: string; detail: string; cursor: number } | undefined
    if (decision.action === 'duplicate') {
      next.skipped_duplicate++; next.skipped_duplicate_reasons[reason!] = (next.skipped_duplicate_reasons[reason!] || 0) + 1
      action = 'skip'
    } else {
      try {
        if (decision.action === 'failed' || !item.rfc822) throw new MailImportError(reason || 'MAIL_IMPORT_MESSAGE_INVALID')
        await externalSyncService.ingestRfc822Message(tenantId, userId,
          accounts.get(item.accountAddress.toLowerCase())!, item.folder, item.rfc822, item.flags,
          { threadRefresh: 'defer', touchedThreadIds })
        next.imported++; action = 'upsert'
      } catch (error) {
        reason = reasonCode(error); next.failed++; next.failed_reasons[reason] = (next.failed_reasons[reason] || 0) + 1
        failure = { code: reason, detail: failureDetail(error), cursor: item.cursor }
        console.warn('[MailImportService] Archive message failed', JSON.stringify({ import_id: importId, ...failure }))
        action = 'error'
      }
    }
    // Replace only this run's source receipt when an interrupted batch is replayed.
    await getDatabase().deleteFrom('sync_item').where('sync_run_id', '=', runId)
      .where('entity_type', '=', 'mail_import').where('source_object_id', '=', item.sourcePath).execute()
    await integrationAccountService.logSyncItem(runId, 'mail_import', item.sourcePath, action,
      reason ? { reason, cursor: item.cursor, ...(decision.message_id ? { message_id: decision.message_id } : {}), ...failure } : null)
  }
  // Finish the same deferred refresh used by mailbox imports before committing this batch.
  // A refresh failure preserves the inflight decisions and cursor for idempotent replay.
  for (const threadId of touchedThreadIds) {
    await emailThreadingService.refreshThreadState({ tenantId, threadId })
  }
  next.cursor = batch[batch.length - 1].cursor; next.inflight = null
  await integrationAccountService.updateSyncRunProgress(runId, next)
  Object.assign(counters, next)
}

export async function executeMailImport(job: Job<MailImportJobData>): Promise<ConnectorFetchResult> {
  const { tenant_id: tenantId, user_id: userId, mail_import: request } = job.data
  if (!tenantId || !userId || request?.job_id !== job.id) throw new MailImportError('MAIL_IMPORT_JOB_SCOPE_INVALID')
  const started = Date.now()
  return getDatabase().connection().execute(async connection => {
    const key = `mail-import:${tenantId}:${userId}`
    const lock = await sql<{ acquired: boolean }>`select pg_try_advisory_lock(hashtextextended(${key}, 0)) as acquired`.execute(connection)
    if (!lock.rows[0]?.acquired) throw new MailImportError('MAIL_IMPORT_ALREADY_RUNNING')
    let directory: string | undefined, archive: Awaited<ReturnType<typeof openOlmArchive>> | undefined, runId: string | undefined
    try {
      const asset = await ownedAsset(tenantId, userId, request.asset_id, request.version_id)
      directory = await mkdtemp(join(tmpdir(), 'sara-mail-import-'))
      await job.updateProgress({ phase: 'downloading', expected_total: null })
      const path = await downloadArchive(asset, directory)
      const format = extname(asset.original_filename).toLowerCase() === '.pst' ? 'pst' : 'olm'
      archive = format === 'pst'
        ? await (await import('./mail/import/pstToRfc822')).openPstArchive(path, asset.original_filename)
        : await openOlmArchive(path)
      if (!archive.expectedTotal || !archive.accountAddresses.length) throw new MailImportError('MAIL_IMPORT_ARCHIVE_EMPTY')
      const accounts = new Map<string, IntegrationAccountRecord>()
      for (const address of archive.accountAddresses) {
        const { account } = await integrationAccountService.upsertMailImportAccount(tenantId, userId,
          { address, label: address, format, sourceAssetId: asset.id })
        accounts.set(address.toLowerCase(), account)
      }
      const previous = await getDatabase().selectFrom('sync_run').selectAll()
        .where('tenant_id', '=', tenantId).where('user_id', '=', userId)
        .where('id', 'in', importRunIds(tenantId, userId, 'job', request.job_id)).executeTakeFirst()
      if (previous && (previous.status === 'success' || previous.status === 'partial')) {
        return { success: true, messages_processed: Number(previous.counters.imported || 0), duration_ms: Date.now() - started }
      }
      runId = previous?.id ?? await integrationAccountService.startSyncRun(tenantId, userId,
        accounts.values().next().value!.id, 'mail', 'full', { runTrigger: 'manual', requestProfile: {
          mail_import_job_id: request.job_id, asset_id: asset.id, asset_version_id: asset.version_id, format,
        } })
      if (previous) await getDatabase().updateTable('sync_run').set({ status: null, finished_at: null, error: null })
        .where('id', '=', runId).where('tenant_id', '=', tenantId).where('user_id', '=', userId).execute()
      const counters: ImportCounters = previous?.counters?.expected_total !== undefined ? previous.counters as ImportCounters : {
        expected_total: archive.expectedTotal, imported: 0, skipped_duplicate: 0, failed: 0,
        failed_reasons: {}, skipped_duplicate_reasons: {}, body_preview_only: 0, xml_body_absent: 0, original_source_preserved: 0, attachments_absent_in_export: 0,
        cursor: 0, inflight: null, account_ids: [...accounts.values()].map(a => a.id),
      }
      if (counters.expected_total !== archive.expectedTotal) throw new MailImportError('MAIL_IMPORT_ARCHIVE_CHANGED')
      // ZIP entries are separate from message outcomes; retries rebuild these receipts, not add them.
      const duplicateEntries = archive.identicalDuplicateEntries || []
      await getDatabase().deleteFrom('sync_item').where('sync_run_id', '=', runId)
        .where('entity_type', '=', 'mail_import_zip_entry').execute()
      for (const [index, entry] of duplicateEntries.entries()) {
        await integrationAccountService.logSyncItem(runId, 'mail_import_zip_entry', `duplicate:${index + 1}`, 'skip', {
          reason: 'duplicate_zip_entry_identical', source_path: entry.sourcePath,
          size: entry.size, crc32: entry.crc32, retained: 'first',
        })
      }
      counters.duplicate_zip_entry_identical = duplicateEntries.length
      await integrationAccountService.updateSyncRunProgress(runId, counters)
      await job.updateProgress({ phase: 'importing', run_id: runId, counters })
      let batch: OlmArchiveMessage[] = []
      for await (const message of archive.messages(counters.cursor)) {
        batch.push(message)
        if (batch.length === BATCH_SIZE) {
          await processBatch({ batch, counters, tenantId, userId, runId, importId: request.job_id, accounts }); batch = []
          await job.updateProgress({ phase: 'importing', run_id: runId, counters })
        }
      }
      if (batch.length) await processBatch({ batch, counters, tenantId, userId, runId, importId: request.job_id, accounts })
      if (counters.imported + counters.skipped_duplicate + counters.failed !== counters.expected_total) {
        throw new MailImportError('MAIL_IMPORT_COUNT_MISMATCH')
      }
      await integrationAccountService.completeSyncRun(runId, counters.failed ? 'partial' : 'success', counters)
      await job.updateProgress({ phase: 'finished', run_id: runId, counters })
      return { success: true, messages_processed: counters.imported, duration_ms: Date.now() - started }
    } catch (error) {
      const reason = reasonCode(error)
      if (runId) {
        // Keep the latest committed counters and inflight decisions intact for the queue's retry.
        const row = await getDatabase().selectFrom('sync_run').select('counters').where('id', '=', runId).executeTakeFirst()
        await integrationAccountService.completeSyncRun(runId, 'error', row?.counters || {}, { reason })
      }
      await job.updateProgress({ phase: 'error', run_id: runId || null, failed_reasons: { [reason]: 1 } })
      throw new MailImportError(reason)
    } finally {
      try { archive?.close() } finally {
        try { if (directory) await rm(directory, { recursive: true, force: true }) }
        finally { await sql`select pg_advisory_unlock(hashtextextended(${key}, 0))`.execute(connection) }
      }
    }
  })
}
