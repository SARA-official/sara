import { readFileSync } from 'node:fs'
import { sql } from 'kysely'
import { z } from 'zod'
import { emailHtmlToText } from '../services/EmailThreadSegmenter'
import { getDatabase, suppressDatabaseQueryLog } from '../config/database'
import { getCapturedRuntimeEnvironmentIfPresent } from '../config/runtimeEnvironment'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { TenantAccessService } from '../services/TenantAccessService'
import { emailMessageNormalizationService } from '../services/EmailMessageNormalizationService'
import { EmailMessageSpeakerViewService } from '../services/EmailMessageSpeakerViewService'
import { emailMessageAiUsablePredicate } from '../services/MailIdentityService'
import { mailboxProcessingSourcePredicate } from '../services/MailboxReadAccess'
import { mailKnowledgeSettingsPermit } from '../services/prepared-work/PreparedWorkAdmissionService'
import { PreparedRetrievalPipelineService } from '../services/prepared-work/PreparedRetrievalPipelineService'
import { PREPARATION_LANE_REGISTRY_HASH } from '../services/prepared-work/PreparationLaneRegistry'
import { KyselyEmailMessageSemanticSourceRepository } from '../services/semantic-memory/sources/KyselyEmailMessageSemanticSourceRepository'
import { KyselyEmailSemanticSourceRegistrationRepository } from '../services/semantic-memory/sources/KyselyEmailSemanticSourceRegistrationRepository'
import { emailMessageEnabledIncludePredicate } from '../services/semantic-memory/sources/EmailSemanticSourcePolicyMatcher'
import { EMAIL_GATE_LANE_A_SETTINGS_KEY } from '../config/emailLaneRepositoryConstants'
import { resolveBackgroundProcessingCutoff } from '../workers/processingCutoff'
import { assertEmailSpeakerBackfillDemoTarget } from './backfill-email-speaker-views'

const BATCH_SIZE = 500
const OWNER_TENANT = '00000000-0000-4000-8000-000000000001'
const OWNER_USER = '84485db2-0c69-411a-bb35-39eeb31349f1'
const emptyCleanText = sql<boolean>`COALESCE(body_clean_text, '') !~ '[^[:space:]]'`
// Page by owner ID before evaluating text. The last scanned ID advances even on a page
// with no holes. Printable ASCII proves non-whitespace without scanning the whole body.
function cleanTextPage(cursor: string | null, repairIds?: string[]) {
  return sql<{ id: string; needs_fill: boolean }>`
    SELECT id, CASE
      WHEN ascii(left(body_clean_text, 1)) BETWEEN 33 AND 126 THEN false
      WHEN ${emptyCleanText} THEN COALESCE(body_html, '') ~ '[^[:space:]]'
      ELSE false
    END AS needs_fill
    FROM (
      SELECT id, body_clean_text, body_html FROM email_message
      WHERE tenant_id = ${OWNER_TENANT} AND user_id = ${OWNER_USER}
        ${repairIds ? sql`AND id = ANY(${repairIds}::uuid[])` : sql``}
        ${cursor === null ? sql`` : sql`AND id > ${cursor}::uuid`}
      ORDER BY id LIMIT ${BATCH_SIZE}
    ) AS page ORDER BY id`
}

const report = (value: Record<string, unknown>) => process.stdout.write(`${JSON.stringify(value)}\n`)

/** One-time owner-mail repair. Rerunning rescans remaining holes; 500 is a page, never a cap.
 * No provider execution, admission-policy change or historical AI release happens here.
 * The existing worker owns execution of the durable arrivals created after the saved cutoff.
 */
export async function runEmailCleanTextFill(argv = process.argv.slice(2)) {
  if (argv.includes('--help')) {
    process.stdout.write('Usage: email-clean-text-fill.ts [--count-only | --apply --expected-database 127.0.0.1:55322/postgres] [--no-replay] [--pipeline-safe | --repair-ids FILE]\n' +
      'Owner Demo mailbox only. Default: read-only normalization report. Pages: 500, no total limit.\n' +
      '--count-only: count all owner HTML mails missing clean text in the same pages, without normalization or replay.\n' +
      'Apply: fill empty clean HTML bodies, then replay post-cutoff retrieval arrivals with exact cancelled-job reactivation.\n' +
      '--no-replay: fill only, no arrival and no cancelled-job reactivation.\n' +
      '--repair-ids FILE: normalize only listed historical IDs with visible HTML text. Never replay.\n' +
      '--pipeline-safe: fill only mail from before the admission rule start or from the gate lookback window;\n' +
      '  the report names filled and skipped mail per group, and the replay phase keeps that window.\n')
    return
  }
  const countOnly = argv.length === 1 && argv[0] === '--count-only'
  let apply = false
  let noReplay = false
  let pipelineSafe = false
  let expectedDatabase: string | undefined
  let repairIds: string[] | undefined
  for (let at = 0; !countOnly && at < argv.length; at++) {
    if (argv[at] === '--apply' && !apply) apply = true
    else if (argv[at] === '--no-replay' && !noReplay) noReplay = true
    else if (argv[at] === '--pipeline-safe' && !pipelineSafe) pipelineSafe = true
    else if (argv[at] === '--repair-ids' && !repairIds && argv[at + 1]) {
      const ids = z.array(z.string().uuid()).nonempty().parse(JSON.parse(readFileSync(argv[++at]!, 'utf8')))
      repairIds = [...new Set(ids)]
    } else if (argv[at] === '--expected-database' && !expectedDatabase && argv[at + 1]) expectedDatabase = argv[++at]
    else throw new Error('EMAIL_CLEAN_TEXT_FILL_ARGUMENTS_INVALID')
  }
  if (repairIds) {
    if (pipelineSafe) throw new Error('EMAIL_CLEAN_TEXT_FILL_ARGUMENTS_INVALID')
    noReplay = true
  }
  assertEmailSpeakerBackfillDemoTarget({ databaseUrl: process.env.DATABASE_URL,
    runtimeEnvironment: getCapturedRuntimeEnvironmentIfPresent(), apply, expectedDatabase })
  suppressDatabaseQueryLog()
  const db = getDatabase()
  let stopped = false
  const stop = () => { stopped = true }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  const totals: Record<string, number> = {}
  const count = (batch: Record<string, number>, name: string) => {
    batch[name] = (batch[name] ?? 0) + 1
    totals[name] = (totals[name] ?? 0) + 1
  }
  const groups: Record<string, { filled: number; skipped: number }> = {}
  const countGroup = (group: string, outcome: 'filled' | 'skipped') => {
    const entry = groups[group] ?? (groups[group] = { filled: 0, skipped: 0 })
    entry[outcome] += 1
  }
  try {
    await runWithDatabaseTenantContext({ tenantId: OWNER_TENANT, userId: OWNER_USER,
      tenantRole: 'worker', isPlatformAdmin: false }, async () => {
      const access = await new TenantAccessService({ db }).resolveTenantContextFresh({
        requestedTenantId: OWNER_TENANT, userId: OWNER_USER })
      if (access.tenantId !== OWNER_TENANT) throw new Error('EMAIL_CLEAN_TEXT_FILL_OWNER_UNAVAILABLE')
      const identity = await sql<{ database: string }>`SELECT current_database() AS database`.execute(db)
      if (identity.rows[0]?.database !== 'postgres') throw new Error('EMAIL_CLEAN_TEXT_FILL_DATABASE_MISMATCH')
      const setting = await db.selectFrom('tenant_settings').select('value')
        .where('tenant_id', '=', OWNER_TENANT).where('key', '=', 'semantic_memory.sources.v1').executeTakeFirst()
      const cutoff = (setting?.value as { email?: { defaultHistoryStartAt?: string } } | undefined)?.email?.defaultHistoryStartAt
      if (!cutoff || !Number.isFinite(Date.parse(cutoff))) throw new Error('EMAIL_CLEAN_TEXT_FILL_HISTORY_CUTOFF_REQUIRED')
      // Same root-managed value and resolver as the admission fence in the worker, never a second literal.
      const ruleStart = pipelineSafe
        ? resolveBackgroundProcessingCutoff({ cutoff: process.env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC, required: true })
        : undefined
      // Same arrival window as the gate lane: processing_lookback_days, at most 7 days.
      const recentFloor = pipelineSafe ? (await sql<{ floor: Date }>`SELECT statement_timestamp() - LEAST(7, COALESCE((
        SELECT CASE WHEN (settings.value->>'processing_lookback_days') ~ '^[1-9][0-9]{0,3}$'
          THEN (settings.value->>'processing_lookback_days')::int END
        FROM public.user_settings settings
        WHERE settings.tenant_id = ${OWNER_TENANT} AND settings.user_id = ${OWNER_USER}
          AND settings.key = ${EMAIL_GATE_LANE_A_SETTINGS_KEY}
      ), 7)) * interval '1 day' AS floor`.execute(db)).rows[0].floor : undefined
      report({ phase: 'start', mode: countOnly ? 'count' : apply ? 'apply' : 'report', tenant_id: OWNER_TENANT,
        user_id: OWNER_USER, batch_size: BATCH_SIZE, cutoff, no_replay: countOnly || noReplay, pipeline_safe: pipelineSafe,
        rule_start: ruleStart?.toISOString() ?? null, recent_floor: recentFloor?.toISOString() ?? null,
        complete: false })
      // Both discovery and the gate use the original dates, with different precedence.
      const repairEligible = sql<boolean>`COALESCE(received_at, sent_at) < statement_timestamp() - interval '7 days'
        AND COALESCE(sent_at, received_at, ingested_at) < statement_timestamp() - interval '7 days'
        AND (direction = 'outbound' OR (direction = 'inbound' AND EXISTS (
          SELECT 1 FROM public.email_index_classification c
          WHERE c.tenant_id = email_message.tenant_id AND c.user_id = email_message.user_id
            AND c.email_message_id = email_message.id AND c.admission IS NOT NULL
            AND c.source_revision IS NOT DISTINCT FROM email_message.email_index_source_revision
        )))`
      const speakers = new EmailMessageSpeakerViewService({ db, use: 'processing', includeRevoked: true })
      let cursor: string | null = null
      let batchNumber = 0
      let scanned = 0
      let missing = 0
      while (!stopped) {
        const page = await cleanTextPage(cursor, repairIds).execute(db)
        if (!page.rows.length) break
        cursor = page.rows[page.rows.length - 1]!.id
        const ids = page.rows.filter(row => row.needs_fill).map(row => row.id)
        scanned += page.rows.length
        missing += ids.length
        if (countOnly || !ids.length) continue
        const rows = await db.selectFrom('email_message').select([
          (repairIds ? repairEligible : sql<boolean>`true`).as('repair_eligible'),
          'id', 'source_account_id', 'source_provider', 'source_object_id', 'thread_id', 'in_reply_to',
          'references', 'sent_at', 'received_at', 'ingested_at', 'provider_message_id', 'provider_thread_id',
          'subject', 'from_email_norm', 'from_name', 'body_text', 'body_html',
        ])
          .where('tenant_id', '=', OWNER_TENANT).where('user_id', '=', OWNER_USER)
          .where(emptyCleanText).where(sql<boolean>`COALESCE(body_html, '') ~ '[^[:space:]]'`)
          .where('id', 'in', ids)
          .orderBy('id').execute()
        const batch: Record<string, number> = {}
        for (const row of rows) {
          if (stopped) break
          count(batch, 'html_examined')
          // The arrival group decides fill or skip; no group is dropped without a counted reason.
          const arrival = row.received_at ?? row.sent_at
          const group = repairIds ? 'historical_repair' : !pipelineSafe ? 'all'
            : !arrival ? 'unknown_arrival'
            : arrival.getTime() < ruleStart!.getTime() ? 'before_rule_start'
            : arrival.getTime() >= recentFloor!.getTime() ? 'recent_window'
            : 'between_rule_start_and_window'
          if (pipelineSafe && group !== 'before_rule_start' && group !== 'recent_window') {
            count(batch, 'html_skipped_by_rule')
            countGroup(group, 'skipped')
            report({ phase: 'reason', email_id: row.id, reason: `PIPELINE_SAFE_SKIP_${group.toUpperCase()}` })
            continue
          }
          try {
            if (repairIds && (!row.repair_eligible || !emailHtmlToText(row.body_html!).trim())) {
              count(batch, 'html_source_changed')
              countGroup(group, 'skipped')
              report({ phase: 'reason', email_id: row.id, reason: row.repair_eligible ? 'NO_VISIBLE_TEXT' : 'REPAIR_SCOPE_CHANGED' })
              continue
            }
            const context = await speakers.loadOriginals({ tenantId: OWNER_TENANT, userId: OWNER_USER,
              sourceAccountId: row.source_account_id, provider: row.source_provider,
              sourceObjectId: row.source_object_id, threadId: row.thread_id, inReplyTo: row.in_reply_to,
              references: row.references ?? [], sentAt: row.sent_at, receivedAt: row.received_at,
              ingestedAt: row.ingested_at })
            const normalized = emailMessageNormalizationService.normalize({ providerMessageId: row.provider_message_id,
              providerThreadId: row.provider_thread_id, subject: row.subject,
              fromAddr: { email: row.from_email_norm, name: row.from_name }, bodyText: row.body_text,
              bodyHtml: row.body_html, sentAt: (row.sent_at ?? row.received_at)?.toISOString() ?? null,
              originals: context.originals })
            if (!normalized.bodyCleanText?.trim()) {
              count(batch, 'html_no_text')
              countGroup(group, 'skipped')
              report({ phase: 'reason', email_id: row.id, reason: 'NO_TEXT_AFTER_NORMALIZATION' })
              continue
            }
            if (!apply) { count(batch, 'html_would_fill'); countGroup(group, 'filled'); continue }
            // A concurrent sync may have supplied text or changed the source. Never overwrite it.
            const result = await db.updateTable('email_message').set({ body_clean_text: normalized.bodyCleanText,
              body_hash: normalized.bodyHash, quoted_text_removed: normalized.quotedTextRemoved,
              signature_removed: normalized.signatureRemoved, updated_at: new Date() })
              .where('tenant_id', '=', OWNER_TENANT).where('user_id', '=', OWNER_USER).where('id', '=', row.id)
              .$if(Boolean(repairIds), query => query.where(repairEligible))
              .where(emptyCleanText).where(sql<boolean>`body_html IS NOT DISTINCT FROM ${row.body_html}`)
              .where(sql<boolean>`body_text IS NOT DISTINCT FROM ${row.body_text}`)
              .executeTakeFirst()
            const outcome = result.numUpdatedRows === 1n ? 'html_filled' : 'html_source_changed'
            count(batch, outcome)
            countGroup(group, outcome === 'html_filled' ? 'filled' : 'skipped')
            if (outcome === 'html_source_changed')
              report({ phase: 'reason', email_id: row.id, reason: 'SOURCE_CHANGED_DURING_FILL' })
          } catch {
            count(batch, 'html_errors')
            countGroup(group, 'skipped')
            report({ phase: 'reason', email_id: row.id, reason: 'NORMALIZATION_OR_WRITE_FAILED' })
          }
        }
        report({ phase: 'fill_batch', batch: ++batchNumber, cursor, counts: batch, totals })
      }
      if (countOnly) {
        report({ phase: 'finish', mode: 'count', scan_complete: !stopped, stopped, scanned, missing })
        if (stopped) process.exitCode = 1
        return
      }
      if (repairIds) {
        report({ phase: 'repair', requested: repairIds.length, scanned, missing,
          examined: totals.html_examined ?? 0, not_examined: repairIds.length - (totals.html_examined ?? 0) })
      }
      report({ phase: 'fill_groups', mode: apply ? 'apply' : 'report', groups })
      const sources = new KyselyEmailMessageSemanticSourceRepository(db)
      const registration = new KyselyEmailSemanticSourceRegistrationRepository(db, {
        laneRegistryHash: PREPARATION_LANE_REGISTRY_HASH })
      const pipeline = new PreparedRetrievalPipelineService(db)
      cursor = null
      batchNumber = 0
      // Scan the complete post-cutoff population. Canonical readiness reuses completed work;
      // no hand-written approximation of embedding currency may silently omit a stranded mail.
      // --no-replay leaves the replay phase out entirely: no arrival, no cancelled-job reactivation.
      while (!stopped && !noReplay) {
        const rows = await db.selectFrom('email_message as message')
          .leftJoin('object_ref as object', join => join.onRef('object.tenant_id', '=', 'message.tenant_id')
            .on('object.object_type', '=', 'email_message').onRef('object.object_id', '=', 'message.id'))
          .select(['message.id', 'message.body_clean_text', 'message.body_text', 'object.source_hash'])
          .select(emailMessageAiUsablePredicate('message').as('ai_allowed'))
          .select(sql<boolean>`(${mailKnowledgeSettingsPermit('message', true)} AND ${emailMessageEnabledIncludePredicate()}
            AND ${mailboxProcessingSourcePredicate({ tenantId: 'message.tenant_id', ownerUserId: 'message.user_id',
              sourceAccountId: 'message.source_account_id' }, OWNER_USER, true)})`.as('policy_allowed'))
          .where('message.tenant_id', '=', OWNER_TENANT).where('message.user_id', '=', OWNER_USER)
          .where(sql<boolean>`COALESCE(message.received_at, message.sent_at) >= ${cutoff}::timestamptz`)
          .where(pipelineSafe
            ? sql<boolean>`COALESCE(message.received_at, message.sent_at) >= ${recentFloor}::timestamptz`
            : sql<boolean>`TRUE`)
          .where(sql<boolean>`(${cursor}::uuid IS NULL OR message.id > ${cursor}::uuid)`)
          .orderBy('message.id').limit(BATCH_SIZE).execute()
        if (!rows.length) break
        const batch: Record<string, number> = {}
        for (const row of rows) {
          if (stopped) break
          cursor = row.id
          count(batch, 'replay_examined')
          let reason: string
          try {
            if (!row.ai_allowed) reason = 'AI_OR_SOURCE_POLICY_DENIED'
            else if (!(row.body_clean_text?.trim() || row.body_text?.trim())) reason = 'NO_TEXT'
            else if (!row.policy_allowed) reason = 'CURRENT_MAIL_KNOWLEDGE_POLICY_DENIED'
            else if (!apply) reason = 'WOULD_ENSURE_ARRIVAL'
            else {
              const source = await sources.readRegistrationSource({ tenantId: OWNER_TENANT, sourceObjectId: row.id })
              if (!source || source.noAiUsage || source.deletedAt) reason = 'CANONICAL_SOURCE_UNAVAILABLE'
              else {
                // Filling a missing body changes the canonical generation. The existing writer
                // owns invalidation and also calls ensureNext({ reactivateCancelled: true }).
                if (row.source_hash !== source.sourceHash) await registration.upsertExact(source)
                const arrival = await pipeline.ensureArrival({ tenantId: OWNER_TENANT, userId: OWNER_USER,
                  objectType: 'email_message', objectId: row.id, reactivateCancelled: true })
                reason = `ARRIVAL_${arrival.outcome.toUpperCase()}`
                report({ phase: 'arrival', email_id: row.id, outcome: arrival.outcome, prepared_job_id: arrival.preparedJobId })
              }
            }
          } catch {
            reason = 'ARRIVAL_FAILED'
          }
          count(batch, reason)
          if (!reason.startsWith('ARRIVAL_') || reason === 'ARRIVAL_FAILED')
            report({ phase: 'reason', email_id: row.id, reason })
        }
        report({ phase: 'replay_batch', batch: ++batchNumber, cursor, counts: batch, totals })
      }
      const needsAttention = Boolean(stopped || totals.html_errors || totals.ARRIVAL_FAILED || totals.CANONICAL_SOURCE_UNAVAILABLE ||
        totals.ARRIVAL_BLOCKED || totals.ARRIVAL_SOURCE_CHANGED || totals.ARRIVAL_NOT_READY || totals.html_source_changed)
      report({ phase: 'finish', scan_complete: !stopped, needs_attention: needsAttention, stopped, totals,
        no_replay: noReplay, pipeline_safe: pipelineSafe, rule_start: ruleStart?.toISOString() ?? null,
        recent_floor: recentFloor?.toISOString() ?? null, groups,
        embedding_completion: 'Not asserted: the existing worker executes queued arrivals; measure coverage after it drains.' })
      if (needsAttention) process.exitCode = 1
    })
  } finally {
    process.removeListener('SIGINT', stop)
    process.removeListener('SIGTERM', stop)
    await db.destroy()
  }
}

if (/email-clean-text-fill\.(?:ts|js)$/.test(process.argv[1] ?? '')) {
  runEmailCleanTextFill().catch(() => {
    report({ phase: 'failed', complete: false, reason: 'EMAIL_CLEAN_TEXT_FILL_FAILED' })
    process.exitCode = 1
  })
}
