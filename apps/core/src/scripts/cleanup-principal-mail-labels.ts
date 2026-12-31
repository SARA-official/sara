import { randomUUID } from 'node:crypto'
import { withLegacyToolNames } from '@sara/contracts'
import { sql, type Kysely, type Transaction } from 'kysely'
import type { Database } from '../config/database'

/** Exact historical output destinations, including the formerly labelled Company fields and
 * persisted report Note/Asset text. No mailbox source body, synced provider raw data or audit
 * history is rewritten. Audit revisions are the lossless original-value record. */
export const PRINCIPAL_MAIL_LABEL_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  task: ['title', 'description'],
  task_comment: ['body'],
  task_result: ['title', 'content', 'content_json', 'metadata_json'],
  initiative: ['name', 'definition'],
  task_board: ['name', 'description'],
  entity_field_definition: ['name', 'description'],
  contact: ['notes'],
  company: ['name', 'industry', 'size'],
  delivery_acceptance_decision: ['reason'],
  delivery_acceptance_evidence: ['text_value', 'revoke_reason'],
  calendar_event: ['title', 'description', 'location'],
  task_subtask: ['title', 'blocked_reason'],
  ai_chore: ['title', 'description'],
  agent_coordination_message: ['subject', 'body'],
  prepared_memory_candidate: ['memory_text'],
  prepared_object_relation_candidate: ['relation_label', 'reasoning_summary'],
  agent_subprocess_dispatch: ['objective'],
  notes: ['title', 'preview_text'],
  assets: ['title', 'description'],
  asset_text: ['text_plain', 'text_search'],
  asset_text_segment: ['text_exact', 'text_search'],
}

const INLINE_LABEL = /\[Contains content from [^\r\n]*?'s mail\] ?/g
const BLOCK_LABEL = /Contains content from [^\r\n]*?'s mail\.(?:\r?\n){2}/g
const BARE_LABEL = /^Contains content from [^\r\n]*?'s mail\.$/

/** Remove only the two historical label formats, wherever copying propagated them. */
export function stripPrincipalMailLabels(value: unknown): unknown {
  if (typeof value === 'string') {
    if (BARE_LABEL.test(value)) return ''
    return value.replace(INLINE_LABEL, '').replace(BLOCK_LABEL, '')
  }
  if (Array.isArray(value)) return value.map(stripPrincipalMailLabels)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .filter(([key, nested]) => !(key === 'principal_mail_notice' && typeof nested === 'string' && BARE_LABEL.test(nested)))
      .map(([key, nested]) => [key, stripPrincipalMailLabels(nested)]))
  }
  return value
}

export interface MailLabelCleanupOptions {
  apply: boolean
  tenantIds: string[]
  objectIds?: string[]
}

export function parseMailLabelCleanupOptions(argv: string[]): MailLabelCleanupOptions {
  const options: MailLabelCleanupOptions = { apply: false, tenantIds: [], objectIds: [] }
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (arg === '--apply') options.apply = true
    else if (arg === '--dry-run') {
      if (argv.includes('--apply')) throw new Error('Choose --apply or --dry-run')
    } else if (arg === '--tenant-id' || arg === '--object-id') {
      const value = argv[++index] ?? ''
      if (!uuid.test(value)) throw new Error('An explicit UUID scope is required')
      ;(arg === '--tenant-id' ? options.tenantIds : options.objectIds!).push(value)
    } else throw new Error('Unknown cleanup option')
  }
  if (!options.tenantIds.length) throw new Error('At least one --tenant-id is required')
  return options
}

export interface MailLabelCleanupCount {
  table: string
  column: string
  present: boolean
  matched_rows: number
  would_change_rows: number
  changed_rows: number
  remaining_rows: number
  skipped_rows: number
}

function cleanupScope(eb: any, table: string, tenantIds: string[]) {
  if (table === 'asset_text') {
    return eb.exists(eb.selectFrom('asset_versions as version')
      .innerJoin('assets as asset', 'asset.id', 'version.asset_id')
      .select('version.id')
      .whereRef('version.id', '=', 'asset_text.asset_version_id')
      .where('asset.tenant_id', 'in', tenantIds))
  }
  return eb(`${table}.tenant_id`, 'in', tenantIds)
}

async function cleanTable(
  trx: Transaction<Database>, table: string, columns: string[], options: MailLabelCleanupOptions,
  counts: MailLabelCleanupCount[], reportAssetsUnresolved: boolean
): Promise<void> {
  if (!columns.length) return
  const pk = table === 'asset_text' ? 'asset_version_id' : 'id'
  let query = (trx as any).selectFrom(table).selectAll()
    .where((eb: any) => cleanupScope(eb, table, options.tenantIds))
    .where((eb: any) => eb.or(columns.map((column) => sql<boolean>`${sql.ref(`${table}.${column}`)}::text like '%Contains content from %'`)))
    .orderBy(pk, 'asc')
  if (options.objectIds?.length) query = query.where(pk, 'in', options.objectIds)
  if (options.apply) query = query.forUpdate()
  const rows = await query.execute() as Record<string, unknown>[]
  for (const row of rows) {
    const before: Record<string, unknown> = {}
    const after: Record<string, unknown> = {}
    const skipCanonicalText = table === 'asset_text' || table === 'asset_text_segment'
      || (reportAssetsUnresolved && (table === 'notes' || table === 'assets'))
    const changesWillApply = options.apply && !skipCanonicalText
    for (const column of columns) {
      const cleaned = stripPrincipalMailLabels(row[column])
      const count = counts.find((entry) => entry.table === table && entry.column === column)!
      const carriesMarker = (value: unknown) => typeof value === 'string'
        ? value.includes('Contains content from ')
        : Boolean(value && typeof value === 'object' && JSON.stringify(value).includes('Contains content from '))
      if (carriesMarker(row[column])) count.matched_rows++
      if (JSON.stringify(cleaned) !== JSON.stringify(row[column])) {
        before[column] = row[column]
        after[column] = cleaned
        count.would_change_rows++
        if (options.apply && skipCanonicalText) count.skipped_rows++
      }
      // This is the actual persisted remainder, including every label retained by a dry run or
      // intentionally skipped immutable-report representation. Proposals are counted separately.
      if (carriesMarker(changesWillApply ? cleaned : row[column])) count.remaining_rows++
    }
    if (!Object.keys(after).length || !changesWillApply) continue
    let tenantId = row.tenant_id as string | undefined
    if (!tenantId || !options.tenantIds.includes(tenantId)) throw new Error('Cleanup tenant mismatch')
    const { auditLogService } = await import('../services/logging/AuditLogService')
    // Lossless originals are committed before the edit, in the same row-locked transaction.
    await auditLogService.logMutation(trx, {
      tenantId, traceId: randomUUID(), actorType: 'system',
      actorId: '00000000-0000-0000-0000-000000000000', source: 'cleanup-principal-mail-labels',
    }, {
      action: 'update', entityType: table, entityId: row[pk] as string,
      revisions: [{ tableName: table, recordPk: row[pk] as string, op: 'U', before, after }],
    })
    const updated = await (trx as any).updateTable(table).set(after)
      .where(pk, '=', row[pk])
      .where((eb: any) => cleanupScope(eb, table, options.tenantIds))
      .executeTakeFirst()
    if (Number(updated.numUpdatedRows) !== 1) throw new Error('Cleanup row changed concurrently')
    for (const column of Object.keys(after)) {
      counts.find((entry) => entry.table === table && entry.column === column)!.changed_rows++
    }
  }
}

export interface MailLabelReportBlobCount {
  representation: 'markdown_blob' | 'pdf_blob'
  scanned: number
  labelled: number
  unreadable: number
}

/** Report blobs are immutable Note/Asset versions. Detect them; remediation belongs to the
 * canonical Note version writer, never a patch to extracted text or object storage in place. */
async function inspectReportBlobs(trx: Transaction<Database>, options: MailLabelCleanupOptions): Promise<MailLabelReportBlobCount[]> {
  const counts: MailLabelReportBlobCount[] = [
    { representation: 'markdown_blob', scanned: 0, labelled: 0, unreadable: 0 },
    { representation: 'pdf_blob', scanned: 0, labelled: 0, unreadable: 0 },
  ]
  const versions = await sql<{ storage_bucket: string; storage_path: string; mime: string }>`
    select distinct version.storage_bucket, version.storage_path, version.mime
    from asset_versions as version
    join assets as asset on asset.id = version.asset_id
    where asset.tenant_id = any(${options.tenantIds}::uuid[])
      and version.version_number = asset.current_version
      and (${options.objectIds?.length ? options.objectIds : null}::uuid[] is null or asset.id = any(${options.objectIds ?? []}::uuid[]))
      and (
        asset.title like '%Contains content from %'
        or exists (select 1 from notes as marked where marked.tenant_id = asset.tenant_id
          and marked.current_asset_id = asset.id
          and (marked.title like '%Contains content from %' or marked.preview_text like '%Contains content from %'))
        or exists (select 1 from notes as note where note.tenant_id = asset.tenant_id
          and note.current_asset_id = asset.id
          and exists (select 1 from audit_activity as activity where activity.tenant_id = note.tenant_id
            and activity.entity_type = 'note' and activity.entity_id = note.id::text
            and activity.source = any(${withLegacyToolNames(['evidence_report_create'])}::text[])))
        or exists (select 1 from asset_sources as source where source.asset_id = asset.id
          and source.source_provider = 'sara'
          and source.source_object_id like 'evidence_report:%')
      )
  `.execute(trx)
  for (const version of versions.rows) {
    const pdf = version.mime === 'application/pdf'
    const count = counts[pdf ? 1 : 0]!
    if (!pdf && !['text/markdown', 'text/plain'].includes(version.mime)) {
      count.unreadable++
      continue
    }
    // Only the measured isolated Demo storage endpoint is eligible. Integration fixtures never
    // contact a runtime storage server; absent storage is explicit unknown, not zero labels.
    let storageUrl: URL
    try { storageUrl = new URL(process.env.SUPABASE_URL ?? '') } catch { count.unreadable++; continue }
    if (process.env.SARA_RUNTIME_ENVIRONMENT !== 'demo' || storageUrl.hostname !== '127.0.0.1' || storageUrl.port !== '55321') {
      count.unreadable++
      continue
    }
    try {
      const { getSupabaseServiceClient } = await import('../lib/auth')
      const download = await getSupabaseServiceClient().storage.from(version.storage_bucket).download(version.storage_path)
      if (download.error || !download.data) { count.unreadable++; continue }
      const bytes = Buffer.from(await download.data.arrayBuffer())
      let text: string
      if (pdf) {
        const { extractTextFromBytes } = await import('../services/assetTextExtraction')
        const extraction = await extractTextFromBytes({ bytes, mime: 'application/pdf', jobType: 'text_extract' })
        if (!['completed', 'completed_empty'].includes(extraction.status) || extraction.metadata.output_truncated === true) {
          count.unreadable++
          continue
        }
        text = extraction.text
      } else text = bytes.toString('utf8')
      count.scanned++
      if (text.includes('Contains content from ')) count.labelled++
    } catch { count.unreadable++ }
  }
  return counts
}

/** One snapshot; apply locks each matching row. A retry finds no labels and adds no revisions. */
export async function cleanupPrincipalMailLabels(
  db: Kysely<Database>, options: MailLabelCleanupOptions
): Promise<{ mode: 'dry-run' | 'apply'; counts: MailLabelCleanupCount[]; report_blobs: MailLabelReportBlobCount[]; partial: boolean }> {
  if (!options.tenantIds.length) throw new Error('Explicit tenant scope is required')
  // Without an explicit tenant session an ordinary RLS role can see zero rows. Require the same
  // existing trusted operator class as other cross-record backfills instead of reporting false zero.
  const role = await sql<{ trusted: boolean }>`select (rolsuper or rolbypassrls) as trusted
    from pg_catalog.pg_roles where rolname = current_user`.execute(db)
  if (role.rows[0]?.trusted !== true) throw new Error('Trusted cleanup database operator required')
  return db.transaction().setIsolationLevel('repeatable read').execute(async (trx) => {
    if (!options.apply) await sql`set transaction read only`.execute(trx)
    await sql`set local lock_timeout = '2s'`.execute(trx)
    const schema = await sql<{ table_name: string; column_name: string }>`
      select table_name, column_name from information_schema.columns where table_schema = 'public'
        and table_name = any(${Object.keys(PRINCIPAL_MAIL_LABEL_COLUMNS)}::text[])
    `.execute(trx)
    const present = new Set(schema.rows.map((row) => `${row.table_name}.${row.column_name}`))
    const counts: MailLabelCleanupCount[] = []
    const report_blobs = await inspectReportBlobs(trx, options)
    const reportAssetsUnresolved = report_blobs.some((count) => count.labelled > 0 || count.unreadable > 0)
    for (const [table, columns] of Object.entries(PRINCIPAL_MAIL_LABEL_COLUMNS)) {
      for (const column of columns) counts.push({ table, column, present: present.has(`${table}.${column}`), matched_rows: 0, would_change_rows: 0, changed_rows: 0, remaining_rows: 0, skipped_rows: 0 })
      await cleanTable(trx, table, columns.filter((column) => present.has(`${table}.${column}`)), options, counts, reportAssetsUnresolved)
    }
    return {
      mode: options.apply ? 'apply' : 'dry-run', counts, report_blobs,
      partial: counts.some((count) => count.skipped_rows > 0 || (options.apply && count.remaining_rows > 0)
        || ((count.table === 'asset_text' || count.table === 'asset_text_segment') && count.would_change_rows > 0))
        || report_blobs.some((count) => count.labelled > 0 || count.unreadable > 0),
    }
  })
}

async function main(): Promise<void> {
  const options = parseMailLabelCleanupOptions(process.argv.slice(2))
  if (process.env.SARA_INTEGRATION_TESTS === '1') {
    const { assertSafeIntegrationDatabase, verifyIntegrationDatabaseIdentity } = await import('../../../../scripts/validation/integration-database')
    const target = assertSafeIntegrationDatabase(process.env)
    await verifyIntegrationDatabaseIdentity(target, process.env)
    process.env.DATABASE_URL = target.url
  } else {
    const { assertFixedDemoTenantTargetEnvironment } = await import('./bootstrap-tenant')
    assertFixedDemoTenantTargetEnvironment(process.env)
  }
  const { getDatabase, closeDatabase, suppressDatabaseQueryLog } = await import('../config/database')
  try {
    suppressDatabaseQueryLog()
    const result = await cleanupPrincipalMailLabels(getDatabase(), options)
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    if (result.partial) process.exitCode = 2
  } finally {
    await closeDatabase()
  }
}

if (process.argv[1]?.replaceAll('\\', '/').endsWith('/cleanup-principal-mail-labels.ts')) {
  void main().catch((error: unknown) => {
    // PostgreSQL errors can quote raw row contents. Only report a mechanical error code.
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : 'CLEANUP_FAILED'
    process.stderr.write(`MAIL_LABEL_CLEANUP_FAILED ${/^[A-Z0-9_]+$/.test(code) ? code : 'CLEANUP_FAILED'}\n`)
    process.exitCode = 1
  })
}
