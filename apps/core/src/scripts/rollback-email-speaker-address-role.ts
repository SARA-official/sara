/** Exact 1.77 operator rollback: reselect retained originals through the existing writer.
 * No hard delete, source-body edit, identity-setting change or automatic retry.
 */
import { readFileSync, openSync, closeSync, writeFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { sql, type Transaction } from 'kysely'
import { getDatabase, suppressDatabaseQueryLog, type Database } from '../config/database'
import { getCapturedRuntimeEnvironmentIfPresent } from '../config/runtimeEnvironment'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { EmailMessageSpeakerViewService } from '../services/EmailMessageSpeakerViewService'
import { validateEmailSpeakerView, type EmailMessageSpeakerView } from '../services/EmailMessageSpeakerView'
import { auditLogService } from '../services/logging/AuditLogService'
import { assertEmailSpeakerBackfillDemoTarget } from './backfill-email-speaker-views'

const TENANT = '00000000-0000-4000-8000-000000000001'
const USER = '84485db2-0c69-411a-bb35-39eeb31349f1'

type Snapshot = { views: Array<{ view: { id: string; tenant_id: string; user_id: string;
  email_message_id: string; source_account_id: string; source_hash: string; bodies_hash: string;
  segments_version: number; segments_hash: string }; segments: Array<{ id: string }> }> }
type Receipt = { status: string; mode: string; tenant_id: string; user_id: string;
  operator_authorization?: { snapshot_sha256: string }; links: Array<{ email_id: string;
    supersedes_view_id: string; replacement_view_id: string; replacement_segments_hash: string }> }

/** Tested in an isolated copy; live caller must additionally bind the snapshot file digest. */
export async function restoreSpeakerRoleSnapshot(trx: Transaction<Database>, snapshot: Snapshot, receipt: Receipt) {
  if (receipt.status !== 'committed' || receipt.mode !== 'apply' || receipt.tenant_id !== TENANT || receipt.user_id !== USER
    || snapshot.views.length !== 7 || receipt.links.length !== 7) throw Error('ROLLBACK_RECEIPT_SCOPE_MISMATCH')
  const service = new EmailMessageSpeakerViewService({ db: trx, use: 'processing' })
  const restored = []
  for (const entry of snapshot.views) {
    const before = entry.view
    if (before.tenant_id !== TENANT || before.user_id !== USER) throw Error('ROLLBACK_SNAPSHOT_SCOPE_MISMATCH')
    const link = receipt.links.find(item => item.email_id === before.email_message_id && item.supersedes_view_id === before.id)
    if (!link?.replacement_view_id) throw Error('ROLLBACK_LINK_MISSING')
    const scope = { tenantId: TENANT, userId: USER, emailId: before.email_message_id,
      sourceAccountId: before.source_account_id, segmentsVersion: before.segments_version }
    const current = await service.readCurrent(scope)
    if (current?.id !== link.replacement_view_id || current.segments_hash !== link.replacement_segments_hash)
      throw Error('ROLLBACK_CURRENT_GENERATION_CHANGED')
    const original = await service.readCurrent({ ...scope, viewId: before.id })
    if (!original || original.segments_hash !== before.segments_hash ||
      JSON.stringify(original.segments.map(s => s.id)) !== JSON.stringify(entry.segments.map(s => s.id)))
      throw Error('ROLLBACK_ORIGINAL_CHANGED')
    const { rows } = await sql<{ bodies_hash: string }>`SELECT
      encode(sha256(convert_to(jsonb_build_array(body_html,body_clean_text,body_text)::text,'UTF8')),'hex') AS bodies_hash
      FROM public.email_message WHERE tenant_id=${TENANT}::uuid AND user_id=${USER}::uuid
        AND id=${before.email_message_id}::uuid AND source_account_id=${before.source_account_id}::uuid`.execute(trx)
    if (rows[0]?.bodies_hash !== before.bodies_hash) throw Error('ROLLBACK_SOURCE_BODY_CHANGED')
    const view: EmailMessageSpeakerView = { view_text: original.view_text, view_hash: original.view_hash,
      source_kind: original.source_kind, segments_version: original.segments_version,
      segments_hash: original.segments_hash, segments: original.segments.map(({ id: _id, ...s }) => s) }
    if (!validateEmailSpeakerView(view)) throw Error('ROLLBACK_ORIGINAL_INVALID')
    const saved = await service.persistCurrentSource({ ...scope, sourceHash: before.source_hash, view })
    const selected = await service.readCurrent(scope)
    if (saved?.id !== before.id || selected?.id !== before.id || selected.segments_hash !== before.segments_hash)
      throw Error('ROLLBACK_NOT_READABLE')
    await auditLogService.logMutation(trx, {
      tenantId: TENANT, traceId: randomUUID(), actorType: 'user', actorId: USER,
      source: 'kern-e-operator-1.77-rollback', userAgent: 'kern-e operator rollback script',
    }, { action: 'restore', entityType: 'email_message_speaker_view', entityId: before.id,
      revisions: [{ tableName: 'email_message_speaker_view', recordPk: before.id, op: 'U',
        before: { selected_view_id: current.id, segments_hash: current.segments_hash },
        after: { selected_view_id: selected.id, segments_hash: selected.segments_hash,
          restored_from_snapshot: true, supersedes_view_id: current.id } }] })
    restored.push({ email_id: before.email_message_id, retained_correction_view_id: current.id,
      restored_view_id: selected.id, restored_segments_hash: selected.segments_hash })
  }
  return restored
}

async function main() {
  process.umask(0o077)
  const [snapshotPath, receiptPath, flag, reportPath, ...extra] = process.argv.slice(2)
  if (!snapshotPath || !receiptPath || flag !== '--report' || !reportPath || extra.length)
    throw Error('Use SNAPSHOT.json COMMITTED_APPLY.json --report ROLLBACK.json; operator invocation only')
  const raw = readFileSync(snapshotPath), receipt = JSON.parse(readFileSync(receiptPath, 'utf8')) as Receipt
  if (createHash('sha256').update(raw).digest('hex') !== receipt.operator_authorization?.snapshot_sha256)
    throw Error('ROLLBACK_SNAPSHOT_DIGEST_MISMATCH')
  assertEmailSpeakerBackfillDemoTarget({ databaseUrl: process.env.DATABASE_URL,
    runtimeEnvironment: getCapturedRuntimeEnvironmentIfPresent(), apply: true, expectedDatabase: '127.0.0.1:55322/postgres' })
  suppressDatabaseQueryLog()
  const fd = openSync(reportPath, 'wx', 0o600); closeSync(fd)
  writeFileSync(reportPath, JSON.stringify({ status: 'not_committed', mode: 'rollback' })+'\n')
  const db = getDatabase()
  try {
    await runWithDatabaseTenantContext({ tenantId: TENANT, userId: USER, tenantRole: 'owner', isPlatformAdmin: false }, async () => {
      const links = await db.transaction().setIsolationLevel('serializable').execute(async trx => {
        await sql`SET LOCAL statement_timeout='15s'`.execute(trx)
        await sql`SET LOCAL lock_timeout='2s'`.execute(trx)
        const links = await restoreSpeakerRoleSnapshot(trx, JSON.parse(raw.toString()), receipt)
        writeFileSync(reportPath, JSON.stringify({ status: 'pending_commit', mode: 'rollback', links }, null, 2)+'\n')
        return links
      })
      writeFileSync(reportPath, JSON.stringify({ status: 'committed', mode: 'rollback', links }, null, 2)+'\n')
      console.log(JSON.stringify({ status: 'committed', restored_views: links.length, report: reportPath }))
    })
  } finally { await db.destroy() }
}
if (/rollback-email-speaker-address-role\.(?:ts|js)$/.test(process.argv[1] ?? '')) {
  main().catch(() => { console.error('SPEAKER_ROLE_ROLLBACK_BLOCKED (inspect receipt; never retry blindly)'); process.exitCode = 1 })
}
