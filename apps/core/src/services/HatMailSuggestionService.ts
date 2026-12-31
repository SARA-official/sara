import type { ThinkingProfileFields } from '../ai-runtime/capabilities/thinkingLevel'
import crypto from 'crypto'
import { sql } from 'kysely'
import { getDatabase } from '../config/database'
import { persistentAIWorkloadResolver } from '../ai-runtime/workloads'
import { createAIService } from './AIService'
import { hatService } from './HatService'

type SuggestionWindow = '6m' | '1y' | '2y' | '3y' | 'all'
type AccountScope = 'primary' | 'all'
type ProviderScope = 'google' | 'microsoft' | 'both'
type SignalMode = 'sent_inbound' | 'sent_only'
type AiMode = 'hybrid' | 'deterministic'
type CandidateStatus = 'proposed' | 'applied' | 'rejected'

type FilterProfile = {
  window_default: SuggestionWindow
  account_scope_default: AccountScope
  sender_include: string[]
  sender_exclude: string[]
  receiver_include: string[]
  receiver_exclude: string[]
  subject_include: string[]
  subject_exclude: string[]
  content_include: string[]
  content_exclude: string[]
}

type AnalyzeInput = {
  tenantId: string
  userId: string
  window: SuggestionWindow
  account_scope: AccountScope
  provider_scope: ProviderScope
  signal_mode: SignalMode
  ai_mode: AiMode
  token_budget: number
}

type PreflightInput = {
  tenantId: string
  userId: string
  window: SuggestionWindow
  account_scope: AccountScope
  provider_scope: ProviderScope
  signal_mode: SignalMode
}

type ApplyInput = {
  tenantId: string
  userId: string
  candidateId: string
  target_mode: 'existing' | 'new'
  existing_hat_id?: string | null
  new_hat_payload?: {
    name?: string | null
    description?: string | null
    icon?: string | null
    color?: string | null
  } | null
  filter_profile?: Partial<FilterProfile> | null
}

type CandidateProjection = {
  id: string
  run_id: string
  tenant_id: string
  user_id: string
  cluster_key: string
  proposed_hat_name: string
  proposed_existing_hat_id: string | null
  applied_hat_id: string | null
  confidence: number
  deterministic_score: number
  ai_delta_score: number
  match_count: number
  signals_json: Record<string, unknown>
  filter_profile_json: FilterProfile
  evidence_json: Array<Record<string, unknown>>
  ai_meta_json: Record<string, unknown>
  status: CandidateStatus
}

type MessageProjection = {
  id: string
  source_provider: 'google' | 'microsoft' | 'imap' | 'sara'
  source_account_id: string
  direction: 'inbound' | 'outbound' | null
  from_addr: unknown
  to_addrs: unknown
  cc_addrs: unknown
  bcc_addrs: unknown
  subject: string
  snippet: string | null
  body_text: string | null
  sent_at: Date | null
  received_at: Date | null
}

type ClusterState = {
  key: string
  domain: string | null
  message_ids: string[]
  message_count: number
  outbound_count: number
  inbound_count: number
  counterparties: Map<string, number>
  sender_emails: Map<string, number>
  subject_terms: Map<string, number>
  content_terms: Map<string, number>
  sample_subjects: string[]
  sample_snippets: string[]
  last_activity_at: string | null
}

type RuntimeAuth = {
  apiKey: string
  baseURL?: string
  provider: 'openai' | 'anthropic'
  model: string
  providerName: string
  credentialId: string
  thinking?: ThinkingProfileFields
  modelSource: 'settings_standard' | 'environment' | 'fallback'
}

const DOMAIN_STOPLIST = new Set([
  'gmail.com',
  'googlemail.com',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'icloud.com',
  'me.com',
  'gmx.at',
  'gmx.net',
  'gmx.de',
  'yahoo.com',
  'yahoo.de',
  'protonmail.com',
])

const WORD_STOPLIST = new Set([
  'the',
  'and',
  'for',
  'with',
  'from',
  'that',
  'this',
  'you',
  'your',
  'und',
  'der',
  'die',
  'das',
  'ein',
  'eine',
  'ich',
  'wir',
  'auf',
  'mit',
  'von',
  're',
  'fw',
  'fwd',
  'aw',
  'wg',
  'bitte',
  'thanks',
  'thank',
  'hello',
  'hallo',
  'best',
  'regards',
  'freundliche',
  'gruesse',
  'meeting',
  'mail',
  'email',
])

const AUTOMATED_LOCAL_PART_TOKENS = [
  'noreply',
  'no-reply',
  'donotreply',
  'do-not-reply',
  'mailer-daemon',
  'postmaster',
  'notification',
  'notifications',
  'newsletter',
  'update',
  'updates',
  'alert',
  'alerts',
  'daemon',
  'bounce',
  'receipt',
  'invoice',
]

const SUGGESTION_ANALYZE_MESSAGE_CAP = 50000

function normalizeEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase()
  return normalized.length > 0 ? normalized : null
}

function extractDomain(email: string | null): string | null {
  if (!email) return null
  const idx = email.lastIndexOf('@')
  if (idx <= 0 || idx === email.length - 1) return null
  return email.slice(idx + 1)
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  return {}
}

function extractAddress(value: unknown): { name: string | null; email: string | null } {
  if (!value) return { name: null, email: null }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    const match = trimmed.match(/^(.*)<([^>]+)>$/)
    if (match) {
      return {
        name: match[1].trim().replace(/^"|"$/g, '') || null,
        email: normalizeEmail(match[2]),
      }
    }
    return {
      name: null,
      email: normalizeEmail(trimmed.replace(/^"|"$/g, '')),
    }
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const parsed = extractAddress(item)
      if (parsed.email) return parsed
    }
    return { name: null, email: null }
  }
  const row = asRecord(value)
  return {
    name: typeof row.name === 'string' && row.name.trim().length > 0 ? row.name.trim() : null,
    email:
      normalizeEmail(row.email) ||
      normalizeEmail(row.address) ||
      normalizeEmail(row.value) ||
      normalizeEmail(row.raw),
  }
}

function extractAddressList(value: unknown): Array<{ name: string | null; email: string }> {
  if (!value) return []
  if (Array.isArray(value)) {
    const out: Array<{ name: string | null; email: string }> = []
    const dedupe = new Set<string>()
    for (const item of value) {
      const parsed = extractAddress(item)
      if (!parsed.email || dedupe.has(parsed.email)) continue
      dedupe.add(parsed.email)
      out.push({ name: parsed.name, email: parsed.email })
    }
    return out
  }
  const parsed = extractAddress(value)
  return parsed.email ? [{ name: parsed.name, email: parsed.email }] : []
}

function parseEmailArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    const out = value.flatMap((item) => parseEmailArray(item))
    return Array.from(new Set(out))
  }
  if (typeof value === 'string') {
    const values = value
      .split(/[\n,;]+/g)
      .map((item) => normalizeEmail(item))
      .filter((item): item is string => Boolean(item))
    return Array.from(new Set(values))
  }
  const single = normalizeEmail(value)
  return single ? [single] : []
}

function parseKeywordArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    const out = value.flatMap((item) => parseKeywordArray(item))
    return Array.from(new Set(out))
  }
  if (typeof value === 'string') {
    const values = value
      .split(/[\n,;]+/g)
      .map((item) => item.trim())
      .filter((item) => item.length > 0)
      .slice(0, 30)
    return Array.from(new Set(values))
  }
  return []
}

function sanitizeKeyword(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9äöüß\-\s]/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function topMapEntries(
  map: Map<string, number>,
  limit = 5
): Array<{ value: string; count: number }> {
  return Array.from(map.entries())
    .sort((a, b) => {
      if (b[1] !== a[1]) return b[1] - a[1]
      return a[0].localeCompare(b[0])
    })
    .slice(0, limit)
    .map(([value, count]) => ({ value, count }))
}

function toTitleCase(value: string): string {
  return value
    .split(/[_\-\s]+/g)
    .filter((token) => token.length > 0)
    .map((token) => token[0].toUpperCase() + token.slice(1).toLowerCase())
    .join(' ')
}

function sinceDateForWindow(window: SuggestionWindow): Date | null {
  if (window === 'all') return null
  const now = new Date()
  const next = new Date(now)
  if (window === '6m') next.setMonth(next.getMonth() - 6)
  if (window === '1y') next.setFullYear(next.getFullYear() - 1)
  if (window === '2y') next.setFullYear(next.getFullYear() - 2)
  if (window === '3y') next.setFullYear(next.getFullYear() - 3)
  return next
}

function buildDefaultFilterProfile(input: {
  window: SuggestionWindow
  accountScope: AccountScope
}): FilterProfile {
  return {
    window_default: input.window,
    account_scope_default: input.accountScope,
    sender_include: [],
    sender_exclude: [],
    receiver_include: [],
    receiver_exclude: [],
    subject_include: [],
    subject_exclude: [],
    content_include: [],
    content_exclude: [],
  }
}

function normalizeFilterProfile(
  profile: Partial<FilterProfile> | null | undefined,
  fallback: FilterProfile
): FilterProfile {
  return {
    window_default:
      profile?.window_default === '6m' ||
      profile?.window_default === '1y' ||
      profile?.window_default === '2y' ||
      profile?.window_default === '3y' ||
      profile?.window_default === 'all'
        ? profile.window_default
        : fallback.window_default,
    account_scope_default:
      profile?.account_scope_default === 'all' || profile?.account_scope_default === 'primary'
        ? profile.account_scope_default
        : fallback.account_scope_default,
    sender_include: parseEmailArray(profile?.sender_include).slice(0, 20),
    sender_exclude: parseEmailArray(profile?.sender_exclude).slice(0, 20),
    receiver_include: parseKeywordArray(profile?.receiver_include).slice(0, 20),
    receiver_exclude: parseKeywordArray(profile?.receiver_exclude).slice(0, 20),
    subject_include: parseKeywordArray(profile?.subject_include).slice(0, 20),
    subject_exclude: parseKeywordArray(profile?.subject_exclude).slice(0, 20),
    content_include: parseKeywordArray(profile?.content_include).slice(0, 20),
    content_exclude: parseKeywordArray(profile?.content_exclude).slice(0, 20),
  }
}

function addTermCounts(map: Map<string, number>, text: string, maxTerms = 30): void {
  const tokens = sanitizeKeyword(text)
    .split(/\s+/g)
    .filter((token) => token.length > 2 && token.length < 32 && !WORD_STOPLIST.has(token))
  for (const token of tokens.slice(0, maxTerms)) {
    map.set(token, (map.get(token) ?? 0) + 1)
  }
}

function estimateTokenCount(value: unknown): number {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  return Math.max(1, Math.ceil((text?.length ?? 0) / 4))
}

function isLikelyAutomatedAddress(email: string | null): boolean {
  if (!email) return false
  const normalized = email.toLowerCase().trim()
  if (!normalized.includes('@')) return false
  const localPart = normalized.split('@')[0] || ''
  return AUTOMATED_LOCAL_PART_TOKENS.some((token) => localPart.includes(token))
}

function scoreForCluster(input: {
  messageCount: number
  outboundCount: number
  inboundCount: number
  mappedHatBoost: number
  tsRankBoost: number
}): number {
  const volumeScore = Math.min(60, Math.round(Math.log2(input.messageCount + 1) * 18))
  const directionScore =
    input.outboundCount > 0 && input.inboundCount > 0
      ? 12
      : input.outboundCount > 0 || input.inboundCount > 0
        ? 6
        : 0
  const total = volumeScore + directionScore + input.mappedHatBoost + input.tsRankBoost
  return Math.max(5, Math.min(99, total))
}

export class HatMailSuggestionService {
  private readonly db = getDatabase()

  async getPreflight(input: PreflightInput): Promise<{
    generated_at: string
    window: SuggestionWindow
    account_scope: AccountScope
    provider_scope: ProviderScope
    signal_mode: SignalMode
    can_run: boolean
    blocking_reason: string | null
    summary: {
      selected_accounts: number
      messages_total: number
      messages_outbound: number
      messages_inbound: number
      messages_eligible: number
    }
    accounts: Array<{
      id: string
      provider: 'google' | 'microsoft'
      email: string | null
      is_primary: boolean
      messages_total: number
      messages_outbound: number
      messages_inbound: number
      messages_eligible: number
      sync_status: 'success' | 'partial' | 'error' | 'unknown'
      sync_run_id: string | null
      sync_processed_items: number
      sync_fetched_total: number | null
      last_sync_started_at: string | null
      last_sync_finished_at: string | null
      sync_error: string | null
    }>
  }> {
    const since = sinceDateForWindow(input.window)
    const accountScopeResult = await this.resolveMailAccounts({
      tenantId: input.tenantId,
      userId: input.userId,
      accountScope: input.account_scope,
      providerScope: input.provider_scope,
    })

    const selected = accountScopeResult.selected
    if (selected.length === 0) {
      return {
        generated_at: new Date().toISOString(),
        window: input.window,
        account_scope: input.account_scope,
        provider_scope: input.provider_scope,
        signal_mode: input.signal_mode,
        can_run: false,
        blocking_reason: 'no_active_mail_accounts',
        summary: {
          selected_accounts: 0,
          messages_total: 0,
          messages_outbound: 0,
          messages_inbound: 0,
          messages_eligible: 0,
        },
        accounts: [],
      }
    }

    const selectedAccountIds = selected.map((row) => row.id)

    let groupedQuery = this.db
      .selectFrom('email_message as em')
      .select((eb) => [
        'em.source_account_id as source_account_id',
        eb.fn.count('em.id').as('messages_total'),
        sql<number>`SUM(CASE WHEN em.direction = 'outbound' THEN 1 ELSE 0 END)`.as(
          'messages_outbound'
        ),
        sql<number>`SUM(CASE WHEN em.direction = 'inbound' THEN 1 ELSE 0 END)`.as(
          'messages_inbound'
        ),
      ])
      .where('em.tenant_id', '=', input.tenantId)
      .where('em.user_id', '=', input.userId)
      .where('em.deleted_at', 'is', null)
      .where('em.source_account_id', 'in', selectedAccountIds)

    if (since) {
      groupedQuery = groupedQuery.where(
        sql<boolean>`COALESCE(em.sent_at, em.received_at, em.ingested_at, em.updated_at) >= ${since}`
      )
    }

    const grouped = await groupedQuery.groupBy('em.source_account_id').execute()

    const countByAccount = new Map<
      string,
      { total: number; outbound: number; inbound: number; eligible: number }
    >()
    for (const row of grouped) {
      const total = Number(row.messages_total || 0)
      const outbound = Number(row.messages_outbound || 0)
      const inbound = Number(row.messages_inbound || 0)
      const eligible = input.signal_mode === 'sent_only' ? outbound : total
      countByAccount.set(row.source_account_id as string, { total, outbound, inbound, eligible })
    }

    const latestSyncRows = await this.db
      .selectFrom('sync_run')
      .select([
        'id',
        'integration_account_id',
        'status',
        'counters',
        'started_at',
        'finished_at',
        'error',
      ])
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('product', '=', 'mail')
      .where('integration_account_id', 'in', selectedAccountIds)
      .orderBy('started_at', 'desc')
      .execute()

    const latestSyncByAccount = new Map<
      string,
      {
        status: 'success' | 'partial' | 'error' | 'unknown'
        run_id: string | null
        processed_items: number
        fetched_total: number | null
        started_at: string | null
        finished_at: string | null
        error: string | null
      }
    >()

    const latestRunIds: string[] = []
    for (const row of latestSyncRows) {
      if (latestSyncByAccount.has(row.integration_account_id)) continue
      latestRunIds.push(row.id)
      const errorRecord = asRecord(row.error)
      const countersRecord = asRecord(row.counters)
      const fetchedRaw = countersRecord.fetched
      const fetchedTotal =
        typeof fetchedRaw === 'number'
          ? fetchedRaw
          : typeof fetchedRaw === 'string' && fetchedRaw.trim().length > 0
            ? Number(fetchedRaw)
            : null
      const errorMessage =
        typeof errorRecord.message === 'string' && errorRecord.message.trim().length > 0
          ? errorRecord.message.trim()
          : Array.isArray(errorRecord.errors) && errorRecord.errors.length > 0
            ? typeof errorRecord.errors[0] === 'string'
              ? String(errorRecord.errors[0]).trim()
              : null
            : null
      latestSyncByAccount.set(row.integration_account_id, {
        status:
          row.status === 'success' || row.status === 'partial' || row.status === 'error'
            ? row.status
            : 'unknown',
        run_id: row.id,
        processed_items: 0,
        fetched_total: Number.isFinite(fetchedTotal) ? fetchedTotal : null,
        started_at: row.started_at ? row.started_at.toISOString() : null,
        finished_at: row.finished_at ? row.finished_at.toISOString() : null,
        error: errorMessage,
      })
    }

    if (latestRunIds.length > 0) {
      const syncItemCounts = await this.db
        .selectFrom('sync_item')
        .select((eb) => ['sync_run_id', eb.fn.count('id').as('processed_items')])
        .where('sync_run_id', 'in', latestRunIds)
        .groupBy('sync_run_id')
        .execute()

      const processedByRun = new Map<string, number>()
      for (const row of syncItemCounts) {
        processedByRun.set(row.sync_run_id, Number(row.processed_items || 0))
      }

      for (const [accountId, entry] of latestSyncByAccount.entries()) {
        latestSyncByAccount.set(accountId, {
          ...entry,
          processed_items: processedByRun.get(entry.run_id || '') || 0,
        })
      }
    }

    let messagesTotal = 0
    let messagesOutbound = 0
    let messagesInbound = 0
    let messagesEligible = 0

    const accounts = selected.map((row) => {
      const counts = countByAccount.get(row.id) || {
        total: 0,
        outbound: 0,
        inbound: 0,
        eligible: 0,
      }
      const sync = latestSyncByAccount.get(row.id) || {
        status: 'unknown' as const,
        run_id: null,
        processed_items: 0,
        fetched_total: null,
        started_at: null,
        finished_at: null,
        error: null,
      }
      messagesTotal += counts.total
      messagesOutbound += counts.outbound
      messagesInbound += counts.inbound
      messagesEligible += counts.eligible

      return {
        id: row.id,
        provider: row.provider as 'google' | 'microsoft',
        email: row.account_email || null,
        is_primary: Boolean(row.is_primary),
        messages_total: counts.total,
        messages_outbound: counts.outbound,
        messages_inbound: counts.inbound,
        messages_eligible: counts.eligible,
        sync_status: sync.status,
        sync_run_id: sync.run_id,
        sync_processed_items: sync.processed_items,
        sync_fetched_total: sync.fetched_total,
        last_sync_started_at: sync.started_at,
        last_sync_finished_at: sync.finished_at,
        sync_error: sync.error,
      }
    })

    const hasSyncErrors = accounts.some((row) => row.sync_status === 'error')
    const canRun = messagesEligible > 0
    return {
      generated_at: new Date().toISOString(),
      window: input.window,
      account_scope: input.account_scope,
      provider_scope: input.provider_scope,
      signal_mode: input.signal_mode,
      can_run: canRun,
      blocking_reason: canRun
        ? null
        : hasSyncErrors
          ? 'no_messages_in_scope_with_sync_errors'
          : 'no_messages_in_scope',
      summary: {
        selected_accounts: selected.length,
        messages_total: messagesTotal,
        messages_outbound: messagesOutbound,
        messages_inbound: messagesInbound,
        messages_eligible: messagesEligible,
      },
      accounts,
    }
  }

  async analyzeMailboxSuggestions(input: AnalyzeInput): Promise<{
    run_id: string
    status: 'queued' | 'running' | 'success' | 'partial' | 'failed'
    diagnostics: Record<string, unknown>
  }> {
    const runId = crypto.randomUUID()
    const now = new Date()
    const since = sinceDateForWindow(input.window)

    await this.db
      .insertInto('hat_mail_suggestion_run')
      .values({
        id: runId,
        tenant_id: input.tenantId,
        user_id: input.userId,
        status: 'running',
        window_mode: input.window,
        account_scope: input.account_scope,
        provider_scope: input.provider_scope,
        signal_mode: input.signal_mode,
        ai_mode: input.ai_mode,
        token_budget: Math.max(1000, Math.min(2000000, input.token_budget || 12000)),
        diagnostics_json: {
          started_at: now.toISOString(),
          stage: 'initializing',
        } as any,
        created_at: now,
        updated_at: now,
        finished_at: null,
      })
      .execute()

    try {
      const accountScopeResult = await this.resolveMailAccounts({
        tenantId: input.tenantId,
        userId: input.userId,
        accountScope: input.account_scope,
        providerScope: input.provider_scope,
      })

      if (accountScopeResult.selected.length === 0) {
        throw new Error(
          'No active mail integration accounts available. Connect Google or Microsoft mail first.'
        )
      }

      const selectedAccountIds = accountScopeResult.selected.map((row) => row.id)
      const ownEmails = new Set(
        accountScopeResult.selected
          .map((row) => normalizeEmail(row.account_email))
          .filter((value): value is string => Boolean(value))
      )
      const selectedProviders = Array.from(
        new Set(accountScopeResult.selected.map((row) => row.provider))
      )

      let query = this.db
        .selectFrom('email_message as em')
        .select([
          'em.id',
          'em.source_provider',
          'em.source_account_id',
          'em.direction',
          'em.from_addr',
          'em.to_addrs',
          'em.cc_addrs',
          'em.bcc_addrs',
          'em.subject',
          'em.snippet',
          'em.body_text',
          'em.sent_at',
          'em.received_at',
        ])
        .where('em.tenant_id', '=', input.tenantId)
        .where('em.user_id', '=', input.userId)
        .where('em.deleted_at', 'is', null)

      if (input.signal_mode === 'sent_only') {
        query = query.where('em.direction', '=', 'outbound')
      }
      if (since) {
        query = query.where(
          sql<boolean>`COALESCE(em.sent_at, em.received_at, em.ingested_at, em.updated_at) >= ${since}`
        )
      }
      query = query.where('em.source_account_id', 'in', selectedAccountIds)

      const rows = (await query
        .orderBy(sql`COALESCE(em.sent_at, em.received_at, em.ingested_at, em.updated_at)`, 'desc')
        .limit(SUGGESTION_ANALYZE_MESSAGE_CAP)
        .execute()) as MessageProjection[]

      const clusters = this.buildClusters(rows, ownEmails)
      const hats = await this.db
        .selectFrom('hats')
        .select(['id', 'name', 'description'])
        .where('tenant_id', '=', input.tenantId)
        .where('is_system', '=', false)
        .execute()

      const rankedClusters = Array.from(clusters.values())
        .filter((cluster) => cluster.message_count >= 2)
        .filter((cluster) => !this.shouldSkipCluster(cluster))
        .sort((a, b) => {
          const weightedA = a.outbound_count * 4 + a.inbound_count
          const weightedB = b.outbound_count * 4 + b.inbound_count
          if (weightedB !== weightedA) return weightedB - weightedA
          if (b.outbound_count !== a.outbound_count) return b.outbound_count - a.outbound_count
          if (b.message_count !== a.message_count) return b.message_count - a.message_count
          return a.key.localeCompare(b.key)
        })
        .slice(0, 18)

      const candidateDrafts: CandidateProjection[] = []

      for (const cluster of rankedClusters) {
        const mappedHat = this.mapClusterToHat(cluster, hats)
        const tsRankBoost = await this.computeTsRankBoost({
          tenantId: input.tenantId,
          userId: input.userId,
          since,
          accountIds: selectedAccountIds,
          terms: topMapEntries(cluster.subject_terms, 3)
            .concat(topMapEntries(cluster.content_terms, 2))
            .map((item) => item.value)
            .slice(0, 5),
        })

        const deterministicScore = scoreForCluster({
          messageCount: cluster.message_count,
          outboundCount: cluster.outbound_count,
          inboundCount: cluster.inbound_count,
          mappedHatBoost: mappedHat ? 18 : 0,
          tsRankBoost,
        })

        const filterProfile = this.buildFilterProfileFromCluster(cluster, {
          window: input.window,
          accountScope: input.account_scope,
        })

        const proposedHatName = mappedHat?.name || this.deriveHatName(cluster)
        const evidence = this.buildEvidenceSnapshot(cluster)

        candidateDrafts.push({
          id: crypto.randomUUID(),
          run_id: runId,
          tenant_id: input.tenantId,
          user_id: input.userId,
          cluster_key: cluster.key,
          proposed_hat_name: proposedHatName,
          proposed_existing_hat_id: mappedHat?.id ?? null,
          applied_hat_id: null,
          confidence: deterministicScore,
          deterministic_score: deterministicScore,
          ai_delta_score: 0,
          match_count: cluster.message_count,
          signals_json: {
            domain: cluster.domain,
            counterparties: topMapEntries(cluster.counterparties, 6),
            sender_emails: topMapEntries(cluster.sender_emails, 4),
            subject_terms: topMapEntries(cluster.subject_terms, 8),
            content_terms: topMapEntries(cluster.content_terms, 8),
            direction: {
              outbound: cluster.outbound_count,
              inbound: cluster.inbound_count,
            },
            last_activity_at: cluster.last_activity_at,
          },
          filter_profile_json: filterProfile,
          evidence_json: evidence,
          ai_meta_json: {
            mode: input.ai_mode,
            enriched: false,
          },
          status: 'proposed',
        })
      }

      const aiResult = await this.tryAiEnrichment({
        tenantId: input.tenantId,
        userId: input.userId,
        aiMode: input.ai_mode,
        tokenBudget: input.token_budget,
        candidates: candidateDrafts,
      })

      if (candidateDrafts.length > 0) {
        await this.db
          .insertInto('hat_mail_suggestion_candidate')
          .values(
            candidateDrafts.map((candidate) => ({
              id: candidate.id,
              run_id: candidate.run_id,
              tenant_id: candidate.tenant_id,
              user_id: candidate.user_id,
              cluster_key: candidate.cluster_key,
              proposed_hat_name: candidate.proposed_hat_name,
              proposed_existing_hat_id: candidate.proposed_existing_hat_id,
              applied_hat_id: candidate.applied_hat_id,
              confidence: candidate.confidence,
              deterministic_score: candidate.deterministic_score,
              ai_delta_score: candidate.ai_delta_score,
              match_count: candidate.match_count,
              signals_json: candidate.signals_json as any,
              filter_profile_json: candidate.filter_profile_json as any,
              // pg serializes plain JS arrays as postgres arrays, not JSON.
              // Force JSON encoding for jsonb column values that are arrays.
              evidence_json: JSON.stringify(candidate.evidence_json || []) as any,
              ai_meta_json: candidate.ai_meta_json as any,
              status: candidate.status,
              created_at: new Date(),
              updated_at: new Date(),
            }))
          )
          .execute()
      }

      const finalStatus = candidateDrafts.length > 0 ? 'success' : 'partial'
      let emptyReason: string | null = null
      if (rows.length === 0) {
        emptyReason =
          input.signal_mode === 'sent_only'
            ? 'no_outbound_messages_in_scope'
            : 'no_messages_in_scope'
      } else if (candidateDrafts.length === 0) {
        emptyReason = 'no_clusters_above_threshold'
      }
      const diagnostics = {
        stage: 'completed',
        finished_at: new Date().toISOString(),
        since: since ? since.toISOString() : null,
        selected_accounts: accountScopeResult.selected.map((row) => ({
          id: row.id,
          provider: row.provider,
          email: row.account_email,
          is_primary: row.is_primary,
        })),
        selected_providers: selectedProviders,
        account_scope: input.account_scope,
        provider_scope: input.provider_scope,
        signal_mode: input.signal_mode,
        messages_scanned: rows.length,
        messages_scan_cap: SUGGESTION_ANALYZE_MESSAGE_CAP,
        messages_scan_truncated: rows.length >= SUGGESTION_ANALYZE_MESSAGE_CAP,
        candidates_generated: candidateDrafts.length,
        empty_reason: emptyReason,
        ai: aiResult,
      }

      await this.db
        .updateTable('hat_mail_suggestion_run')
        .set({
          status: finalStatus,
          diagnostics_json: diagnostics as any,
          updated_at: new Date(),
          finished_at: new Date(),
        })
        .where('id', '=', runId)
        .where('tenant_id', '=', input.tenantId)
        .execute()

      return {
        run_id: runId,
        status: finalStatus,
        diagnostics,
      }
    } catch (error) {
      const diagnostics = {
        stage: 'failed',
        finished_at: new Date().toISOString(),
        error: error instanceof Error ? error.message : String(error),
      }
      await this.db
        .updateTable('hat_mail_suggestion_run')
        .set({
          status: 'failed',
          diagnostics_json: diagnostics as any,
          updated_at: new Date(),
          finished_at: new Date(),
        })
        .where('id', '=', runId)
        .where('tenant_id', '=', input.tenantId)
        .execute()

      throw error
    }
  }

  async getRun(tenantId: string, userId: string, runId: string) {
    return await this.db
      .selectFrom('hat_mail_suggestion_run')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', userId)
      .where('id', '=', runId)
      .executeTakeFirst()
  }

  async listRuns(input: { tenantId: string; userId: string; limit: number }) {
    return await this.db
      .selectFrom('hat_mail_suggestion_run')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .orderBy('created_at', 'desc')
      .limit(Math.max(1, Math.min(50, input.limit)))
      .execute()
  }

  async listRunCandidates(input: {
    tenantId: string
    userId: string
    runId: string
    limit: number
    offset: number
    minConfidence?: number | null
    status?: CandidateStatus | null
  }) {
    let query = this.db
      .selectFrom('hat_mail_suggestion_candidate')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('run_id', '=', input.runId)
      .orderBy('confidence', 'desc')
      .orderBy('updated_at', 'desc')

    if (typeof input.minConfidence === 'number') {
      query = query.where('confidence', '>=', input.minConfidence)
    }
    if (input.status) {
      query = query.where('status', '=', input.status)
    }

    const items = await query.limit(input.limit).offset(input.offset).execute()
    return items
  }

  async listSuggestionsForHat(input: {
    tenantId: string
    userId: string
    hatId: string
    status?: CandidateStatus | null
    limit: number
  }) {
    let query = this.db
      .selectFrom('hat_mail_suggestion_candidate')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where((eb) =>
        eb.or([
          eb('proposed_existing_hat_id', '=', input.hatId),
          eb('applied_hat_id', '=', input.hatId),
        ])
      )
      .orderBy('updated_at', 'desc')
      .limit(input.limit)

    if (input.status) {
      query = query.where('status', '=', input.status)
    }

    return await query.execute()
  }

  async applyCandidate(input: ApplyInput) {
    const candidate = await this.db
      .selectFrom('hat_mail_suggestion_candidate')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('id', '=', input.candidateId)
      .executeTakeFirst()

    if (!candidate) {
      throw new Error('Suggestion candidate not found')
    }
    if (candidate.status === 'rejected') {
      throw new Error('Rejected suggestion cannot be applied')
    }

    const fallbackProfile = buildDefaultFilterProfile({
      window: '6m',
      accountScope: 'primary',
    })
    const candidateProfile = normalizeFilterProfile(
      candidate.filter_profile_json as Partial<FilterProfile>,
      fallbackProfile
    )
    const finalProfile = normalizeFilterProfile(input.filter_profile, candidateProfile)

    let targetHatId: string | null = null

    if (input.target_mode === 'existing') {
      const hatId = input.existing_hat_id || candidate.proposed_existing_hat_id
      if (!hatId) {
        throw new Error('existing_hat_id is required for target_mode=existing')
      }
      const hat = await this.db
        .selectFrom('hats')
        .select(['id'])
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', hatId)
        .executeTakeFirst()
      if (!hat) {
        throw new Error('Target hat not found for this tenant')
      }
      targetHatId = hat.id
    } else {
      const newHatName =
        input.new_hat_payload?.name?.trim() || candidate.proposed_hat_name || 'Suggested Hat'
      const created = await hatService.create({
        tenant_id: input.tenantId,
        name: newHatName,
        description: input.new_hat_payload?.description?.trim() || null,
        icon: input.new_hat_payload?.icon?.trim() || 'Briefcase',
        color: input.new_hat_payload?.color?.trim() || 'blue',
      })
      targetHatId = created.id
    }

    const now = new Date()

    await this.db
      .insertInto('hat_filter_profile')
      .values({
        id: crypto.randomUUID(),
        tenant_id: input.tenantId,
        user_id: input.userId,
        hat_id: targetHatId,
        window_default: finalProfile.window_default,
        account_scope_default: finalProfile.account_scope_default,
        sender_include: JSON.stringify(finalProfile.sender_include),
        sender_exclude: JSON.stringify(finalProfile.sender_exclude),
        receiver_include: JSON.stringify(finalProfile.receiver_include),
        receiver_exclude: JSON.stringify(finalProfile.receiver_exclude),
        subject_include: JSON.stringify(finalProfile.subject_include),
        subject_exclude: JSON.stringify(finalProfile.subject_exclude),
        content_include: JSON.stringify(finalProfile.content_include),
        content_exclude: JSON.stringify(finalProfile.content_exclude),
        source: 'mail_suggestion',
        updated_by: input.userId,
        created_at: now,
        updated_at: now,
      })
      .onConflict((oc) =>
        oc.columns(['tenant_id', 'user_id', 'hat_id']).doUpdateSet({
          window_default: finalProfile.window_default,
          account_scope_default: finalProfile.account_scope_default,
          sender_include: JSON.stringify(finalProfile.sender_include),
          sender_exclude: JSON.stringify(finalProfile.sender_exclude),
          receiver_include: JSON.stringify(finalProfile.receiver_include),
          receiver_exclude: JSON.stringify(finalProfile.receiver_exclude),
          subject_include: JSON.stringify(finalProfile.subject_include),
          subject_exclude: JSON.stringify(finalProfile.subject_exclude),
          content_include: JSON.stringify(finalProfile.content_include),
          content_exclude: JSON.stringify(finalProfile.content_exclude),
          source: 'mail_suggestion',
          updated_by: input.userId,
          updated_at: now,
        })
      )
      .execute()

    await this.db
      .updateTable('hat_mail_suggestion_candidate')
      .set({
        status: 'applied',
        applied_hat_id: targetHatId,
        filter_profile_json: finalProfile as any,
        updated_at: now,
      })
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('id', '=', input.candidateId)
      .execute()

    const refreshed = await this.db
      .selectFrom('hat_mail_suggestion_candidate')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('id', '=', input.candidateId)
      .executeTakeFirstOrThrow()

    return {
      candidate: refreshed,
      target_hat_id: targetHatId,
      filter_profile: finalProfile,
    }
  }

  async rejectCandidate(input: { tenantId: string; userId: string; candidateId: string }) {
    await this.db
      .updateTable('hat_mail_suggestion_candidate')
      .set({
        status: 'rejected',
        updated_at: new Date(),
      })
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('id', '=', input.candidateId)
      .execute()

    return await this.db
      .selectFrom('hat_mail_suggestion_candidate')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('id', '=', input.candidateId)
      .executeTakeFirst()
  }

  async getHatFilterProfile(input: { tenantId: string; userId: string; hatId: string }) {
    const row = await this.db
      .selectFrom('hat_filter_profile')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('hat_id', '=', input.hatId)
      .executeTakeFirst()

    if (!row) {
      return normalizeFilterProfile(
        null,
        buildDefaultFilterProfile({
          window: '6m',
          accountScope: 'primary',
        })
      )
    }

    return normalizeFilterProfile(row as unknown as Partial<FilterProfile>, {
      window_default: row.window_default,
      account_scope_default: row.account_scope_default,
      sender_include: parseEmailArray(row.sender_include),
      sender_exclude: parseEmailArray(row.sender_exclude),
      receiver_include: parseKeywordArray(row.receiver_include),
      receiver_exclude: parseKeywordArray(row.receiver_exclude),
      subject_include: parseKeywordArray(row.subject_include),
      subject_exclude: parseKeywordArray(row.subject_exclude),
      content_include: parseKeywordArray(row.content_include),
      content_exclude: parseKeywordArray(row.content_exclude),
    })
  }

  async updateHatFilterProfile(input: {
    tenantId: string
    userId: string
    hatId: string
    patch: Partial<FilterProfile>
  }) {
    const hat = await this.db
      .selectFrom('hats')
      .select(['id'])
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.hatId)
      .executeTakeFirst()
    if (!hat) {
      throw new Error('Hat not found for tenant')
    }

    const existing = await this.getHatFilterProfile({
      tenantId: input.tenantId,
      userId: input.userId,
      hatId: input.hatId,
    })
    const merged = normalizeFilterProfile(input.patch, existing)
    const now = new Date()

    await this.db
      .insertInto('hat_filter_profile')
      .values({
        id: crypto.randomUUID(),
        tenant_id: input.tenantId,
        user_id: input.userId,
        hat_id: input.hatId,
        window_default: merged.window_default,
        account_scope_default: merged.account_scope_default,
        sender_include: JSON.stringify(merged.sender_include),
        sender_exclude: JSON.stringify(merged.sender_exclude),
        receiver_include: JSON.stringify(merged.receiver_include),
        receiver_exclude: JSON.stringify(merged.receiver_exclude),
        subject_include: JSON.stringify(merged.subject_include),
        subject_exclude: JSON.stringify(merged.subject_exclude),
        content_include: JSON.stringify(merged.content_include),
        content_exclude: JSON.stringify(merged.content_exclude),
        source: 'mail_suggestion',
        updated_by: input.userId,
        created_at: now,
        updated_at: now,
      })
      .onConflict((oc) =>
        oc.columns(['tenant_id', 'user_id', 'hat_id']).doUpdateSet({
          window_default: merged.window_default,
          account_scope_default: merged.account_scope_default,
          sender_include: JSON.stringify(merged.sender_include),
          sender_exclude: JSON.stringify(merged.sender_exclude),
          receiver_include: JSON.stringify(merged.receiver_include),
          receiver_exclude: JSON.stringify(merged.receiver_exclude),
          subject_include: JSON.stringify(merged.subject_include),
          subject_exclude: JSON.stringify(merged.subject_exclude),
          content_include: JSON.stringify(merged.content_include),
          content_exclude: JSON.stringify(merged.content_exclude),
          source: 'mail_suggestion',
          updated_by: input.userId,
          updated_at: now,
        })
      )
      .execute()

    return merged
  }

  private buildClusters(
    rows: MessageProjection[],
    ownEmails: Set<string>
  ): Map<string, ClusterState> {
    const clusters = new Map<string, ClusterState>()

    const ensure = (clusterKey: string, domain: string | null): ClusterState => {
      const existing = clusters.get(clusterKey)
      if (existing) return existing
      const next: ClusterState = {
        key: clusterKey,
        domain,
        message_ids: [],
        message_count: 0,
        outbound_count: 0,
        inbound_count: 0,
        counterparties: new Map<string, number>(),
        sender_emails: new Map<string, number>(),
        subject_terms: new Map<string, number>(),
        content_terms: new Map<string, number>(),
        sample_subjects: [],
        sample_snippets: [],
        last_activity_at: null,
      }
      clusters.set(clusterKey, next)
      return next
    }

    for (const row of rows) {
      const sender = extractAddress(row.from_addr).email
      const recipients = [
        ...extractAddressList(row.to_addrs),
        ...extractAddressList(row.cc_addrs),
        ...extractAddressList(row.bcc_addrs),
      ]
      const externalRecipients = recipients.filter((entry) => !ownEmails.has(entry.email))

      let counterpartyEmail: string | null = null
      if (row.direction === 'outbound') {
        counterpartyEmail = externalRecipients[0]?.email || recipients[0]?.email || null
      } else {
        counterpartyEmail = sender
      }
      if (!counterpartyEmail) continue
      if (ownEmails.has(counterpartyEmail)) continue

      const domain = extractDomain(counterpartyEmail)
      const clusterKey = domain || counterpartyEmail
      const cluster = ensure(clusterKey, domain)

      cluster.message_count += 1
      if (row.direction === 'outbound') cluster.outbound_count += 1
      if (row.direction === 'inbound') cluster.inbound_count += 1
      cluster.message_ids.push(row.id)

      cluster.counterparties.set(
        counterpartyEmail,
        (cluster.counterparties.get(counterpartyEmail) ?? 0) + 1
      )
      const senderSignal = row.direction === 'outbound' ? counterpartyEmail : sender
      if (senderSignal && !ownEmails.has(senderSignal)) {
        cluster.sender_emails.set(senderSignal, (cluster.sender_emails.get(senderSignal) ?? 0) + 1)
      }

      if (row.subject && row.subject.trim().length > 0 && cluster.sample_subjects.length < 8) {
        cluster.sample_subjects.push(row.subject.trim())
      }
      const snippet = (row.snippet || row.body_text || '').trim()
      if (snippet.length > 0 && cluster.sample_snippets.length < 8) {
        cluster.sample_snippets.push(snippet.slice(0, 220))
      }

      addTermCounts(cluster.subject_terms, row.subject || '', 24)
      addTermCounts(cluster.content_terms, [row.snippet || '', row.body_text || ''].join(' '), 30)

      const timestamp = row.sent_at || row.received_at
      if (timestamp) {
        const iso = timestamp.toISOString()
        if (!cluster.last_activity_at || iso > cluster.last_activity_at) {
          cluster.last_activity_at = iso
        }
      }
    }

    return clusters
  }

  private shouldSkipCluster(cluster: ClusterState): boolean {
    const counterparties = topMapEntries(cluster.counterparties, 4)
    if (counterparties.length === 0) return true

    const mostlyAutomated =
      counterparties.filter((entry) => isLikelyAutomatedAddress(entry.value)).length /
        counterparties.length >=
      0.75
    const outboundRatio = cluster.outbound_count / Math.max(1, cluster.message_count)
    const inboundOnly = cluster.outbound_count === 0

    // Suppress newsletter/system traffic from dominating hat suggestions.
    if (mostlyAutomated && (inboundOnly || outboundRatio < 0.15)) {
      return true
    }

    // Large inbound-only clusters with no reciprocal signals are usually noise for hat defaults.
    if (inboundOnly && cluster.message_count >= 18 && mostlyAutomated) {
      return true
    }

    return false
  }

  private mapClusterToHat(
    cluster: ClusterState,
    hats: Array<{ id: string; name: string; description: string | null }>
  ): { id: string; name: string } | null {
    if (hats.length === 0) return null

    const clusterTerms = new Set<string>()
    if (cluster.domain) {
      clusterTerms.add(cluster.domain.toLowerCase())
      const root = cluster.domain.split('.')[0]
      if (root) clusterTerms.add(root.toLowerCase())
    }
    for (const term of topMapEntries(cluster.subject_terms, 8)) {
      clusterTerms.add(term.value)
    }
    for (const term of topMapEntries(cluster.content_terms, 8)) {
      clusterTerms.add(term.value)
    }

    let bestScore = 0
    let best: { id: string; name: string } | null = null

    for (const hat of hats) {
      const corpus = `${hat.name || ''} ${hat.description || ''}`.toLowerCase()
      let score = 0

      for (const term of clusterTerms) {
        if (!term || term.length < 2) continue
        if (corpus.includes(term)) {
          score += term.length > 5 ? 3 : 2
        }
      }

      if (cluster.domain) {
        const root = cluster.domain.split('.')[0]
        if (root && corpus.includes(root.toLowerCase())) score += 4
      }

      if (score > bestScore) {
        bestScore = score
        best = { id: hat.id, name: hat.name }
      }
    }

    return bestScore >= 4 ? best : null
  }

  private buildFilterProfileFromCluster(
    cluster: ClusterState,
    defaults: { window: SuggestionWindow; accountScope: AccountScope }
  ): FilterProfile {
    const senderInclude = topMapEntries(cluster.sender_emails, 3).map((item) => item.value)
    const receiverIncludeRaw = topMapEntries(cluster.counterparties, 4).map((item) => item.value)
    const receiverInclude = Array.from(
      new Set(
        receiverIncludeRaw.map((value) => {
          const domain = extractDomain(value)
          return domain && !DOMAIN_STOPLIST.has(domain) ? `@${domain}` : value
        })
      )
    )

    const subjectInclude = topMapEntries(cluster.subject_terms, 3)
      .map((item) => item.value)
      .filter((term) => term.length >= 3)
    const contentInclude = topMapEntries(cluster.content_terms, 3)
      .map((item) => item.value)
      .filter((term) => term.length >= 3)

    return normalizeFilterProfile(
      {
        window_default: defaults.window,
        account_scope_default: defaults.accountScope,
        sender_include: senderInclude,
        sender_exclude: [],
        receiver_include: receiverInclude,
        receiver_exclude: [],
        subject_include: subjectInclude,
        subject_exclude: [],
        content_include: contentInclude,
        content_exclude: [],
      },
      buildDefaultFilterProfile({
        window: defaults.window,
        accountScope: defaults.accountScope,
      })
    )
  }

  private deriveHatName(cluster: ClusterState): string {
    if (cluster.domain && !DOMAIN_STOPLIST.has(cluster.domain)) {
      const root = cluster.domain.split('.')[0]
      const topTerm = topMapEntries(cluster.subject_terms, 1)[0]?.value || null
      if (root && topTerm && topTerm !== root.toLowerCase()) {
        return `${toTitleCase(root)} ${toTitleCase(topTerm)}`
      }
      if (root) return `${toTitleCase(root)} Operations`
    }

    const topTerm = topMapEntries(cluster.subject_terms, 1)[0]?.value
    if (topTerm) return `${toTitleCase(topTerm)} Stream`

    return 'Suggested Hat'
  }

  private buildEvidenceSnapshot(cluster: ClusterState): Array<Record<string, unknown>> {
    const counterparties = topMapEntries(cluster.counterparties, 4)
    const subjectTerms = topMapEntries(cluster.subject_terms, 5)
    const contentTerms = topMapEntries(cluster.content_terms, 5)

    return [
      {
        type: 'counterparties',
        summary: counterparties.map((item) => `${item.value} (${item.count})`).join(', '),
      },
      {
        type: 'subject_terms',
        summary: subjectTerms.map((item) => `${item.value} (${item.count})`).join(', '),
      },
      {
        type: 'content_terms',
        summary: contentTerms.map((item) => `${item.value} (${item.count})`).join(', '),
      },
      {
        type: 'sample_subjects',
        summary: cluster.sample_subjects.slice(0, 4).join(' | '),
      },
      {
        type: 'direction',
        summary: `outbound=${cluster.outbound_count}, inbound=${cluster.inbound_count}`,
      },
    ].filter((entry) => String(entry.summary || '').trim().length > 0)
  }

  private async computeTsRankBoost(input: {
    tenantId: string
    userId: string
    since: Date | null
    accountIds: string[]
    terms: string[]
  }): Promise<number> {
    const normalizedTerms = Array.from(
      new Set(
        input.terms
          .map((term) => sanitizeKeyword(term))
          .filter((term) => term.length >= 3)
          .slice(0, 6)
      )
    )
    if (normalizedTerms.length === 0) return 0

    const queryText = normalizedTerms.join(' ')

    let query = this.db
      .selectFrom('email_message as em')
      .select((eb) => [
        eb.fn
          .coalesce(
            eb.fn.sum(
              sql<number>`ts_rank(
                COALESCE(em.search_vector, to_tsvector('simple', '')),
                plainto_tsquery('simple', public.unaccent(${queryText}))
              )`
            ),
            sql<number>`0`
          )
          .as('rank_sum'),
      ])
      .where('em.tenant_id', '=', input.tenantId)
      .where('em.user_id', '=', input.userId)
      .where('em.deleted_at', 'is', null)
      .where('em.source_account_id', 'in', input.accountIds)
      .where(
        sql<boolean>`COALESCE(em.search_vector, to_tsvector('simple', '')) @@ plainto_tsquery('simple', public.unaccent(${queryText}))`
      )

    if (input.since) {
      query = query.where(
        sql<boolean>`COALESCE(em.sent_at, em.received_at, em.ingested_at, em.updated_at) >= ${input.since}`
      )
    }

    const row = await query.executeTakeFirst()
    const raw = Number((row as any)?.rank_sum ?? 0)
    if (!Number.isFinite(raw) || raw <= 0) return 0
    return Math.max(1, Math.min(12, Math.round(raw * 6)))
  }

  private async resolveMailAccounts(input: {
    tenantId: string
    userId: string
    accountScope: AccountScope
    providerScope: ProviderScope
  }) {
    const accounts = await this.db
      .selectFrom('integration_account')
      .select([
        'id',
        'provider',
        'account_email',
        'is_primary',
        'enabled_products',
        'status',
        'updated_at',
      ])
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('status', '=', 'active')
      .where('provider', 'in', ['google', 'microsoft'])
      .execute()

    const filtered = accounts.filter((row) => {
      if (input.providerScope !== 'both' && row.provider !== input.providerScope) return false
      const products = asRecord(row.enabled_products)
      const mailEnabled =
        products.mail === true ||
        String(products.mail ?? '').toLowerCase() === 'true' ||
        String(products.email ?? '').toLowerCase() === 'true'
      return mailEnabled
    })

    if (input.accountScope === 'all') {
      return {
        selected: filtered,
      }
    }

    const selected: typeof filtered = []
    for (const provider of ['google', 'microsoft'] as const) {
      if (input.providerScope !== 'both' && input.providerScope !== provider) continue
      const providerAccounts = filtered
        .filter((row) => row.provider === provider)
        .sort((a, b) => {
          if (a.is_primary !== b.is_primary) return a.is_primary ? -1 : 1
          return b.updated_at.getTime() - a.updated_at.getTime()
        })
      if (providerAccounts.length > 0) {
        selected.push(providerAccounts[0])
      }
    }

    return {
      selected,
    }
  }

  private async tryAiEnrichment(input: {
    tenantId: string
    userId: string
    aiMode: AiMode
    tokenBudget: number
    candidates: CandidateProjection[]
  }) {
    if (input.aiMode !== 'hybrid' || input.candidates.length === 0) {
      return {
        enabled: false,
        reason: 'deterministic_mode',
        token_budget: input.tokenBudget,
        estimated_tokens_used: 0,
        token_usage_mode: 'none',
        enriched_candidates: 0,
      }
    }

    const runtimeAuth = await this.resolveModelRuntimeAuth(input.userId, input.tenantId)
    if (!runtimeAuth) {
      return {
        enabled: false,
        reason: 'no_runtime_ai_key',
        token_budget: input.tokenBudget,
        estimated_tokens_used: 0,
        token_usage_mode: 'none',
        enriched_candidates: 0,
      }
    }

    let used = 0
    let enriched = 0

    const ai = createAIService({
      tenantId: input.tenantId,
      actorUserId: input.userId,
      workload: 'hat.mail_suggestion',
      runtimeKey: 'hat.mail_suggestion',
      model: runtimeAuth.model,
      provider: runtimeAuth.provider,
      resolvedProvider: runtimeAuth.providerName,
      credentialId: runtimeAuth.credentialId,
      thinking: runtimeAuth.thinking,
      apiKey: runtimeAuth.apiKey,
      maxTokens: 600,
      ...(runtimeAuth.baseURL ? { baseURL: runtimeAuth.baseURL } : {}),
    })

    for (const candidate of input.candidates.slice(0, 8)) {
      const payload = {
        proposed_hat_name: candidate.proposed_hat_name,
        confidence: candidate.confidence,
        match_count: candidate.match_count,
        signals: candidate.signals_json,
        filter_profile: candidate.filter_profile_json,
        evidence: candidate.evidence_json,
      }

      const estimated = estimateTokenCount(payload) + 220
      if (used + estimated > Math.max(1000, input.tokenBudget)) {
        candidate.ai_meta_json = {
          ...(candidate.ai_meta_json || {}),
          enriched: false,
          reason: 'token_budget_exhausted',
          model: runtimeAuth.model,
        }
        continue
      }

      try {
        const result = await ai.chatCompletion(
          [
            {
              role: 'system',
              content:
                'Refine one mailbox-to-hat suggestion. Return strict JSON only with keys: hat_name, rationale, receiver_include, subject_include, content_include. Keep values concise. Do not invent evidence.',
            },
            {
              role: 'user',
              content: JSON.stringify(payload),
            },
          ],
          { type: 'inbox', id: candidate.id, name: candidate.proposed_hat_name },
          'structure'
        )

        const parsed = this.extractJsonObject(result.content)
        const hatName =
          typeof parsed.hat_name === 'string' && parsed.hat_name.trim().length > 0
            ? parsed.hat_name.trim().slice(0, 120)
            : null

        if (hatName) {
          candidate.proposed_hat_name = hatName
        }

        const receiverInclude = parseKeywordArray(parsed.receiver_include)
        const subjectInclude = parseKeywordArray(parsed.subject_include)
        const contentInclude = parseKeywordArray(parsed.content_include)

        candidate.filter_profile_json = normalizeFilterProfile(
          {
            ...candidate.filter_profile_json,
            receiver_include:
              receiverInclude.length > 0
                ? receiverInclude
                : candidate.filter_profile_json.receiver_include,
            subject_include:
              subjectInclude.length > 0
                ? subjectInclude
                : candidate.filter_profile_json.subject_include,
            content_include:
              contentInclude.length > 0
                ? contentInclude
                : candidate.filter_profile_json.content_include,
          },
          candidate.filter_profile_json
        )

        candidate.ai_delta_score = Math.min(
          12,
          Math.max(1, Math.round(candidate.confidence * 0.08))
        )
        candidate.confidence = Math.max(
          candidate.confidence,
          Math.min(99, candidate.deterministic_score + candidate.ai_delta_score)
        )
        candidate.ai_meta_json = {
          ...(candidate.ai_meta_json || {}),
          enriched: true,
          model: runtimeAuth.model,
          provider_name: runtimeAuth.providerName,
          rationale:
            typeof parsed.rationale === 'string' && parsed.rationale.trim().length > 0
              ? parsed.rationale.trim().slice(0, 320)
              : null,
          estimated_tokens: estimated,
          actual_tokens:
            typeof result.usage?.total_tokens === 'number' ? result.usage.total_tokens : null,
        }
        used +=
          typeof result.usage?.total_tokens === 'number'
            ? Math.max(1, result.usage.total_tokens)
            : estimated
        enriched += 1
      } catch (error) {
        candidate.ai_meta_json = {
          ...(candidate.ai_meta_json || {}),
          enriched: false,
          model: runtimeAuth.model,
          reason: error instanceof Error ? error.message : String(error),
        }
      }
    }

    return {
      enabled: true,
      model: runtimeAuth.model,
      provider_name: runtimeAuth.providerName,
      model_source: runtimeAuth.modelSource,
      token_budget: input.tokenBudget,
      estimated_tokens_used: used,
      token_usage_mode: 'provider_usage_or_estimate',
      enriched_candidates: enriched,
      skipped_candidates: Math.max(0, input.candidates.length - enriched),
    }
  }

  private extractJsonObject(raw: string): Record<string, any> {
    const trimmed = (raw || '').trim()
    const cleaned = trimmed
      .replace(/^```json\s*/i, '')
      .replace(/^```\s*/i, '')
      .replace(/```$/i, '')
      .trim()
    const start = cleaned.indexOf('{')
    const end = cleaned.lastIndexOf('}')
    if (start === -1 || end === -1 || end <= start) {
      throw new Error('AI enrichment did not return valid JSON')
    }
    return JSON.parse(cleaned.slice(start, end + 1)) as Record<string, any>
  }

  private async resolveModelRuntimeAuth(
    userId: string,
    tenantId: string
  ): Promise<RuntimeAuth | null> {
    try {
      const { execution: runtime } = await persistentAIWorkloadResolver.resolve({
        workload: 'hat.mail_suggestion',
        userId,
        tenantId,
      })
      return {
        apiKey: runtime.apiKey,
        baseURL: runtime.baseURL || undefined,
        provider: runtime.provider === 'anthropic' ? 'anthropic' : 'openai',
        model: runtime.model,
        providerName: runtime.provider_name,
        credentialId: runtime.credentialId,
        thinking: runtime.thinking,
        modelSource: runtime.source === 'settings_standard' ? 'settings_standard' : 'fallback',
      }
    } catch {
      return null
    }
  }
}

export const hatMailSuggestionService = new HatMailSuggestionService()
