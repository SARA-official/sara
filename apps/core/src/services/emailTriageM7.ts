import { createHash } from 'node:crypto'
import { hostname } from 'node:os'
import { sql, type Kysely, type Transaction } from 'kysely'
import { z } from 'zod'
import type { Database } from '../config/database'
import { getCapturedRuntimeEnvironmentIfPresent } from '../config/runtimeEnvironment'
import { getRuntimeHeartbeatQueueName } from '../queues/runtimeQueueNames'
import { AIBudgetPolicyEditService } from '../ai-runtime/usage/budget/AIBudgetPolicyEditService'
import { emailGateSettingsLockIdentity } from './EmailGateSettingsMutationService'
import { emailMessageKindSql } from './MailIdentityService'
import { mailboxProcessingSourcePredicate } from './MailboxReadAccess'
import { getRuntimeBuildMetadata } from './RuntimeInstanceHeartbeatService'
import { loadEmailM7Signals, type EmailM7Signals } from './emailTriageM7Signals'

export const M7_CATEGORY_LABELS: Readonly<Record<string, string>> = {
  customer: 'Kunde', supplier: 'Lieferant', partner: 'Partner', private: 'privat',
  newsletter: 'Newsletter', spam: 'Spam', unclear: 'unklar',
}
export const M7_CATEGORIES: readonly string[] = Object.freeze(Object.keys(M7_CATEGORY_LABELS))
export const M7_VERSION = 'm7.v1' as const
const SETTINGS_KEY = 'email_triage'
const ACTIVATION_KEY = 'email_triage_m7_activation'
const DAY_KEY = 'email_triage_m7_day:'
const DEFAULT_MAIL_LIMIT = 10
const MAX_MAIL_LIMIT = 10000
const object = (value: unknown): Record<string, any> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {}
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

export const emailM7ConditionsSchema = z.object({
  written_to_sender: z.boolean(), contact: z.boolean(), not_bulk: z.boolean(),
  spam_below: z.number().finite().nullable(), intents: z.array(z.string().trim().min(1)).max(20),
  importance_min: z.number().finite().min(0).max(100).nullable(),
  // M2 is an exclusion, not an optional instruction that can reopen hidden mail.
  not_hidden: z.literal(true),
})
export const emailM7SettingsPatchSchema = z.object({
  enabled: z.boolean().optional(), instruction: z.string().max(12000).optional(),
  daily_mail_limit: z.number().int().min(1).max(MAX_MAIL_LIMIT).optional(),
  conditions: emailM7ConditionsSchema.partial().optional(),
})

export interface EmailM7Settings {
  enabled: boolean
  configured: boolean
  enabled_at: string | null
  enabled_build_sha: string | null
  instruction: string
  daily_mail_limit: number
  conditions: z.infer<typeof emailM7ConditionsSchema>
}
export function normalizeM7Settings(value: unknown): EmailM7Settings {
  const v = object(value)
  const defaults = { written_to_sender: true, contact: false, not_bulk: true,
    spam_below: null, intents: [], importance_min: null, not_hidden: true } as const
  const conditions = emailM7ConditionsSchema.safeParse({ ...defaults, ...object(v.conditions), not_hidden: true })
  if (!conditions.success) throw new Error('EMAIL_M7_INVALID_STORED_CONDITIONS')
  return {
    enabled: v.enabled === true,
    configured: v.configured === true || v.enabled === true,
    enabled_at: typeof v.enabled_at === 'string' && Number.isFinite(Date.parse(v.enabled_at)) ? v.enabled_at : null,
    enabled_build_sha: typeof v.enabled_build_sha === 'string' && /^[a-f0-9]{40}$/.test(v.enabled_build_sha) ? v.enabled_build_sha : null,
    instruction: typeof v.instruction === 'string' ? v.instruction : '',
    daily_mail_limit: Number.isSafeInteger(v.daily_mail_limit) && v.daily_mail_limit > 0 && v.daily_mail_limit <= MAX_MAIL_LIMIT ? v.daily_mail_limit : DEFAULT_MAIL_LIMIT,
    conditions: conditions.data,
  }
}

export interface EmailM7Assessment {
  version: typeof M7_VERSION
  status: 'ready' | 'classified' | 'not_selected' | 'daily_limit' | 'awaiting_restart' | 'outside_cohort' | 'unavailable'
  selected: boolean
  reason_codes: string[]
  t0: string | null
  build_sha: string | null
  config_hash: string
  source_hash?: string
  signals?: EmailM7Signals
  category?: string
  category_source?: 'relationship' | 'model'
  preview: boolean
}

/** Shared by the actual admission and the complete seven-day selection preview. */
export function evaluateEmailM7Conditions(settings: EmailM7Settings, facts: EmailM7Signals) {
  const c = settings.conditions
  const reasons: string[] = []
  if (facts.hidden) reasons.push('hidden')
  if (facts.facts.hidden_unknown === true) reasons.push('hidden_unknown')
  if (c.written_to_sender && !facts.sender_email) reasons.push('sender_unknown')
  else if (c.written_to_sender && !facts.prior_outbound) reasons.push('no_authorized_stored_sent_evidence')
  if (c.contact && !facts.contact_found) reasons.push('no_readable_contact')
  if (c.not_bulk && facts.non_bulk !== true) reasons.push(facts.non_bulk === null ? 'bulk_unknown' : 'bulk')
  if (c.spam_below !== null && (facts.spam_score === null || facts.spam_score >= c.spam_below)) reasons.push(facts.spam_score === null ? 'spam_unknown' : 'spam_above_limit')
  if (c.intents.length && (facts.intent === null || !c.intents.includes(facts.intent))) reasons.push(facts.intent === null ? 'intent_unknown' : 'intent_not_selected')
  if (c.importance_min !== null && (facts.importance_score === null || facts.importance_score < c.importance_min)) reasons.push(facts.importance_score === null ? 'importance_unknown' : 'importance_below_limit')
  return { selected: reasons.length === 0, reason_codes: reasons, unknown: reasons.some(reason => reason.endsWith('_unknown')) }
}

async function readValue(db: Kysely<Database> | Transaction<Database>, tenantId: string, userId: string, key: string) {
  const row = await db.selectFrom('user_settings').select('value').where('tenant_id', '=', tenantId)
    .where('user_id', '=', userId).where('key', '=', key).executeTakeFirst()
  if (row && key !== SETTINGS_KEY && object(row.value).version !== M7_VERSION) throw new Error('EMAIL_M7_INVALID_STORED_STATE')
  return object(row?.value)
}
async function writeValue(db: Transaction<Database>, tenantId: string, userId: string, key: string, value: object) {
  await db.insertInto('user_settings').values({ tenant_id: tenantId, user_id: userId, key, value: value as any, is_encrypted: false })
    .onConflict(oc => oc.columns(['tenant_id', 'user_id', 'key']).doUpdateSet({ value: value as any, updated_at: new Date() })).execute()
}
async function lock(db: Transaction<Database>, tenantId: string, userId: string, key: string) {
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${emailGateSettingsLockIdentity({ tenantId, userId, settingsKey: key })},0))`.execute(db)
}

/** One existing settings row; clients cannot provide or rewrite the enable timestamp. */
export async function saveEmailM7TriageSettings<T extends { m7?: EmailM7Settings }>(db: Kysely<Database>, input: {
  tenantId: string; userId: string; patch: Record<string, unknown>; normalize: (value: unknown) => T
}): Promise<T> {
  return db.transaction().execute(async trx => {
    await lock(trx, input.tenantId, input.userId, SETTINGS_KEY)
    const stored = await readValue(trx, input.tenantId, input.userId, SETTINGS_KEY)
    const current = normalizeM7Settings(stored.m7)
    const patch = object(input.patch.m7)
    const nextM7 = normalizeM7Settings({ ...current, ...patch, conditions: { ...current.conditions, ...object(patch.conditions) } })
    if (Object.keys(patch).length) nextM7.configured = true
    // Re-enabling resumes an existing cohort. If no cohort exists, a later worker start must
    // prove that this explicit opt-in already existed when it started.
    nextM7.enabled_at = current.enabled_at
    nextM7.enabled_build_sha = current.enabled_build_sha
    if (!nextM7.enabled && current.enabled) {
      const start = activation(await readValue(trx, input.tenantId, input.userId, ACTIVATION_KEY))
        ?? await findEnabledWorkerStart(trx, current)
      if (start) await writeValue(trx, input.tenantId, input.userId, ACTIVATION_KEY, start)
      else { nextM7.enabled_at = null; nextM7.enabled_build_sha = null }
    }
    if (nextM7.enabled && !current.enabled) {
      nextM7.enabled_at = new Date().toISOString()
      nextM7.enabled_build_sha = getRuntimeBuildMetadata().build_commit
    }
    const switches = Object.hasOwn(patch, 'enabled')
      ? (nextM7.enabled ? { enabled: true, ai_step_enabled: true } : current.enabled ? { ai_step_enabled: false } : {})
      : {}
    const next = input.normalize({ ...stored, ...input.patch, ...switches, m7: nextM7 })
    await writeValue(trx, input.tenantId, input.userId, SETTINGS_KEY, next)
    return next
  })
}

interface M7Activation { version: typeof M7_VERSION; t0: string; build_sha: string; runtime_instance_id: string }
function activation(value: Record<string, any>): M7Activation | null {
  return value.version === M7_VERSION && typeof value.t0 === 'string' && Number.isFinite(Date.parse(value.t0))
    && typeof value.build_sha === 'string' && /^[a-f0-9]{40}$/.test(value.build_sha) && typeof value.runtime_instance_id === 'string'
    ? value as M7Activation : null
}

/** A settings save is not T0. The first durable enrich-worker startup of the opted-in build
 * after that save is. Historical stopped heartbeat rows still prove that original start. */
async function findEnabledWorkerStart(db: Kysely<Database> | Transaction<Database>, settings: EmailM7Settings): Promise<M7Activation | null> {
  const environment = getCapturedRuntimeEnvironmentIfPresent()
  if (!environment || !settings.enabled_at || !settings.enabled_build_sha) return null
  const runtime = await db.selectFrom('runtime_instance_heartbeat').select(['instance_id', 'started_at'])
    .where('hostname', '=', hostname()).where('runtime_role', '=', 'core_worker')
    .where('status', 'in', ['running', 'stopping', 'stopped'])
    .where('started_at', '>=', new Date(settings.enabled_at))
    .where(sql<boolean>`config->>'build_commit'=${settings.enabled_build_sha}`)
    .where(sql<boolean>`config->>'runtime_environment'=${environment}`)
    .where(sql<boolean>`queues @> ARRAY[${getRuntimeHeartbeatQueueName('enrich', environment)}]::text[]`)
    .orderBy('started_at').orderBy('instance_id').executeTakeFirst()
  return runtime ? { version: M7_VERSION, t0: new Date(runtime.started_at).toISOString(),
    build_sha: settings.enabled_build_sha, runtime_instance_id: runtime.instance_id } : null
}

async function ensureActivation(db: Kysely<Database>, input: { tenantId: string; userId: string; settings: EmailM7Settings }): Promise<M7Activation | null> {
  return db.transaction().execute(async trx => {
    await lock(trx, input.tenantId, input.userId, ACTIVATION_KEY)
    const stored = await readValue(trx, input.tenantId, input.userId, ACTIVATION_KEY)
    const existing = activation(stored)
    if (Object.keys(stored).length && !existing) throw new Error('EMAIL_M7_INVALID_ACTIVATION')
    if (existing) return existing
    const result = await findEnabledWorkerStart(trx, input.settings)
    if (!result) return null
    await writeValue(trx, input.tenantId, input.userId, ACTIVATION_KEY, result)
    return result
  })
}

/** Feature mail-count admission only. Money is still reserved by the canonical AI egress
 * budget, covering all tenant AI spend (a stronger ceiling, never labelled M7-only).
 * The short PostgreSQL transaction serializes concurrent first inserts and retries; no
 * database connection or advisory lock is held during provider work. */
async function reserveMail(db: Kysely<Database>, input: { tenantId: string; userId: string; emailId: string; limit: number }) {
  return db.transaction().execute(async trx => {
    const now = await sql<{ day: string }>`SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD') AS day`.execute(trx)
    const key = DAY_KEY + now.rows[0].day
    await lock(trx, input.tenantId, input.userId, key)
    const value = await readValue(trx, input.tenantId, input.userId, key)
    if (Object.keys(value).length && (value.version !== M7_VERSION || !Array.isArray(value.message_ids)
      || value.message_ids.some((id: unknown) => typeof id !== 'string')
      || new Set(value.message_ids).size !== value.message_ids.length)) throw new Error('EMAIL_M7_INVALID_DAILY_COUNTER')
    const messages: string[] = value.message_ids ?? []
    if (messages.includes(input.emailId)) return true
    if (messages.length >= input.limit) return false
    await writeValue(trx, input.tenantId, input.userId, key, { version: M7_VERSION, day: now.rows[0].day, message_ids: [...messages, input.emailId] })
    return true
  })
}

export async function prepareEmailM7(db: Kysely<Database>, input: {
  tenantId: string; userId: string; emailId: string; receivedAt: Date | null; settings: EmailM7Settings; preview: boolean
}): Promise<EmailM7Assessment> {
  const result: EmailM7Assessment = { version: M7_VERSION, status: 'unavailable', selected: false, reason_codes: [],
    t0: null, build_sha: null, config_hash: hash(input.settings), preview: input.preview }
  if (!input.preview) {
    if (!input.settings.enabled) return { ...result, status: 'not_selected', reason_codes: ['disabled'] }
    const start = await ensureActivation(db, input)
    if (!start) return { ...result, status: 'awaiting_restart', reason_codes: ['no_m7_enabled_worker_start'] }
    result.t0 = start.t0; result.build_sha = start.build_sha
    if (!input.receivedAt || new Date(input.receivedAt).getTime() < Date.parse(start.t0)) return { ...result, status: 'outside_cohort', reason_codes: ['received_before_t0_or_missing'] }
  }
  try { result.signals = await loadEmailM7Signals(db, input) }
  catch (error) {
    if (error instanceof Error && ['EMAIL_M7_SENDER_EXCLUDED','EMAIL_M7_MESSAGE_NOT_READABLE'].includes(error.message)) {
      return { ...result, status: 'not_selected', reason_codes: [error.message] }
    }
    throw error
  }
  if (typeof result.signals.facts.source_hash === 'string') result.source_hash = result.signals.facts.source_hash
  const decision = evaluateEmailM7Conditions(input.settings, result.signals)
  // A forced existing preview is explicitly an evaluation, never a background admission or
  // evidence that conditions/the live cohort matched. It never changes counters or T0.
  if (!decision.selected && !input.preview) return { ...result, status: decision.unknown ? 'unavailable' : 'not_selected', reason_codes: decision.reason_codes }
  if (!input.preview && !await reserveMail(db, { ...input, limit: input.settings.daily_mail_limit })) return { ...result, status: 'daily_limit', reason_codes: ['utc_daily_mail_limit'] }
  return { ...result, status: 'ready', selected: true, reason_codes: input.preview ? ['evaluation_preview', ...decision.reason_codes] : [] }
}

/** Preserve the old discovery when M7 is off. When on, admission starts with the original
 * cohort T0, or a provable current worker start after the explicit opt-in. This predicate is
 * added before the existing discovery limit and never replaces mailbox/rollout fences. */
export function emailM7DiscoveryPredicate(alias = 'email_message') {
  const tenant = sql.ref(`${alias}.tenant_id`), user = sql.ref(`${alias}.user_id`), received = sql.ref(`${alias}.received_at`)
  const environment = getCapturedRuntimeEnvironmentIfPresent()
  const enrichQueue = environment ? getRuntimeHeartbeatQueueName('enrich', environment) : ''
  return sql<boolean>`(NOT EXISTS (SELECT 1 FROM public.user_settings cfg WHERE cfg.tenant_id=${tenant}
    AND cfg.user_id=${user} AND cfg.key=${SETTINGS_KEY} AND cfg.value->'m7'->'enabled'='true'::jsonb)
    OR (${emailMessageKindSql(alias)}='received' AND ${received} >= COALESCE(
      (SELECT NULLIF(state.value->>'t0','')::timestamptz FROM public.user_settings state
        WHERE state.tenant_id=${tenant} AND state.user_id=${user} AND state.key=${ACTIVATION_KEY} AND state.value->>'version'=${M7_VERSION}),
      (SELECT runtime.started_at FROM public.runtime_instance_heartbeat runtime JOIN public.user_settings cfg
        ON cfg.tenant_id=${tenant} AND cfg.user_id=${user} AND cfg.key=${SETTINGS_KEY}
        WHERE runtime.hostname=${hostname()} AND runtime.runtime_role='core_worker'
          AND runtime.status IN ('running','stopping','stopped')
          AND runtime.config->>'build_commit'=cfg.value->'m7'->>'enabled_build_sha'
          AND runtime.config->>'runtime_environment'=${environment ?? ''}
          AND runtime.queues @> ARRAY[${enrichQueue}]::text[]
          AND runtime.started_at>=NULLIF(cfg.value->'m7'->>'enabled_at','')::timestamptz
        ORDER BY runtime.started_at,runtime.instance_id LIMIT 1))))`
}

export async function getEmailM7Status(db: Kysely<Database>, input: { tenantId: string; userId: string; settings: EmailM7Settings }) {
  const now = await sql<{ day: string }>`SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD') AS day`.execute(db)
  const [start, day, budget] = await Promise.all([
    readValue(db, input.tenantId, input.userId, ACTIVATION_KEY),
    readValue(db, input.tenantId, input.userId, DAY_KEY + now.rows[0].day),
    new AIBudgetPolicyEditService(() => db).read(input.tenantId),
  ])
  const started = activation(start) ?? (input.settings.enabled ? await findEnabledWorkerStart(db, input.settings) : null)
  // The real cohort does not inherit M7's selection conditions. Explicit test provenance is
  // metadata in the existing mail columns, never guessed from address or subject words.
  const ids = started ? await sql<{ id: string; received_at: Date; ingested_at: Date }>`
    SELECT em.id,em.received_at,em.ingested_at FROM public.email_message em
    WHERE em.tenant_id=${input.tenantId}::uuid AND em.user_id=${input.userId}::uuid
      AND ${emailMessageKindSql('em')}='received' AND em.received_at>=${started.t0}::timestamptz
      AND em.ingested_at>=${started.t0}::timestamptz
      AND ${mailboxProcessingSourcePredicate({ tenantId: 'em.tenant_id', ownerUserId: 'em.user_id', sourceAccountId: 'em.source_account_id' }, input.userId, true)}
      AND COALESCE(em.flags->>'origin','') NOT IN ('acceptance','lane_test')
      AND COALESCE(em.flags->>'test_actor','')=''
      AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(CASE jsonb_typeof(em.raw_headers)
        WHEN 'array' THEN em.raw_headers WHEN 'object' THEN (SELECT COALESCE(jsonb_agg(jsonb_build_object('name',h.key,'value',h.value)),'[]'::jsonb)
          FROM jsonb_each_text(em.raw_headers) h) ELSE '[]'::jsonb END) header
        WHERE (lower(header->>'name')='x-sara-origin' AND lower(btrim(header->>'value')) IN ('acceptance','lane_test'))
          OR (lower(header->>'name')='x-sara-test-actor' AND NULLIF(btrim(header->>'value'),'') IS NOT NULL))
    ORDER BY em.received_at,em.ingested_at,em.id LIMIT 86`.execute(db) : null
  return { version: M7_VERSION, activation: started, cohort: { target: 86, collected: ids?.rows.length ?? 0,
    mail_ids: ids?.rows.map(row => row.id) ?? [], order: 'received_at,ingested_at,id', scope: 'currently_authorized_owned_mailboxes',
    real_only: true, selection_conditions_applied: false },
    day: { utc_day: now.rows[0].day, begun_mail_count: Array.isArray(day.message_ids) ? day.message_ids.length : 0,
      limit: input.settings.daily_mail_limit },
    limits: { daily_mail_limit: { minimum: 1, maximum: MAX_MAIL_LIMIT, default: DEFAULT_MAIL_LIMIT, effective: input.settings.daily_mail_limit } },
    usd_budget: { scope: 'all_tenant_ai', label: 'KI-Gesamtbudget (USD, UTC)', ...budget },
  }
}

export async function previewEmailM7Selection(db: Kysely<Database>, input: { tenantId: string; userId: string; settings: EmailM7Settings }) {
  const window = await sql<{ until: Date; since: Date }>`SELECT date_trunc('day',clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS until,
    (date_trunc('day',clock_timestamp() AT TIME ZONE 'UTC')-interval '7 days') AT TIME ZONE 'UTC' AS since`.execute(db)
  const { since, until } = window.rows[0]
  const rows = await db.selectFrom('email_message as em').select('em.id').where('em.tenant_id', '=', input.tenantId)
    .where('em.user_id', '=', input.userId).where(sql<boolean>`${emailMessageKindSql('em')}='received'`)
    .where('em.received_at', '>=', since).where('em.received_at', '<', until)
    .where('em.deleted_at', 'is', null)
    .where(mailboxProcessingSourcePredicate({ tenantId: 'em.tenant_id', ownerUserId: 'em.user_id', sourceAccountId: 'em.source_account_id' }, input.userId, true))
    .orderBy('em.received_at').orderBy('em.id').execute()
  let selected = 0, unknown = 0
  const reasons: Record<string, number> = {}
  for (const row of rows) {
    try {
      const result = evaluateEmailM7Conditions(input.settings, await loadEmailM7Signals(db, { ...input, emailId: row.id }))
      if (result.selected) selected++
      if (result.unknown) unknown++
      for (const reason of result.reason_codes) reasons[reason] = (reasons[reason] ?? 0) + 1
    } catch (error) {
      if (!(error instanceof Error) || !['EMAIL_M7_MESSAGE_NOT_READABLE','EMAIL_M7_SENDER_EXCLUDED'].includes(error.message)) throw error
      const reason = error.message === 'EMAIL_M7_SENDER_EXCLUDED' ? 'sender_excluded' : 'not_readable'
      reasons[reason] = (reasons[reason] ?? 0) + 1
    }
  }
  return { version: M7_VERSION, since: new Date(since).toISOString(), until: new Date(until).toISOString(), days: 7,
    population: rows.length, selected, unknown, population_per_day: rows.length / 7, selected_per_day: selected / 7,
    scope: 'currently_authorized_stored_mail_and_correspondence',
    reasons, complete: true, historical_read_only_preview: true, model_calls: 0 }
}
