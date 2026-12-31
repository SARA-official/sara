/** 1.77 Batch B: reviewed, bounded, append-only correction; default is a read-only proposal.
 * Run with the actual Demo runtime environment. Never changes identity settings or source mail.
 */
import { closeSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import { getDatabase, suppressDatabaseQueryLog } from '../config/database'
import { getCapturedRuntimeEnvironmentIfPresent } from '../config/runtimeEnvironment'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { normalizeAddress, ownIdentityService } from '../services/OwnIdentityService'
import { auditLogService } from '../services/logging/AuditLogService'
import { remapEmailSpeakerViewRoles } from '../services/EmailMessageSpeakerView'
import { EmailMessageSpeakerViewService, emailSpeakerSourceHashSql } from '../services/EmailMessageSpeakerViewService'
import { assertEmailSpeakerBackfillDemoTarget } from './backfill-email-speaker-views'

const TENANT = '00000000-0000-4000-8000-000000000001'
const USER = '84485db2-0c69-411a-bb35-39eeb31349f1'
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

async function main() {
  process.umask(0o077)
  const args = process.argv.slice(2)
  const applying = args[0] === '--apply'
  if ((!applying && (args.length !== 2 || args[0] !== '--report')) ||
      (applying && (args.length !== 4 || args[2] !== '--report')))
    throw Error('Use --report DRY_RUN.json or --apply REVIEWED_DRY_RUN.json --report APPLY.json')
  const reportPath = args[applying ? 3 : 1]!
  const reviewed = applying ? JSON.parse(readFileSync(args[1]!, 'utf8')) : null
  assertEmailSpeakerBackfillDemoTarget({ databaseUrl: process.env.DATABASE_URL,
    runtimeEnvironment: getCapturedRuntimeEnvironmentIfPresent(), apply: applying,
    expectedDatabase: '127.0.0.1:55322/postgres' })
  const address = normalizeAddress(process.env.SARA_EMAIL_SPEAKER_CORRECTION_ADDRESS)
  if (!address) throw Error('SARA_EMAIL_SPEAKER_CORRECTION_ADDRESS must contain the approved address')
  suppressDatabaseQueryLog()
  const db = getDatabase()
  try {
    await runWithDatabaseTenantContext({ tenantId: TENANT, userId: USER, tenantRole: 'owner', isPlatformAdmin: false }, async () => {
      // Normal imports still use canonical exact-address identity. This one historical correction
      // also accepts the owner's explicit, snapshot-bound operator instruction; no settings change.
      const role = (await ownIdentityService.getAddressRoles(TENANT, USER)).get(address) ?? null
      const operator = reviewed?.operator_authorization
      const approvedOperator = operator?.actor_user_id === USER && operator?.source === 'kern-e-operator-1.77'
        && operator?.instruction_sha256 === '13bc809c0212fc0726356eb49919742d133a90e28fb41708b50bf438542b2d0c'
        && reviewed?.cohort_hash === '457bb09603ba49461aa4c4f6942ce9594e36fa2868dd9321defe93247d5d5add'
        && typeof operator?.snapshot_path === 'string'
        && createHash('sha256').update(readFileSync(operator.snapshot_path)).digest('hex') === operator.snapshot_sha256
      if (applying && role !== 'own' && !approvedOperator)
        throw Error('CANONICAL_OWN_ADDRESS_OR_REVIEWED_OPERATOR_REQUIRED: no writes')
      // Reserve the receipt before any mutation; an existing output must fail before apply.
      const receipt = openSync(reportPath, 'wx', 0o600)
      closeSync(receipt)
      writeFileSync(reportPath, JSON.stringify({ mode: applying ? 'apply' : 'dry_run', status: 'not_committed' }) + '\n')
      const report = await db.transaction().setIsolationLevel('serializable').setAccessMode(applying ? 'read write' : 'read only').execute(async trx => {
        await sql`SET LOCAL statement_timeout = '15s'`.execute(trx)
        await sql`SET LOCAL lock_timeout = '2s'`.execute(trx)
        const candidates = await sql<{ id: string; email_message_id: string; source_account_id: string; segments_version: number;
          source_hash: string; bodies_hash: string; wrong: number }>`
          WITH target_messages AS MATERIALIZED (
            SELECT DISTINCT prior.email_message_id
            FROM public.email_message_segment segment JOIN public.email_message_speaker_view prior
              ON prior.tenant_id=segment.tenant_id AND prior.id=segment.view_id
            WHERE prior.tenant_id=${TENANT}::uuid AND prior.user_id=${USER}::uuid
              AND segment.author_email=${address} AND segment.author_role='counterpart'
          ), current_views AS (
            SELECT DISTINCT ON (v.email_message_id) v.*,
              encode(sha256(convert_to(jsonb_build_array(em.body_html,em.body_clean_text,em.body_text)::text,'UTF8')),'hex') AS bodies_hash
            FROM target_messages target JOIN public.email_message_speaker_view v ON v.email_message_id=target.email_message_id
            JOIN public.email_message em
              ON em.tenant_id=v.tenant_id AND em.id=v.email_message_id AND em.user_id=v.user_id
                AND em.source_account_id=v.source_account_id AND v.source_hash=${emailSpeakerSourceHashSql('em')}
            WHERE v.tenant_id=${TENANT}::uuid AND v.user_id=${USER}::uuid
            ORDER BY v.email_message_id,v.segments_version DESC,v.observed_at DESC,v.id DESC
          )
          SELECT v.id,v.email_message_id,v.source_account_id,v.segments_version,v.source_hash,v.bodies_hash,
            count(*) FILTER (WHERE s.author_email=${address} AND s.author_role='counterpart')::int AS wrong
          FROM current_views v JOIN public.email_message_segment s ON s.tenant_id=v.tenant_id AND s.view_id=v.id
          GROUP BY v.id,v.email_message_id,v.source_account_id,v.segments_version,v.source_hash,v.bodies_hash
          HAVING count(*) FILTER (WHERE s.author_email=${address} AND s.author_role='counterpart')>0
          ORDER BY v.email_message_id`.execute(trx)
        if (candidates.rows.reduce((n, row) => n + row.wrong, 0) !== 26 || candidates.rows.length !== 7)
          throw Error('COHORT_CHANGED: expected exactly 26 segments in 7 current views; no writes')
        const service = new EmailMessageSpeakerViewService({ db: trx, use: 'processing' })
        const plans = []
        for (const candidate of candidates.rows) {
          const scope = { tenantId: TENANT, userId: USER, sourceAccountId: candidate.source_account_id,
            emailId: candidate.email_message_id, segmentsVersion: candidate.segments_version }
          const stored = await service.readCurrent({ ...scope, viewId: candidate.id })
          if (!stored) throw Error('SOURCE_NOT_ADMITTED_OR_CHANGED: no writes')
          // readCurrent adds persisted IDs. They remain in the retained old generation; new
          // metadata gets fresh IDs and is linked by mail/source/version plus this manifest.
          const oldView = { view_text: stored.view_text, view_hash: stored.view_hash,
            source_kind: stored.source_kind, segments_version: stored.segments_version,
            segments_hash: stored.segments_hash,
            segments: stored.segments.map(({ id: _id, ...segment }) => segment) }
          const corrected = remapEmailSpeakerViewRoles(oldView, new Map([[address, 'own']]))
          if (corrected.view_text !== oldView.view_text || corrected.view_hash !== oldView.view_hash)
            throw Error('SOURCE_TEXT_CHANGED: no writes')
          plans.push({ candidate, scope, corrected,
            link: { email_id: candidate.email_message_id, supersedes_view_id: stored.id,
              old_segments_hash: stored.segments_hash, replacement_segments_hash: corrected.segments_hash,
              source_hash: candidate.source_hash, bodies_hash: candidate.bodies_hash,
              corrected_segment_ids: stored.segments.filter(s => s.author.email === address && s.author.role === 'counterpart').map(s => s.id) } })
        }
        const cohortHash = digest(plans.map(p => p.link))
        if (applying && (reviewed.mode !== 'dry_run' || reviewed.cohort_hash !== cohortHash || reviewed.address !== address))
          throw Error('REVIEWED_DRY_RUN_DOES_NOT_MATCH: no writes')
        const links = []
        for (const plan of plans) {
          const saved = applying ? await service.persistCurrentSource({ ...plan.scope,
            sourceHash: plan.candidate.source_hash, view: plan.corrected }) : null
          if (applying && !saved) throw Error('SOURCE_CHANGED: transaction rolled back')
          if (applying) {
            const check = await sql<{ bodies_hash: string; old_segments_hash: string }>`
              SELECT encode(sha256(convert_to(jsonb_build_array(em.body_html,em.body_clean_text,em.body_text)::text,'UTF8')),'hex') AS bodies_hash,
                old.segments_hash AS old_segments_hash
              FROM public.email_message em JOIN public.email_message_speaker_view old
                ON old.tenant_id=em.tenant_id AND old.email_message_id=em.id
              WHERE em.tenant_id=${TENANT}::uuid AND em.user_id=${USER}::uuid
                AND em.id=${plan.candidate.email_message_id}::uuid AND old.id=${plan.candidate.id}::uuid`.execute(trx)
            if (check.rows[0]?.bodies_hash !== plan.candidate.bodies_hash ||
                check.rows[0]?.old_segments_hash !== plan.link.old_segments_hash)
              throw Error('ORIGINAL_CHANGED: transaction rolled back')
            const current = await service.readCurrent({ ...plan.scope, viewId: saved!.id })
            if (!current || current.segments.some(s => s.author.email === address && s.author.role !== 'me'))
              throw Error('CORRECTION_NOT_READABLE: transaction rolled back')
            await auditLogService.logMutation(trx, {
              tenantId: TENANT, traceId: randomUUID(), actorType: 'user', actorId: USER,
              source: 'kern-e-operator-1.77', userAgent: 'kern-e operator script',
            }, {
              action: 'create', entityType: 'email_message_speaker_view', entityId: saved!.id,
              revisions: [{ tableName: 'email_message_speaker_view', recordPk: saved!.id, op: 'I',
                after: { ...plan.link, id: saved!.id, segments_hash: current.segments_hash,
                  operator_authorization: operator ?? { canonical_role: role },
                  correction: { address, from: 'counterpart', to: 'me' } } }],
            })
          }
          links.push({ ...plan.link, replacement_view_id: saved?.id ?? null })
        }
        // The existing deferred trigger refreshes the derived mail search_vector. Source bodies
        // and old generations remain intact; the new view shares their mail/source/version keys.
        const result = { mode: applying ? 'apply' : 'dry_run', at: new Date().toISOString(),
          tenant_id: TENANT, user_id: USER, address, canonical_role: role,
          identity_registration_required: role !== 'own', operator_authorization: applying ? operator ?? null : null, cohort_hash: cohortHash,
          corrected_segments: 26, views: 7, original_body_writes: 0, deleted_rows: 0,
          derived_search_vector_refresh: applying,
          generations_appended: applying ? 7 : 0, links }
        // Preserve replacement IDs before COMMIT too. A post-COMMIT filesystem failure must
        // leave a reconcilable receipt, never suggest that retrying an apply is safe.
        writeFileSync(reportPath, JSON.stringify({ ...result, status: 'pending_commit' }, null, 2) + '\n')
        return result
      })
      writeFileSync(reportPath, JSON.stringify({ ...report, status: 'committed' }, null, 2) + '\n', { mode: 0o600 })
      console.log(JSON.stringify({ mode: report.mode, canonical_role: role, identity_registration_required: role !== 'own',
        corrected_segments: 26, views: 7, cohort_hash: report.cohort_hash, report: reportPath }))
    })
  } finally { await db.destroy() }
}
main().catch(() => { console.error('SPEAKER_ROLE_CORRECTION_BLOCKED (no credentials or source text logged)'); process.exitCode = 1 })
