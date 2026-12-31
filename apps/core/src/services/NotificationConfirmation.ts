import { sql, type Kysely } from 'kysely'

/**
 * Confirm-before-bell (13.11.2026 addendum "Erst bestaetigen, dann Glocke").
 *
 * One gate in front of the bell's error producers (NotificationService.notifyProviderKeyIssue,
 * upsertIntegrationIssue, syncPipelineFindings). A first failure is only *held*: it is recorded as a
 * pending error (user_settings row, never a bell row) and shown in Prozesse. It reaches the bell when
 * the same cause still fails once the source's wait has passed, with no success in between. A cause
 * that clears first is marked cleared and logged; nothing is dropped silently.
 *
 * Errors the owner has to act on now (reconnect, billing/402, quota, invalid/missing credential,
 * budget, stopped sync) never come through here.
 *
 * Measured defaults: internal notes
 */
export type BellConfirmSource = 'provider_outage' | 'integration_sync' | 'pipeline_finding'

/** Platform runtime setting key per source (Admin > Runtime), value in minutes; 0 switches the wait off. */
export const BELL_CONFIRM_SETTING_KEYS: Readonly<Record<BellConfirmSource, string>> = {
  provider_outage: 'BELL_CONFIRM_PROVIDER_MINUTES',
  integration_sync: 'BELL_CONFIRM_INTEGRATION_MINUTES',
  pipeline_finding: 'BELL_CONFIRM_PIPELINE_MINUTES',
}
export const BELL_CONFIRM_DEFAULT_MINUTES: Readonly<Record<BellConfirmSource, number>> = {
  provider_outage: 20,
  integration_sync: 30,
  pipeline_finding: 10,
}
/** Findings that are single-sample and flap-prone (measured). All others carry their own window. */
export const BELL_CONFIRM_PIPELINE_CODES: ReadonlySet<string> = new Set([
  'queue', 'pipeline', 'failures', 'mail_sync_silence',
])
/** Listed on the Prozesse page next to the waits. Never gated. */
export const BELL_CONFIRM_IMMEDIATE = [
  'reconnect_required', 'billing_402', 'quota_exhausted', 'credential_invalid_or_missing',
  'ai_budget', 'sync_stopped', 'worker_stalled',
] as const

export function bellConfirmWaitMinutes(
  source: BellConfirmSource, env: NodeJS.ProcessEnv = process.env
): number {
  const raw = env[BELL_CONFIRM_SETTING_KEYS[source]]
  if (raw === undefined || raw.trim() === '') return BELL_CONFIRM_DEFAULT_MINUTES[source]
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 && value <= 1440 ? Math.floor(value) : BELL_CONFIRM_DEFAULT_MINUTES[source]
}

export type PendingCondition =
  | { kind: 'provider'; provider: string; credential_id: string | null }
  | { kind: 'sync'; account_id: string; product: 'mail' | 'calendar' | 'contacts' | null }
  | { kind: 'finding'; code: string; finding_key: string; scope: string; environment: string }

export interface PendingErrorRecord {
  version: 1
  source: BellConfirmSource
  cause_key: string
  state: 'pending' | 'confirmed' | 'cleared'
  wait_minutes: number
  first_seen_at: string
  last_seen_at: string
  seen_count: number
  title: string
  title_en?: string
  href: string
  cond: PendingCondition
  confirmed_at?: string
  cleared_at?: string
  /** Minutes from first observation to the first success that cleared the cause (when measurable). */
  cleared_after_minutes?: number
}

export const PENDING_KEY_PREFIX = 'notification_pending.v1:'
const RETAIN_MS = 7 * 24 * 60 * 60 * 1000
const pendingKey = (causeKey: string) => `${PENDING_KEY_PREFIX}${causeKey}`

export type GateResult = { action: 'deliver' } | { action: 'hold' } | { action: 'refresh_open'; openId: string }

async function readRecord(
  db: Kysely<any>, tenantId: string, userId: string, causeKey: string
): Promise<PendingErrorRecord | null> {
  const row = await db.selectFrom('user_settings').select('value')
    .where('tenant_id', '=', tenantId).where('user_id', '=', userId).where('key', '=', pendingKey(causeKey))
    .executeTakeFirst()
  const value = row?.value as PendingErrorRecord | undefined
  return value && value.version === 1 ? value : null
}

async function writeRecord(
  db: Kysely<any>, tenantId: string, userId: string, record: PendingErrorRecord
): Promise<void> {
  await db.insertInto('user_settings').values({
    tenant_id: tenantId, user_id: userId, key: pendingKey(record.cause_key), value: record as any, is_encrypted: false,
  }).onConflict(oc => oc.columns(['tenant_id', 'user_id', 'key'])
    .doUpdateSet({ value: record as any, updated_at: new Date() })).execute()
}

/**
 * Time of the first success that clears the condition after `since`, or null while it still holds.
 * Keep the provider-attempt predicate aligned with NotificationService.resolveRecoveredProviderIssues.
 * Sync: a successful sync_run of the account. A pipeline finding is cleared by its own observer, never here.
 */
export async function conditionClearedAt(
  db: Kysely<any>, tenantId: string, cond: PendingCondition, since: Date
): Promise<Date | null> {
  if (cond.kind === 'provider') {
    const row = (await sql<{ ended_at: Date | string | null }>`
      SELECT min(o.ended_at) AS ended_at FROM ai_provider_attempt a
      JOIN ai_provider_attempt_outcome o ON o.tenant_id = a.tenant_id AND o.attempt_id = a.id
      WHERE a.tenant_id = ${tenantId}::uuid AND a.provider_key = ${cond.provider}
        AND (${cond.credential_id}::uuid IS NULL OR a.credential_id = ${cond.credential_id}::uuid)
        AND a.started_at > ${since} AND o.ended_at > ${since}
        AND o.terminal_status = 'succeeded' AND (NOT a.stream_requested OR o.stream_completed IS TRUE)
        AND (o.http_status IS NULL OR o.http_status BETWEEN 200 AND 299)`.execute(db)).rows[0]
    return row?.ended_at ? new Date(row.ended_at) : null
  }
  if (cond.kind === 'sync') {
    const row = (await sql<{ finished_at: Date | string | null }>`
      SELECT min(s.finished_at) AS finished_at FROM sync_run s
      WHERE s.tenant_id = ${tenantId}::uuid AND s.integration_account_id = ${cond.account_id}::uuid
        AND s.status = 'success' AND s.finished_at > ${since}
        AND (${cond.product}::text IS NULL OR s.product::text = ${cond.product}::text)`.execute(db)).rows[0]
    return row?.finished_at ? new Date(row.finished_at) : null
  }
  return null
}

const minutes = (from: Date | string, to: Date) => Math.round((to.getTime() - new Date(from).getTime()) / 6000) / 10

/**
 * The single confirmation rule. Call once per (recipient, cause) right before an error would be
 * written to the bell; `deliver` continues the producer's existing path, `hold` stops it.
 */
export async function gateBellError(db: Kysely<any>, input: {
  source: BellConfirmSource
  tenantId: string
  userId: string
  /** Stable per cause (no time buckets). A notice with this key, or `<key>:...`, counts as the open notice. */
  causeKey: string
  title: string
  titleEn?: string
  href: string
  cond: PendingCondition
  now?: Date
  env?: NodeJS.ProcessEnv
}): Promise<GateResult> {
  const now = input.now ?? new Date()
  const wait = bellConfirmWaitMinutes(input.source, input.env)
  if (wait <= 0) return { action: 'deliver' }

  // One open notice per cause: an open notice for this cause is already confirmed.
  const open = await db.selectFrom('user_notification').select('id')
    .where('tenant_id', '=', input.tenantId).where('user_id', '=', input.userId)
    .where('resolved_at', 'is', null)
    .where(sql<boolean>`(dedupe_key = ${input.causeKey} OR left(dedupe_key, ${input.causeKey.length + 1}) = ${input.causeKey + ':'})`)
    .limit(1).executeTakeFirst()
  if (open) return { action: 'refresh_open', openId: open.id as string }

  const record = await readRecord(db, input.tenantId, input.userId, input.causeKey)
  const fresh = (): PendingErrorRecord => ({
    version: 1, source: input.source, cause_key: input.causeKey, state: 'pending', wait_minutes: wait,
    first_seen_at: now.toISOString(), last_seen_at: now.toISOString(), seen_count: 1,
    title: input.title, ...(input.titleEn ? { title_en: input.titleEn } : {}), href: input.href, cond: input.cond,
  })
  const log = (event: string, extra: Record<string, unknown> = {}) => console.info('[bell-confirm]', {
    event, source: input.source, tenant_id: input.tenantId, user_id: input.userId, cause: input.causeKey, wait_minutes: wait, ...extra,
  })

  if (!record || record.state !== 'pending') {
    await writeRecord(db, input.tenantId, input.userId, fresh())
    log('held')
    return { action: 'hold' }
  }
  const since = new Date(record.first_seen_at)
  const clearedAt = await conditionClearedAt(db, input.tenantId, record.cond, since)
  if (clearedAt) {
    // The earlier failure cleared by itself and this is a new episode: log the old one, start over.
    log('cleared_before_confirm', { cleared_after_minutes: minutes(record.first_seen_at, clearedAt), seen_count: record.seen_count })
    await writeRecord(db, input.tenantId, input.userId, fresh())
    return { action: 'hold' }
  }
  if (now.getTime() - since.getTime() >= wait * 60_000) {
    await writeRecord(db, input.tenantId, input.userId, {
      ...record, state: 'confirmed', last_seen_at: now.toISOString(), seen_count: record.seen_count + 1,
      confirmed_at: now.toISOString(), wait_minutes: wait,
    })
    log('confirmed', { held_minutes: minutes(record.first_seen_at, now), seen_count: record.seen_count + 1 })
    return { action: 'deliver' }
  }
  await writeRecord(db, input.tenantId, input.userId, {
    ...record, last_seen_at: now.toISOString(), seen_count: record.seen_count + 1, title: input.title,
    ...(input.titleEn ? { title_en: input.titleEn } : {}),
  })
  return { action: 'hold' }
}

/**
 * Periodic step (existing five-minute monitor): mark pending provider/sync errors whose cause has
 * cleared, and drop records untouched for 7 days. Cleared records stay listed in Prozesse for 24 h.
 */
export async function reconcilePendingErrors(db: Kysely<any>, tenantId: string, now = new Date()): Promise<{ cleared: number; expired: number }> {
  const rows = await db.selectFrom('user_settings').select(['id', 'user_id', 'value', 'updated_at'])
    .where('tenant_id', '=', tenantId).where(sql<boolean>`left(key, ${PENDING_KEY_PREFIX.length}) = ${PENDING_KEY_PREFIX}`).execute()
  let cleared = 0
  let expired = 0
  for (const row of rows) {
    const record = row.value as PendingErrorRecord
    if (!record || record.version !== 1) continue
    if (now.getTime() - new Date(record.last_seen_at).getTime() > RETAIN_MS) {
      await db.deleteFrom('user_settings').where('id', '=', row.id).execute()
      expired += 1
      if (record.state === 'pending') console.info('[bell-confirm]', { event: 'expired_unconfirmed', tenant_id: tenantId, cause: record.cause_key, seen_count: record.seen_count })
      continue
    }
    if (record.state !== 'pending' || record.cond.kind === 'finding') continue
    const clearedAt = await conditionClearedAt(db, tenantId, record.cond, new Date(record.first_seen_at))
    if (!clearedAt) continue
    await writeRecord(db, tenantId, row.user_id as string, {
      ...record, state: 'cleared', cleared_at: now.toISOString(), cleared_after_minutes: minutes(record.first_seen_at, clearedAt),
    })
    console.info('[bell-confirm]', { event: 'cleared_before_confirm', source: record.source, tenant_id: tenantId,
      cause: record.cause_key, cleared_after_minutes: minutes(record.first_seen_at, clearedAt), seen_count: record.seen_count })
    cleared += 1
  }
  return { cleared, expired }
}

/** Pending findings of one observer pass that are gone (measured) are cleared here. */
export async function clearPendingFindings(db: Kysely<any>, input: {
  scope: string; environment: string; tenantId?: string; recipientUserId?: string
  presentKeys: ReadonlySet<string>; measuredCodes: readonly string[]; measuredKeys: readonly string[]; now?: Date
}): Promise<void> {
  const now = input.now ?? new Date()
  let query = db.selectFrom('user_settings').select(['user_id', 'tenant_id', 'value'])
    .where(sql<boolean>`left(key, ${PENDING_KEY_PREFIX.length}) = ${PENDING_KEY_PREFIX}`)
    .where(sql<boolean>`value->>'state' = 'pending' AND value->'cond'->>'kind' = 'finding'
      AND value->'cond'->>'scope' = ${input.scope} AND value->'cond'->>'environment' = ${input.environment}`)
  if (input.tenantId) query = query.where('tenant_id', '=', input.tenantId)
  if (input.recipientUserId) query = query.where('user_id', '=', input.recipientUserId)
  for (const row of await query.execute()) {
    const record = row.value as PendingErrorRecord
    const cond = record.cond as Extract<PendingCondition, { kind: 'finding' }>
    if (input.presentKeys.has(cond.finding_key)) continue
    if (!input.measuredCodes.includes(cond.code) && !input.measuredKeys.includes(cond.finding_key)) continue
    await writeRecord(db, row.tenant_id as string, row.user_id as string, {
      ...record, state: 'cleared', cleared_at: now.toISOString(), cleared_after_minutes: minutes(record.first_seen_at, now),
    })
    console.info('[bell-confirm]', { event: 'cleared_before_confirm', source: record.source, tenant_id: row.tenant_id,
      cause: record.cause_key, cleared_after_minutes: minutes(record.first_seen_at, now), seen_count: record.seen_count })
  }
}

export interface PendingErrorView {
  source: BellConfirmSource
  state: 'pending' | 'cleared'
  title: string
  title_en: string | null
  href: string
  wait_minutes: number
  first_seen_at: string
  last_seen_at: string
  seen_count: number
  cleared_at: string | null
}

/** Prozesse page: unconfirmed errors of this recipient (pending, plus self-cleared in the last 24 h). */
export async function readPendingErrors(
  db: Kysely<any>, tenantId: string, userId: string, now = new Date()
): Promise<PendingErrorView[]> {
  const rows = await db.selectFrom('user_settings').select('value')
    .where('tenant_id', '=', tenantId).where('user_id', '=', userId)
    .where(sql<boolean>`left(key, ${PENDING_KEY_PREFIX.length}) = ${PENDING_KEY_PREFIX}`)
    .where(sql<boolean>`value->>'state' IN ('pending','cleared')`).execute()
  return (rows.map(row => row.value as PendingErrorRecord)
    .filter(r => r.state === 'pending' ||
      (r.cleared_at !== undefined && now.getTime() - new Date(r.cleared_at).getTime() <= 24 * 3_600_000))
    .map(r => ({
      source: r.source, state: r.state as 'pending' | 'cleared', title: r.title, title_en: r.title_en ?? null, href: r.href,
      wait_minutes: r.wait_minutes, first_seen_at: r.first_seen_at, last_seen_at: r.last_seen_at,
      seen_count: r.seen_count, cleared_at: r.cleared_at ?? null,
    }))
    .sort((a, b) => a.first_seen_at.localeCompare(b.first_seen_at)))
}
