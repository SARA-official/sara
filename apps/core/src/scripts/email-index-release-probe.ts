import { readKnowledge } from '../db/repositories/knowledgeRead'
/** Run with the Demo runtime environment, never with production credentials.
 * plan --user-id UUID --manifest /private/TEST-8.35.json
 * apply --user-id UUID --manifest /private/TEST-8.35.json
 * report --user-id UUID --manifest /private/TEST-8.35.json --output /private/TEST-8.35-report.json
 * No settings writes, provider calls or scheduler here. Existing workers consume approvals.
 * Apply only after S5/S6, 1.8 S1 and migration V20261117130000 are published.
 */
import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../config/database'
import { emailIndexSources, type EmailIndexScope } from '../services/email-index/EmailIndexSource'
import {
  emailIndexReleasePriority,
  type EmailIndexReleaseCursor,
} from '../services/email-index/EmailIndexReleaseService'
import { assertEmailIndexReleaseOwner } from '../services/email-index/EmailIndexReleaseSettings'
import { mailAdmitted, mailVerdictMatchesMessage, storedMailAdmission } from '../services/email-index/EmailVerdict'
import { releasedSignalMail } from '../services/email-index/EmailIndexReleasePredicate'
import { pipelineRunHotAndArchiveSql } from '../heartbeat/pipelineRunReadSource'

const OWNER_TENANT = '00000000-0000-4000-8000-000000000001'
type Candidate = EmailIndexReleaseCursor & { source_hash: string }
type Approval = {
  email_message_id: string
  source_hash: string
  approval_origin: string
  approved_at: string
}
type Manifest = {
  card: '8.35'
  test: true
  tenantId: string
  userId: string
  cutoff: string
  plannedAt: string
  mails: Candidate[]
  before: Approval[]
  settingsBefore: unknown
  daysBefore: unknown[]
}

function assertCohort(mails: Candidate[]) {
  if (
    mails.length !== 200 ||
    new Set(mails.map((m) => m.id)).size !== 200 ||
    mails.filter((m) => m.stage === 0).length !== 100 ||
    mails.filter((m) => m.stage === 1).length !== 100 ||
    mails.some((m) => !/^[a-f0-9]{64}$/.test(m.source_hash) || !/^[a-f0-9-]{36}$/.test(m.id))
  )
    throw new Error('PROBE_REQUIRES_EXACTLY_100_SENT_AND_100_ANSWERED')
}
async function approvals(db: Kysely<Database>, scope: EmailIndexScope) {
  return (
    await sql<Approval>`SELECT email_message_id,source_hash,approval_origin,approved_at::text
    FROM public.email_index_release WHERE tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid
    ORDER BY email_message_id,source_hash`.execute(db)
  ).rows
}
async function settings(db: Kysely<Database>, scope: EmailIndexScope) {
  return (
    (
      await db
        .selectFrom('user_settings')
        .select('value')
        .where('tenant_id', '=', scope.tenantId)
        .where('user_id', '=', scope.userId)
        .where('key', '=', 'email_index_release')
        .executeTakeFirst()
    )?.value ?? null
  )
}
async function days(db: Kysely<Database>, scope: EmailIndexScope) {
  return (
    await sql`SELECT release_day::text,admitted FROM public.email_index_release_day
    WHERE tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid ORDER BY release_day`.execute(
      db
    )
  ).rows
}

/** Page BEFORE filtering through the canonical source reader; never lose eligible later rows. */
export async function selectProbe(db: Kysely<Database>, scope: EmailIndexScope, cutoff: Date) {
  assertEmailIndexReleaseOwner(scope)
  const chosen: Candidate[] = []
  for (const stage of [0, 1]) {
    let cursor: EmailIndexReleaseCursor | undefined
    let count = 0
    while (count < 100) {
      const page: Candidate[] = (
        await sql<Candidate>`WITH ranked AS (
        SELECT m.id,COALESCE(m.received_at,m.sent_at) AS message_at,${emailIndexReleasePriority()} AS stage
        FROM public.email_message m LEFT JOIN public.email_index_classification c
          ON ${mailVerdictMatchesMessage('c', 'm')}
        WHERE m.tenant_id=${scope.tenantId}::uuid AND m.user_id=${scope.userId}::uuid
          AND COALESCE(m.received_at,m.sent_at)<${cutoff}
          AND ${mailAdmitted(sql.ref<string | null>('c.admission'))}
          AND NOT EXISTS (SELECT 1 FROM public.email_index_release a
            WHERE a.tenant_id=m.tenant_id AND a.user_id=m.user_id AND a.email_message_id=m.id)
      ) SELECT id,message_at::text,stage FROM ranked WHERE stage=${stage}
        ${
          cursor
            ? sql`AND (message_at<${cursor.message_at}::timestamptz OR
          (message_at=${cursor.message_at}::timestamptz AND id>${cursor.id}::uuid))`
            : sql``
        }
        ORDER BY ranked.message_at DESC,ranked.id LIMIT 500`.execute(db)
      ).rows
      if (!page.length) break
      const current = emailIndexSources(scope, cutoff, {
        ids: page.map((m) => m.id),
        limit: 500,
        pendingOnly: false,
      })
      const valid = (
        await sql<{
          id: string
          source_hash: string
        }>`SELECT src.id,src.source_hash FROM (${current}) src
        JOIN public.email_message m ON m.id=src.id AND m.tenant_id=${scope.tenantId}::uuid AND m.user_id=${scope.userId}::uuid
        WHERE ${mailAdmitted(storedMailAdmission('m'))}`.execute(db)
      ).rows
      const hashes = new Map(valid.map((m) => [m.id, m.source_hash]))
      for (const m of page) {
        const hash = hashes.get(m.id)
        if (hash && count < 100) {
          chosen.push({ ...m, source_hash: hash })
          count++
        }
      }
      cursor = page[page.length - 1]
      if (page.length < 500) break
    }
  }
  assertCohort(chosen)
  // 1.8 S1 prerequisite: don't replace unprepared high-priority mails with lower-ranked ones.
  const missing = (
    await sql<{ id: string }>`SELECT id FROM public.email_message
    WHERE tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid
      AND id IN (${sql.join(chosen.map((m) => sql`${m.id}::uuid`))})
      AND NULLIF(btrim(body_html),'') IS NOT NULL
      AND NULLIF(btrim(body_clean_text),'') IS NULL AND NULLIF(btrim(body_text),'') IS NULL`.execute(
      db
    )
  ).rows
  if (missing.length)
    throw new Error(`PROBE_BODY_NOT_PREPARED:${missing.map((m) => m.id).join(',')}`)
  return chosen
}

export async function applyProbe(db: Kysely<Database>, scope: EmailIndexScope, manifest: Manifest) {
  assertEmailIndexReleaseOwner(scope)
  assertCohort(manifest.mails)
  if (
    manifest.card !== '8.35' ||
    manifest.test !== true ||
    manifest.tenantId !== scope.tenantId ||
    manifest.userId !== scope.userId
  )
    throw new Error('PROBE_MANIFEST_SCOPE_MISMATCH')
  const cutoff = new Date(manifest.cutoff)
  return db.transaction().execute(async (trx) => {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`email_index_release:${scope.tenantId}:${scope.userId}`},0))`.execute(
      trx
    )
    const existing = await approvals(trx, scope)
    const probes = existing.filter((a) => a.approval_origin === 'probe')
    if (probes.length) {
      if (
        probes.length === 200 &&
        probes.every((a) =>
          manifest.mails.some((m) => m.id === a.email_message_id && m.source_hash === a.source_hash)
        )
      )
        return { approved: 0, alreadyApproved: 200 }
      throw new Error('PROBE_ALREADY_EXISTS_WITH_DIFFERENT_COHORT')
    }
    if (JSON.stringify(existing) !== JSON.stringify(manifest.before))
      throw new Error('PROBE_RELEASE_BASELINE_CHANGED')
    const fresh = await selectProbe(trx, scope, cutoff)
    if (JSON.stringify(fresh) !== JSON.stringify(manifest.mails))
      throw new Error('PROBE_SELECTION_CHANGED_REPLAN')
    // FK only: admitted is neither incremented nor reset, including when today already exists.
    const day = (
      await sql<{
        day: string
      }>`SELECT (clock_timestamp() AT TIME ZONE 'UTC')::date::text AS day`.execute(trx)
    ).rows[0].day
    await sql`INSERT INTO public.email_index_release_day(tenant_id,user_id,release_day)
      VALUES(${scope.tenantId}::uuid,${scope.userId}::uuid,${day}::date) ON CONFLICT DO NOTHING`.execute(
      trx
    )
    for (const m of manifest.mails) {
      await sql`INSERT INTO public.email_index_release(tenant_id,user_id,email_message_id,source_hash,release_day,approval_origin)
        VALUES(${scope.tenantId}::uuid,${scope.userId}::uuid,${m.id}::uuid,${m.source_hash},${day}::date,'probe')`.execute(
        trx
      )
    }
    // The SAME execution predicate is the last word; a revoked source rolls back all 200.
    const allowed = (
      await sql<{ id: string }>`SELECT m.id FROM public.email_message m
      WHERE m.tenant_id=${scope.tenantId}::uuid AND m.user_id=${scope.userId}::uuid
        AND m.id IN (${sql.join(manifest.mails.map((m) => sql`${m.id}::uuid`))})
        AND ${releasedSignalMail(cutoff, 'm')}`.execute(trx)
    ).rows
    if (allowed.length !== 200) throw new Error('PROBE_CANONICAL_ADMISSION_CHANGED')
    return { approved: 200, alreadyApproved: 0 }
  })
}

export async function reportProbe(
  db: Kysely<Database>,
  scope: EmailIndexScope,
  manifest: Manifest
) {
  assertEmailIndexReleaseOwner(scope)
  assertCohort(manifest.mails)
  if (
    manifest.card !== '8.35' ||
    manifest.tenantId !== scope.tenantId ||
    manifest.userId !== scope.userId
  )
    throw new Error('PROBE_MANIFEST_SCOPE_MISMATCH')
  const ids = sql.join(manifest.mails.map((m) => sql`${m.id}::uuid`))
  const rows = (
    await sql<{
      id: string
      empty_body: boolean
      approved_at: string | null
      gate_state: string
      gate_skip_reason: string | null
      gate_decision: string | null
      gate_reason: unknown
      verdict: string | null
      classification_hash: string | null
      gate_processed_at: string | null
      embeddings: number
      units: number
      jobs: Array<{ id: string; lane: string; status: string; error_json: unknown }>
      runs: unknown[]
      attempts: Array<{
        id: string
        job_id: string | null
        run_id: string | null
        workload: string
        costs: Array<{
          currency: string
          quality: string
          amount_micros: string | null
          unknown_events: string
        }>
      }>
      unit_examples: Array<{ id: string; label_key: string; value: unknown }>
      notifications: string[]
    }>`WITH cohort AS (
    SELECT m.*,a.approved_at FROM public.email_message m
    LEFT JOIN public.email_index_release a ON a.tenant_id=m.tenant_id AND a.user_id=m.user_id
      AND a.email_message_id=m.id AND a.approval_origin='probe'
    WHERE m.tenant_id=${scope.tenantId}::uuid AND m.user_id=${scope.userId}::uuid AND m.id IN (${ids})
  ), refs AS (
    SELECT r.* FROM public.object_ref r JOIN cohort m ON m.tenant_id=r.tenant_id
      AND r.object_type='email_message' AND r.object_id=m.id
  ), jobs AS (
    SELECT j.id,j.tenant_id,j.object_ref_id,j.lane,j.status,j.error_json,j.metrics_json,j.source_hash,j.created_at,j.updated_at,j.source_job_id,j.queue_job_id,j.parent_broker_run_id
      FROM public.prepared_job j WHERE j.tenant_id=${scope.tenantId}::uuid
        AND j.object_ref_id IN (SELECT id FROM refs)
    UNION ALL
    SELECT j.id,j.tenant_id,j.object_ref_id,j.lane,j.status,j.error_json,j.metrics_json,j.source_hash,j.created_at,j.updated_at,j.source_job_id,j.queue_job_id,j.parent_broker_run_id
      FROM public.prepared_job_archive j WHERE j.tenant_id=${scope.tenantId}::uuid
        AND j.object_ref_id IN (SELECT id FROM refs)
  ), runs AS (
    SELECT p.* FROM ${pipelineRunHotAndArchiveSql()} p
      WHERE p.tenant_id=${scope.tenantId}::uuid AND p.object_type='email_message' AND p.object_id IN (${ids})
  ), units AS (
    SELECT DISTINCT r.object_id AS mail_id,u.id,u.label_key,u.value_json,u.value_object_ref_id,u.created_at
    FROM refs r ${readKnowledge('evidence').join} e ON e.tenant_id=r.tenant_id AND e.evidence_object_ref_id=r.id
    ${readKnowledge('unit').join} u ON u.tenant_id=e.tenant_id AND u.id=e.unit_id
    ${readKnowledge('head').join} h ON h.tenant_id=u.tenant_id AND h.current_unit_id=u.id AND h.exposure_state='active'
    WHERE e.source_hash=decode(r.source_hash,'hex') AND r.deleted_at IS NULL AND NOT r.no_ai_usage
      AND r.visibility_scope IN ('tenant','scope')
  ) SELECT m.id,
    (NULLIF(btrim(m.body_html),'') IS NULL AND NULLIF(btrim(m.body_text),'') IS NULL
      AND NULLIF(btrim(m.body_clean_text),'') IS NULL) AS empty_body,
    m.approved_at::text,m.gate_state,m.gate_processed_at::text,
    c.class AS verdict,c.source_hash AS classification_hash,q.gate_decision,q.reason_codes_json AS gate_reason,
    m.flags->'triage_step_status'->>'skipped_reason' AS gate_skip_reason,
    (SELECT count(*)::int FROM refs r JOIN public.prepared_chunk_embedding e
      ON e.tenant_id=r.tenant_id AND e.object_ref_id=r.id AND e.source_hash=r.source_hash
      WHERE r.object_id=m.id AND e.is_current AND e.status='ready' AND e.invalidated_at IS NULL) AS embeddings,
    (SELECT count(*)::int FROM units u WHERE u.mail_id=m.id) AS units,
    COALESCE((SELECT jsonb_agg(jsonb_build_object('id',j.id,'lane',j.lane,'status',j.status,'error_json',j.error_json,
        'metrics',j.metrics_json,'source_hash',j.source_hash,'created_at',j.created_at,'updated_at',j.updated_at))
      FROM jobs j JOIN refs r ON r.id=j.object_ref_id AND r.tenant_id=j.tenant_id WHERE r.object_id=m.id),'[]') AS jobs,
    COALESCE((SELECT jsonb_agg(jsonb_build_object('id',p.id,'lane',p.lane,'status',p.status,'error',p.last_error_code,'duration_ms',p.duration_ms))
      FROM runs p WHERE p.object_id=m.id),'[]') AS runs,
    COALESCE((SELECT jsonb_agg(jsonb_build_object('id',a.id,'job_id',a.job_id,'run_id',a.run_id,'workload',a.workload,'costs',
      COALESCE((SELECT jsonb_agg(jsonb_build_object('currency',cost.currency,'quality',cost.effective_quality,
        'amount_micros',cost.effective_amount_micros::text,'unknown_events',cost.unknown_event_count::text))
        FROM public.ai_usage_cost_projection_v1 cost WHERE cost.tenant_id=a.tenant_id AND cost.attempt_id=a.id),'[]')))
      FROM public.ai_provider_attempt a WHERE a.tenant_id=m.tenant_id AND a.started_at>=m.approved_at AND (
        EXISTS (SELECT 1 FROM jobs j JOIN refs r ON r.id=j.object_ref_id AND r.tenant_id=j.tenant_id WHERE r.object_id=m.id
          AND (a.job_id IN (j.id::text,j.source_job_id,j.queue_job_id) OR a.run_id=j.parent_broker_run_id::text))
        OR EXISTS (SELECT 1 FROM runs p WHERE p.object_id=m.id AND (a.run_id=p.id::text OR a.job_id=p.id::text))
        OR a.job_id=m.id::text)),'[]') AS attempts,
    COALESCE((SELECT jsonb_agg(sample) FROM (SELECT u.id,u.label_key,
      COALESCE(u.value_json,to_jsonb(u.value_object_ref_id)) AS value FROM units u
      WHERE u.mail_id=m.id AND u.created_at>=m.approved_at AND (u.value_json IS NOT NULL OR u.value_object_ref_id IS NOT NULL)
      ORDER BY u.created_at,u.id LIMIT 10) sample),'[]') AS unit_examples,
    COALESCE((SELECT jsonb_agg(n.id) FROM public.user_notification n WHERE n.tenant_id=m.tenant_id AND n.user_id=m.user_id
      AND n.created_at>=m.approved_at AND (n.entity_id=m.id OR n.metadata->>'email_message_id'=m.id::text)),'[]') AS notifications
    FROM cohort m LEFT JOIN public.email_index_classification c
      ON ${mailVerdictMatchesMessage('c', 'm')}
    LEFT JOIN LATERAL (SELECT q.gate_decision,q.reason_codes_json FROM public.email_qualification q
      WHERE q.tenant_id=m.tenant_id AND q.email_id=m.id ORDER BY q.processed_at DESC LIMIT 1) q ON true
    ORDER BY m.id`.execute(db)
  ).rows
  const current = (
    await emailIndexSources(scope, new Date(manifest.cutoff), {
      ids: manifest.mails.map((m) => m.id),
      limit: 200,
      pendingOnly: false,
    }).execute(db)
  ).rows
  const eligible = new Map(current.map((m) => [m.id, m.source_hash]))
  const after = await approvals(db, scope)
  const beforeKeys = new Set(manifest.before.map((a) => `${a.email_message_id}:${a.source_hash}`))
  const selected = new Map(manifest.mails.map((m) => [m.id, m.source_hash]))
  const outsideNew = after.filter(
    (a) =>
      !beforeKeys.has(`${a.email_message_id}:${a.source_hash}`) &&
      selected.get(a.email_message_id) !== a.source_hash
  )
  const outsideProbes = after.filter(
    (a) => a.approval_origin === 'probe' && selected.get(a.email_message_id) !== a.source_hash
  )
  const uniqueAttempts = new Map(rows.flatMap((r) => r.attempts).map((a) => [a.id, a]))
  const costs: Record<string, number> = {}
  let unknownCalls = 0
  for (const a of uniqueAttempts.values()) {
    if (!a.costs.length || a.costs.some((c) => c.quality === 'unknown' || c.amount_micros === null))
      unknownCalls++
    for (const c of a.costs)
      if (c.amount_micros !== null)
        costs[c.currency] = (costs[c.currency] ?? 0) + Number(c.amount_micros) / 1e6
  }
  const examples = rows
    .filter((r) => eligible.get(r.id) === selected.get(r.id))
    .flatMap((r) => r.unit_examples.map((u) => ({ mail_id: r.id, ...u })))
    .filter((u, i, all) => all.findIndex((v) => v.id === u.id) === i)
    .slice(0, 10)
  const mails = rows.map((r) => {
    const reasons: string[] = []
    if (!r.attempts.length) reasons.push('NO_ATTRIBUTED_NEW_PROVIDER_ATTEMPTS_COST_NOT_PROVEN_ZERO')
    if (!r.approved_at) reasons.push('NOT_APPROVED')
    if (eligible.get(r.id) !== selected.get(r.id)) reasons.push('SOURCE_CHANGED_OR_ACCESS_REVOKED')
    const gateOutcome =
      r.gate_decision ??
      (r.gate_state === 'skipped' && r.gate_skip_reason ? `skipped:${r.gate_skip_reason}` : null)
    if (!gateOutcome) reasons.push(`GATE_${r.gate_state.toUpperCase()}`)
    if (!r.embeddings) reasons.push('NO_CURRENT_EMBEDDING')
    if (!r.units)
      reasons.push(
        ...r.jobs.filter((j) => j.error_json).map((j) => JSON.stringify(j.error_json)),
        'NO_CURRENT_UNITS'
      )
    return {
      ...r,
      gateOutcome,
      sourceCurrent: eligible.get(r.id) === selected.get(r.id),
      unit_examples: undefined,
      stage: manifest.mails.find((m) => m.id === r.id)!.stage,
      reasons,
    }
  })
  const settingsAfter = await settings(db, scope),
    daysAfter = await days(db, scope)
  // Include every notification in the time window as potential evidence, without claiming
  // concurrent owner activity was caused by the probe. Exact mail-linked IDs remain separate.
  const notificationsInWindow = (
    await sql`SELECT id,entity_type,entity_id,created_at FROM public.user_notification
    WHERE tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid
      AND created_at>=${manifest.plannedAt}::timestamptz ORDER BY created_at,id`.execute(db)
  ).rows
  const infoEntries = (
    await sql`SELECT hat_id,source_type,source_id,prepared_at,state FROM public.prepared_feed_item
    WHERE tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid
      AND source_type='email_message' AND source_id IN (${ids})
      AND prepared_at>=${manifest.plannedAt}::timestamptz ORDER BY source_id,hat_id`.execute(db)
  ).rows
  return {
    card: '8.35',
    step: 'S7',
    test: true,
    measuredAt: new Date().toISOString(),
    tenantId: scope.tenantId,
    userId: scope.userId,
    manifest,
    count: rows.length,
    emptyBodyCount: rows.filter((r) => r.empty_body).length,
    emptyBodyIds: rows.filter((r) => r.empty_body).map((r) => r.id),
    mails,
    examples,
    examplesMissing: Math.max(0, 10 - examples.length),
    costs: {
      known: costs,
      knownPer1000: uniqueAttempts.size
        ? Object.fromEntries(
            Object.entries(costs).map(([currency, total]) => [currency, total * 5])
          )
        : null,
      calls: uniqueAttempts.size,
      unknownCalls,
      unknownEventCalls: [...uniqueAttempts.values()].filter((a) =>
        a.costs.some((c) => Number(c.unknown_events) > 0)
      ).length,
      attribution:
        'Distinct ai_provider_attempt IDs through mail job_id / pipeline run_id / prepared job parent run; since approval; quality and currency retained per attempt. Missing cost rows count as unknown, never zero.',
    },
    outsideNew,
    outsideProbes,
    settingsBefore: manifest.settingsBefore,
    settingsAfter,
    daysBefore: manifest.daysBefore,
    daysAfter,
    notificationsInWindow,
    infoEntries,
    notificationIds: [...new Set(rows.flatMap((r) => r.notifications))],
    gateMissingAfter24h: rows
      .filter(
        (r) =>
          r.approved_at &&
          Date.now() - new Date(r.approved_at).getTime() >= 86400000 &&
          !(r.gate_decision || (r.gate_state === 'skipped' && r.gate_skip_reason))
      )
      .map((r) => r.id),
    complete:
      rows.length === 200 &&
      mails.every((r) => r.approved_at && r.sourceCurrent && r.gateOutcome && r.embeddings > 0) &&
      examples.length === 10 &&
      outsideNew.length === 0 &&
      outsideProbes.length === 0,
    databaseCallsPerMail: null,
    databaseCallsReason:
      'Runtime per-mail query telemetry is not stored; report queries are not processing queries.',
  }
}

export function renderProbeReport(report: Awaited<ReturnType<typeof reportProbe>>) {
  const cell = (value: unknown) =>
    (typeof value === 'string' ? value : (JSON.stringify(value) ?? ''))
      .replaceAll('|', '\\|')
      .replaceAll('\n', ' ')
  return [
    'KARTE: 8.35',
    'SCHRITT: S7',
    '',
    'TEST 8.35 — Probelauf',
    '',
    `Stand: ${report.measuredAt}; Mails: ${report.count}/200; Bericht vollständig: ${report.complete}.`,
    `Mails without content: ${report.emptyBodyCount}; IDs: ${cell(report.emptyBodyIds)}.`,
    `Bekannte Kosten je 1.000: ${cell(report.costs.knownPer1000)}; zugeordnete Aufrufe: ${report.costs.calls}; unbekannte Kosten: ${report.costs.unknownCalls} Aufrufe.`,
    'Währungen werden getrennt, Schätzungen und bestätigte Werte stehen je Aufruf im JSON-Bericht. Keine zugeordneten Aufrufe sind kein Nachweis kostenloser Verarbeitung.',
    `Neue Freigaben außerhalb der Auswahl: ${report.outsideNew.length}; Probe-Zeilen außerhalb: ${report.outsideProbes.length}; nach 24h ohne Gate-Ergebnis: ${report.gateMissingAfter24h.length}.`,
    `Datenbank-Aufrufe je Mail: nicht gemessen. ${report.databaseCallsReason}`,
    '',
    '| Mail-ID | Stufe | Urteil | Gate-Ergebnis | aktuelle Einbettungen | Einheiten | Grund / offene Punkte |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    ...report.mails.map(
      (m) =>
        `| ${[m.id, m.stage === 0 ? 'gesendet' : 'beantwortet empfangen', m.verdict, m.gateOutcome, m.embeddings, m.units, m.reasons].map(cell).join(' | ')} |`
    ),
    '',
    `Gelernte Beispiele: ${report.examples.length}/10. Fehlende Beispiele: ${report.examplesMissing}.`,
    '',
    ...report.examples.map(
      (e) => `- ${cell(e.mail_id)} / ${cell(e.id)} / ${cell(e.label_key)}: ${cell(e.value)}`
    ),
    '',
    `Info-Einträge (Schlüssel): ${cell(report.infoEntries)}`,
    `Glocken-IDs mit Mail-Bezug: ${cell(report.notificationIds)}`,
    'Alle Glocken-Einträge im Zeitfenster stehen zusätzlich im JSON, ohne fremde parallele Arbeit der Probe zuzurechnen.',
    '',
  ].join('\n')
}

function option(name: string) {
  const at = process.argv.indexOf(name)
  return at < 0 ? undefined : process.argv[at + 1]
}
async function main() {
  const mode = process.argv[2]
  if (!['plan', 'apply', 'report'].includes(mode))
    throw new Error('Usage: plan|apply|report --user-id UUID --manifest FILE [--output FILE]')
  const userId = option('--user-id'),
    file = option('--manifest')
  if (!userId || !/^[a-f0-9-]{36}$/i.test(userId) || !file)
    throw new Error('USER_AND_MANIFEST_REQUIRED')
  const url = new URL(process.env.DATABASE_URL ?? 'invalid:')
  if (!['127.0.0.1', 'localhost'].includes(url.hostname) || url.port !== '55322')
    throw new Error('DEMO_DATABASE_REQUIRED')
  const cutoff = new Date(process.env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC ?? '')
  if (!Number.isFinite(cutoff.getTime())) throw new Error('CANONICAL_CUTOFF_REQUIRED')
  const [{ getDatabase, closeDatabase }, { runWithDatabaseTenantContext }] = await Promise.all([
    import('../config/database'),
    import('../services/DatabaseTenantContext'),
  ])
  const scope = { tenantId: OWNER_TENANT, userId }
  try {
    await runWithDatabaseTenantContext(
      { ...scope, tenantRole: 'worker', isPlatformAdmin: false },
      async () => {
        const db = getDatabase()
        const owner = await db
          .selectFrom('user_profiles')
          .select('user_id')
          .where('tenant_id', '=', scope.tenantId)
          .where('user_id', '=', userId)
          .where('is_active', '=', true)
          .executeTakeFirst()
        if (!owner) throw new Error('ACTIVE_OWNER_PROFILE_REQUIRED')
        if (mode === 'plan') {
          const manifest = await db
            .transaction()
            .setIsolationLevel('repeatable read')
            .execute(async (trx) => {
              await sql`SET TRANSACTION READ ONLY`.execute(trx)
              const before = await approvals(trx, scope)
              if (before.some((a) => a.approval_origin === 'probe'))
                throw new Error('PROBE_ALREADY_EXISTS_USE_ORIGINAL_MANIFEST')
              return {
                card: '8.35' as const,
                test: true as const,
                ...scope,
                cutoff: cutoff.toISOString(),
                plannedAt: new Date().toISOString(),
                mails: await selectProbe(trx, scope, cutoff),
                before,
                settingsBefore: await settings(trx, scope),
                daysBefore: await days(trx, scope),
              }
            })
          await writeFile(file, JSON.stringify(manifest, null, 2) + '\n', {
            flag: 'wx',
            mode: 0o600,
          })
          console.log('TEST 8.35: planned 100 sent + 100 answered; no writes to database')
        } else {
          const manifest = JSON.parse(await readFile(file, 'utf8')) as Manifest
          if (
            manifest.tenantId !== scope.tenantId ||
            manifest.userId !== scope.userId ||
            manifest.cutoff !== cutoff.toISOString()
          )
            throw new Error('MANIFEST_SCOPE_OR_CUTOFF_MISMATCH')
          if (mode === 'apply') console.log(JSON.stringify(await applyProbe(db, scope, manifest)))
          else {
            const output = option('--output')
            if (!output) throw new Error('PRIVATE_REPORT_OUTPUT_REQUIRED')
            const report = await db
              .transaction()
              .setIsolationLevel('repeatable read')
              .execute(async (trx) => {
                await sql`SET TRANSACTION READ ONLY`.execute(trx)
                return reportProbe(trx, scope, manifest)
              })
            await writeFile(output + '.md', renderProbeReport(report), { flag: 'wx', mode: 0o600 })
            await writeFile(output, JSON.stringify(report, null, 2) + '\n', {
              flag: 'wx',
              mode: 0o600,
            })
            console.log(
              JSON.stringify({
                mails: report.count,
                complete: report.complete,
                unknownCalls: report.costs.unknownCalls,
              })
            )
          }
        }
      }
    )
  } finally {
    await closeDatabase()
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : 'PROBE_FAILED')
    process.exitCode = 1
  })
}
