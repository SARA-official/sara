import { sql } from 'kysely'
import { getDatabase } from '../config/database'
import { emailMessageAiUsablePredicate } from './MailIdentityService'
import { mailboxReadSourcePredicate } from './MailboxReadAccess'

function personalMail(alias: string, userId: string) {
  return sql<boolean>`${sql.ref(`${alias}.user_id`)} = ${userId}::uuid
    AND ${emailMessageAiUsablePredicate(alias)}
    AND ${mailboxReadSourcePredicate({
      tenantId: `${alias}.tenant_id`,
      ownerUserId: `${alias}.user_id`,
      sourceAccountId: `${alias}.source_account_id`,
    }, userId, false)}`
}

// The decision still belongs to this user after the source goes away. Its copied mail fields do not.
function suggestionSourceReadable(userId: string) {
  return sql<boolean>`EXISTS (
    SELECT 1 FROM email_message sample
    WHERE sample.tenant_id = s.tenant_id AND sample.id = s.email_message_id
      AND ${personalMail('sample', userId)}
  )`
}

function visibleSuggestion<T extends { source_readable: boolean }>({ source_readable, ...row }: T) {
  return source_readable ? row : {
    ...row, email_message_id: null, sender_display: null, subject: null, snippet: null,
    ai_category: null, ai_intent: null, ai_confidence: null, ai_reasoning: null,
  }
}

function extractEmailCandidates(input: unknown): string[] {
  if (!input) return []
  if (typeof input === 'string') {
    const matches = input.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi) ?? []
    return matches.map((m) => m.trim().toLowerCase())
  }
  if (Array.isArray(input)) {
    return Array.from(new Set(input.flatMap((item) => extractEmailCandidates(item))))
  }
  if (typeof input === 'object') {
    const record = input as Record<string, unknown>
    const values = [record.email, record.address, record.value, record.name, record.raw]
    return Array.from(new Set(values.flatMap((item) => extractEmailCandidates(item))))
  }
  return []
}

export type SenderPolicyAction = 'allow' | 'deny' | 'review'
export type SenderPolicyScope = 'sender' | 'domain'

function extractDomainFromEmail(email: string): string | null {
  const normalized = email.trim().toLowerCase()
  const parts = normalized.split('@')
  if (parts.length !== 2) return null
  const domain = parts[1]?.trim()
  if (!domain || !domain.includes('.')) return null
  return domain
}

export type SuggestionOrigin = 'keyword_rule' | 'llm_classification' | 'unknown'

const RULE_TRIGGER_KEYWORD_PATTERN = /(^|;)rule_triggered:keyword(;|$)/
const RULE_TRIGGER_AI_PATTERN = /(^|;)rule_triggered:ai(;|$)/

/**
 * Where a pending suggestion came from, derived from the stored reasoning.
 *
 * `createSuggestionFromClassification` writes a machine trace (`rule_triggered:keyword;black=…`)
 * only when the Step B classification supplied no reasoning of its own; when it did, that free text
 * replaces the trace and the trigger is no longer recorded. A free-text reasoning therefore only
 * ever exists because an LLM classification produced it, which is what `llm_classification` means
 * here. It cannot say which of the two rules fired underneath — that information was never stored.
 * Measured on the owner's tenant 2026-08-13: 464 of 468 pending rows are free text, 4 carry the
 * keyword trace, 0 carry the ai trace.
 */
export function classifySuggestionOrigin(aiReasoning: string | null | undefined): SuggestionOrigin {
  const reasoning = typeof aiReasoning === 'string' ? aiReasoning.trim() : ''
  if (reasoning.length === 0) return 'unknown'
  if (RULE_TRIGGER_KEYWORD_PATTERN.test(reasoning)) return 'keyword_rule'
  if (RULE_TRIGGER_AI_PATTERN.test(reasoning)) return 'llm_classification'
  return 'llm_classification'
}

export interface SenderPolicySuggestionBacklogRow {
  id: string
  sender_email_norm: string
  sender_display: string | null
  domain_norm: string | null
  suggested_action: string
  status: string
  origin: SuggestionOrigin
  ai_category: string | null
  ai_intent: string | null
  ai_confidence: number | null
  ai_reasoning: string | null
  sample_subject: string | null
  message_count: number
  domain_message_count: number
  created_at: Date | string | null
}

export class EmailSenderPolicyService {
  async resolveSenderEmail(input: unknown): Promise<string | null> {
    const candidates = extractEmailCandidates(input)
    if (candidates.length === 0) return null
    return candidates[0]
  }

  async getSenderPolicy(input: { tenantId: string; userId: string; senderEmailNorm: string }): Promise<{
    action: SenderPolicyAction
    reason: string | null
    source: string
    policyId: string
  } | null> {
    const db = getDatabase()
    const row = await db
      .selectFrom('email_sender_policy')
      .select(['id', 'action', 'reason', 'source'])
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('sender_email_norm', '=', input.senderEmailNorm)
      .where('is_active', '=', true)
      .executeTakeFirst()
    if (!row) return null
    return {
      action: row.action,
      reason: row.reason ?? null,
      source: row.source,
      policyId: row.id,
    }
  }

  async resolvePolicyForSender(input: { tenantId: string; userId: string; fromAddr: unknown }): Promise<{
    sender_email_norm: string | null
    domain_norm: string | null
    action: SenderPolicyAction | null
    reason: string | null
    source: string | null
    policy_id: string | null
    policy_scope: SenderPolicyScope | null
    policy_selector: string | null
  }> {
    const sender = await this.resolveSenderEmail(input.fromAddr)
    if (!sender) {
      return {
        sender_email_norm: null,
        domain_norm: null,
        action: null,
        reason: null,
        source: null,
        policy_id: null,
        policy_scope: null,
        policy_selector: null,
      }
    }

    const domain = extractDomainFromEmail(sender)

    const policy = await this.getSenderPolicy({ tenantId: input.tenantId, userId: input.userId, senderEmailNorm: sender })
    if (policy) {
      return {
        sender_email_norm: sender,
        domain_norm: domain,
        action: policy.action,
        reason: policy.reason,
        source: policy.source,
        policy_id: policy.policyId,
        policy_scope: 'sender',
        policy_selector: sender,
      }
    }

    const domainPolicy = domain
      ? await this.getDomainPolicy({ tenantId: input.tenantId, userId: input.userId, domainNorm: domain })
      : null
    if (domainPolicy) {
      return {
        sender_email_norm: sender,
        domain_norm: domain,
        action: domainPolicy.action,
        reason: domainPolicy.reason,
        source: domainPolicy.source,
        policy_id: domainPolicy.policyId,
        policy_scope: 'domain',
        policy_selector: domain,
      }
    }

    return {
      sender_email_norm: sender,
      domain_norm: domain,
      action: null,
      reason: null,
      source: null,
      policy_id: null,
      policy_scope: null,
      policy_selector: null,
    }
  }

  async listPolicies(input: {
    tenantId: string
    userId: string
    search?: string
    page?: number
    pageSize?: number
    unpaginated?: boolean
  }) {
    const db = getDatabase()
    const unpaginated = Boolean(input.unpaginated)
    const pageSize = unpaginated
      ? 5000
      : Math.min(Math.max(Math.trunc(input.pageSize ?? 50), 1), 500)
    const page = Math.max(Math.trunc(input.page ?? 1), 1)

    let baseQuery = db.selectFrom('email_sender_policy')
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)

    if (input.search && input.search.trim().length > 0) {
      const s = `%${input.search.trim().toLowerCase()}%`
      baseQuery = baseQuery.where((eb) =>
        eb.or([eb('sender_email_norm', 'ilike', s), eb('reason', 'ilike', s)])
      )
    }

    const totalRow = await baseQuery
      .select(sql<number>`count(*)::int`.as('count'))
      .executeTakeFirst()
    const total = Number(totalRow?.count ?? 0)
    const totalPages = unpaginated ? 1 : Math.max(1, Math.ceil(total / pageSize))
    const effectivePage = unpaginated ? 1 : Math.min(page, totalPages)
    const offset = unpaginated ? 0 : (effectivePage - 1) * pageSize

    const policies = await baseQuery
      .selectAll()
      .orderBy('updated_at', 'desc')
      .limit(pageSize)
      .offset(offset)
      .execute()

    return {
      policies,
      pagination: {
        page: effectivePage,
        page_size: pageSize,
        total,
        total_pages: totalPages,
      },
    }
  }

  async getDomainPolicy(input: { tenantId: string; userId: string; domainNorm: string }): Promise<{
    action: SenderPolicyAction
    reason: string | null
    source: string
    policyId: string
  } | null> {
    const db = getDatabase()
    const row = await db
      .selectFrom('email_sender_domain_policy')
      .select(['id', 'action', 'reason', 'source'])
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('domain_norm', '=', input.domainNorm)
      .where('is_active', '=', true)
      .executeTakeFirst()
    if (!row) return null
    return {
      action: row.action,
      reason: row.reason ?? null,
      source: row.source,
      policyId: row.id,
    }
  }

  async listDomainPolicies(input: { tenantId: string; userId: string; search?: string; limit?: number }) {
    const db = getDatabase()
    const limit = Math.min(Math.max(Math.trunc(input.limit ?? 400), 1), 1000)
    let q = db
      .selectFrom('email_sender_domain_policy')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .orderBy('updated_at', 'desc')
      .limit(limit)

    if (input.search && input.search.trim().length > 0) {
      const s = `%${input.search.trim().toLowerCase()}%`
      q = q.where((eb) => eb.or([eb('domain_norm', 'ilike', s), eb('reason', 'ilike', s)]))
    }
    return q.execute()
  }

  async upsertPolicy(input: {
    tenantId: string
    senderEmailNorm: string
    action: SenderPolicyAction
    source?: 'manual' | 'ai_suggested' | 'system'
    reason?: string | null
    isActive?: boolean
    userId: string
  }) {
    const db = getDatabase()
    const now = new Date()
    const existing = await db
      .selectFrom('email_sender_policy')
      .select(['id'])
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('sender_email_norm', '=', input.senderEmailNorm)
      .executeTakeFirst()

    if (existing) {
      await db
        .updateTable('email_sender_policy')
        .set({
          action: input.action,
          source: input.source ?? 'manual',
          reason: input.reason ?? null,
          is_active: input.isActive ?? true,
          created_by: input.userId,
          updated_at: now,
        })
        .where('tenant_id', '=', input.tenantId)
        .where('user_id', '=', input.userId)
        .where('id', '=', existing.id)
        .execute()
      return existing.id
    }

    const inserted = await db
      .insertInto('email_sender_policy')
      .values({
        tenant_id: input.tenantId,
        user_id: input.userId,
        sender_email_norm: input.senderEmailNorm,
        action: input.action,
        source: input.source ?? 'manual',
        reason: input.reason ?? null,
        is_active: input.isActive ?? true,
        created_by: input.userId,
        created_at: now,
        updated_at: now,
      })
      .returning('id')
      .executeTakeFirst()

    return inserted?.id ?? null
  }

  async upsertDomainPolicy(input: {
    tenantId: string
    domainNorm: string
    action: SenderPolicyAction
    source?: 'manual' | 'ai_suggested' | 'system'
    reason?: string | null
    isActive?: boolean
    userId: string
  }) {
    const db = getDatabase()
    const now = new Date()
    const existing = await db
      .selectFrom('email_sender_domain_policy')
      .select(['id'])
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('domain_norm', '=', input.domainNorm)
      .executeTakeFirst()

    if (existing) {
      await db
        .updateTable('email_sender_domain_policy')
        .set({
          action: input.action,
          source: input.source ?? 'manual',
          reason: input.reason ?? null,
          is_active: input.isActive ?? true,
          created_by: input.userId,
          updated_at: now,
        })
        .where('tenant_id', '=', input.tenantId)
        .where('user_id', '=', input.userId)
        .where('id', '=', existing.id)
        .execute()
      return existing.id
    }

    const inserted = await db
      .insertInto('email_sender_domain_policy')
      .values({
        tenant_id: input.tenantId,
        user_id: input.userId,
        domain_norm: input.domainNorm,
        action: input.action,
        source: input.source ?? 'manual',
        reason: input.reason ?? null,
        is_active: input.isActive ?? true,
        created_by: input.userId,
        created_at: now,
        updated_at: now,
      })
      .returning('id')
      .executeTakeFirst()

    return inserted?.id ?? null
  }

  async deactivateDomainPolicy(input: {
    tenantId: string
    policyId: string
    userId: string
  }) {
    const db = getDatabase()
    await db
      .updateTable('email_sender_domain_policy')
      .set({
        is_active: false,
        created_by: input.userId,
        updated_at: new Date(),
      })
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('id', '=', input.policyId)
      .execute()
  }

  async bulkSetDomainPolicies(input: {
    tenantId: string
    domains: string[]
    action: 'block' | 'unblock'
    userId: string
    reason?: string | null
  }) {
    const uniqueDomains = Array.from(
      new Set(
        input.domains
          .map((d) => String(d).trim().toLowerCase().replace(/^@/, ''))
          .filter((d) => d.length > 0 && d.includes('.'))
      )
    )
    if (uniqueDomains.length === 0) {
      return { affected: 0, domains: [] as string[] }
    }

    if (input.action === 'block') {
      for (const domain of uniqueDomains) {
        await this.upsertDomainPolicy({
          tenantId: input.tenantId,
          domainNorm: domain,
          action: 'deny',
          source: 'manual',
          reason: input.reason ?? 'Bulk domain block',
          isActive: true,
          userId: input.userId,
        })
      }
      return { affected: uniqueDomains.length, domains: uniqueDomains }
    }

    const db = getDatabase()
    await db
      .updateTable('email_sender_domain_policy')
      .set({
        is_active: false,
        created_by: input.userId,
        updated_at: new Date(),
      })
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('domain_norm', 'in', uniqueDomains)
      .where('is_active', '=', true)
      .execute()
    return { affected: uniqueDomains.length, domains: uniqueDomains }
  }

  async createSuggestionFromClassification(input: {
    tenantId: string
    userId: string
    emailMessageId: string
    senderEmailNorm: string | null
    senderDisplay?: string | null
    subject?: string | null
    snippet?: string | null
    bodyText?: string | null
    category?: string | null
    intent?: string | null
    confidence?: number | null
    reasoning?: string | null
    config?: {
      enabled?: boolean
      minConfidence?: number
      blacklistKeywords?: string[]
      whitelistKeywords?: string[]
      matchFields?: Array<'subject' | 'snippet' | 'body' | 'category' | 'intent' | 'reasoning'>
      matchMode?: 'any' | 'all'
    }
  }): Promise<boolean> {
    if (input.config?.enabled === false) return false
    if (!input.senderEmailNorm) return false
    const existingPolicy = await this.getSenderPolicy({
      tenantId: input.tenantId,
      userId: input.userId,
      senderEmailNorm: input.senderEmailNorm,
    })
    if (existingPolicy?.action === 'deny') return false

    const confidence = Number(input.confidence ?? 0)
    const minConfidence = Number(input.config?.minConfidence ?? 0.8)
    const confidenceOkay = Number.isFinite(confidence) && confidence >= minConfidence
    const category = (input.category ?? '').toLowerCase()
    const intent = (input.intent ?? '').toLowerCase()
    const fields: Record<
      'subject' | 'snippet' | 'body' | 'category' | 'intent' | 'reasoning',
      string
    > = {
      subject: (input.subject ?? '').toLowerCase(),
      snippet: (input.snippet ?? '').toLowerCase(),
      body: (input.bodyText ?? '').toLowerCase(),
      category,
      intent,
      reasoning: (input.reasoning ?? '').toLowerCase(),
    }
    const matchFields = (
      input.config?.matchFields ?? ['subject', 'snippet', 'body', 'category', 'intent']
    ).filter((f): f is 'subject' | 'snippet' | 'body' | 'category' | 'intent' | 'reasoning' =>
      ['subject', 'snippet', 'body', 'category', 'intent', 'reasoning'].includes(f)
    )
    const matchMode = input.config?.matchMode === 'all' ? 'all' : 'any'
    const blacklistKeywords = (input.config?.blacklistKeywords ?? [])
      .map((k) => String(k).trim().toLowerCase())
      .filter((k) => k.length > 0)
    const whitelistKeywords = (input.config?.whitelistKeywords ?? [])
      .map((k) => String(k).trim().toLowerCase())
      .filter((k) => k.length > 0)

    const keywordMatches = (keywords: string[]) =>
      keywords.filter((k) => {
        const fieldHits = matchFields.map((field) => fields[field].includes(k))
        return matchMode === 'all' ? fieldHits.every(Boolean) : fieldHits.some(Boolean)
      })

    const blackMatches = keywordMatches(blacklistKeywords)
    const whiteMatches = keywordMatches(whitelistKeywords)
    if (whiteMatches.length > 0) return false

    const keywordHit = blackMatches.length > 0
    const aiCategoryHit = ['spam', 'promotional', 'newsletter', 'marketing'].some(
      (token) => category.includes(token) || intent.includes(token)
    )
    const triggeredBy = keywordHit ? 'keyword' : confidenceOkay && aiCategoryHit ? 'ai' : null
    if (!triggeredBy) {
      return false
    }

    const db = getDatabase()
    const now = new Date()
    const existingPending = await db
      .selectFrom('email_sender_policy_suggestion')
      .select(['id'])
      .where('tenant_id', '=', input.tenantId)
      .where('sender_email_norm', '=', input.senderEmailNorm)
      .where('status', '=', 'pending')
      .where('user_id', '=', input.userId)
      .executeTakeFirst()
    if (existingPending) return false

    await db
      .insertInto('email_sender_policy_suggestion')
      .values({
        tenant_id: input.tenantId,
        email_message_id: input.emailMessageId,
        sender_email_norm: input.senderEmailNorm,
        user_id: input.userId,
        reviewed_by: null,
        reviewed_at: null,
        sender_display: input.senderDisplay ?? null,
        subject: input.subject ?? null,
        snippet: input.snippet ?? null,
        ai_category: input.category ?? null,
        ai_intent: input.intent ?? null,
        ai_confidence: confidence,
        ai_reasoning:
          input.reasoning ??
          [
            `rule_triggered:${triggeredBy}`,
            `black=${blackMatches.join('|') || 'none'}`,
            `white=${whiteMatches.join('|') || 'none'}`,
            `mode=${matchMode}`,
            `fields=${matchFields.join('|')}`,
            `confidence_ok=${String(confidenceOkay)}`,
            `ai_category_hit=${String(aiCategoryHit)}`,
            `confidence=${confidence}`,
            `min_confidence=${minConfidence}`,
          ].join(';'),
        suggested_action: 'deny',
        status: 'pending',
        created_at: now,
        updated_at: now,
      })
      .execute()
    return true
  }

  async listSuggestions(input: {
    tenantId: string
    userId: string
    status?: 'pending' | 'approved' | 'rejected'
    page?: number
    pageSize?: number
  }) {
    const db = getDatabase()
    const pageSize = Math.min(Math.max(Math.trunc(input.pageSize ?? 100), 1), 100)
    const page = Math.max(Math.trunc(input.page ?? 1), 1)

    const statusCountsRaw = await db
      .selectFrom('email_sender_policy_suggestion')
      .select(['status', sql<number>`count(*)::int`.as('count')])
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .groupBy('status')
      .execute()

    const status_counts = {
      pending: 0,
      approved: 0,
      rejected: 0,
    }
    for (const row of statusCountsRaw) {
      const key = row.status as keyof typeof status_counts
      status_counts[key] = Number(row.count ?? 0)
    }

    let totalQuery = db
      .selectFrom('email_sender_policy_suggestion as s')
      .select(sql<number>`count(*)::int`.as('count'))
      .where('s.tenant_id', '=', input.tenantId)
      .where('s.user_id', '=', input.userId)
    if (input.status) {
      totalQuery = totalQuery.where('s.status', '=', input.status)
    }
    const totalRow = await totalQuery.executeTakeFirst()
    const total = Number(totalRow?.count ?? 0)

    const inboxCountExpr = sql<number>`(
      SELECT COUNT(*)::int
      FROM email_message em
      JOIN public.email_message_correspondent_v1 c
        ON c.message_id = em.id AND c.tenant_id = em.tenant_id AND c.user_id = em.user_id
      WHERE c.tenant_id = s.tenant_id AND c.user_id = s.user_id AND c.role = 'from'
        AND c.address = s.sender_email_norm
        AND em.direction = 'inbound' AND ${personalMail('em', input.userId)}
    )`

    let baseQuery = db
      .selectFrom('email_sender_policy_suggestion as s')
      .selectAll('s')
      .select(suggestionSourceReadable(input.userId).as('source_readable'))
      .where('s.tenant_id', '=', input.tenantId)
      .where('s.user_id', '=', input.userId)
    if (input.status) {
      baseQuery = baseQuery.where('s.status', '=', input.status)
    }

    const total_pages = Math.max(1, Math.ceil(total / pageSize))
    const effectivePage = Math.min(page, total_pages)
    const effectiveOffset = (effectivePage - 1) * pageSize

    let suggestions: Array<any> = []
    try {
      suggestions = await baseQuery
        .select(inboxCountExpr.as('inbox_email_count'))
        .orderBy(sql`COALESCE(s.ai_confidence, -1)`, 'desc')
        .orderBy(inboxCountExpr, 'desc')
        .orderBy('s.created_at', 'desc')
        .limit(pageSize)
        .offset(effectiveOffset)
        .execute()
    } catch {
      const fallbackRows = await baseQuery
        .orderBy(sql`COALESCE(s.ai_confidence, -1)`, 'desc')
        .orderBy('s.created_at', 'desc')
        .limit(pageSize)
        .offset(effectiveOffset)
        .execute()
      suggestions = fallbackRows.map((row) => ({ ...row, inbox_email_count: null }))
    }

    return {
      suggestions: suggestions.map(visibleSuggestion),
      pagination: {
        page: effectivePage,
        page_size: pageSize,
        total,
        total_pages,
      },
      status_counts,
    }
  }

  /**
   * The review backlog for Candidate 4(b): one row per suggestion, carrying the sender, its
   * domain, the measured inbound message volume for both grains, the derived origin and a sample
   * subject, ordered by sender volume descending so the heaviest senders are reviewed first.
   *
   * Rank by the indexed sender and domain of this person's readable inbound mail, then load
   * the selected page's examples under the same source policy.
   *
   * Deliberately read-only and deliberately paginated: there is no "approve everything" path here.
   * Approving is `reviewSuggestions`, which only ever acts on ids the reviewer named.
   */
  async listSuggestionBacklog(input: {
    tenantId: string
    userId: string
    status?: 'pending' | 'approved' | 'rejected'
    page?: number
    pageSize?: number
  }): Promise<{
    suggestions: SenderPolicySuggestionBacklogRow[]
    pagination: { page: number; page_size: number; total: number; total_pages: number }
    status_counts: { pending: number; approved: number; rejected: number }
  }> {
    const db = getDatabase()
    const status = input.status ?? 'pending'
    const pageSize = Math.min(Math.max(Math.trunc(input.pageSize ?? 50), 1), 200)
    const page = Math.max(Math.trunc(input.page ?? 1), 1)

    const statusCountsRaw = await db
      .selectFrom('email_sender_policy_suggestion')
      .select(['status', sql<number>`count(*)::int`.as('count')])
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .groupBy('status')
      .execute()

    const status_counts = { pending: 0, approved: 0, rejected: 0 }
    for (const row of statusCountsRaw) {
      const key = row.status as keyof typeof status_counts
      if (key in status_counts) status_counts[key] = Number(row.count ?? 0)
    }

    const total = status_counts[status as keyof typeof status_counts] ?? 0
    const total_pages = Math.max(1, Math.ceil(total / pageSize))
    const effectivePage = Math.min(page, total_pages)
    const offset = (effectivePage - 1) * pageSize

    const result = await sql<{
      id: string
      sender_email_norm: string
      sender_display: string | null
      domain_norm: string | null
      subject: string | null
      suggested_action: string
      status: string
      ai_category: string | null
      ai_intent: string | null
      ai_confidence: number | string | null
      ai_reasoning: string | null
      created_at: Date | string | null
      message_count: number
      domain_message_count: number
      source_readable: boolean
    }>`
      WITH scoped AS (
        SELECT s.id, s.sender_email_norm, NULLIF(split_part(s.sender_email_norm, '@', 2), '') AS domain_norm
        FROM email_sender_policy_suggestion s
        WHERE s.tenant_id = ${input.tenantId}
          AND s.user_id = ${input.userId}
          AND s.status = ${status}
      ),
      sender_volume AS (
        SELECT c.address AS sender_email_norm, COUNT(*)::int AS message_count
        FROM email_message em
        JOIN public.email_message_correspondent_v1 c
          ON c.message_id = em.id AND c.tenant_id = em.tenant_id AND c.user_id = em.user_id
        WHERE c.tenant_id = ${input.tenantId} AND c.user_id = ${input.userId} AND c.role = 'from'
          AND c.address IN (SELECT sender_email_norm FROM scoped)
          AND em.direction = 'inbound' AND ${personalMail('em', input.userId)}
        GROUP BY c.address
      ),
      domain_volume AS (
        SELECT c.domain AS domain_norm, COUNT(*)::int AS message_count
        FROM email_message em
        JOIN public.email_message_correspondent_v1 c
          ON c.message_id = em.id AND c.tenant_id = em.tenant_id AND c.user_id = em.user_id
        WHERE c.tenant_id = ${input.tenantId} AND c.user_id = ${input.userId} AND c.role = 'from'
          AND c.domain IN (SELECT domain_norm FROM scoped WHERE domain_norm IS NOT NULL)
          AND em.direction = 'inbound' AND ${personalMail('em', input.userId)}
        GROUP BY c.domain
      ),
      page AS (
        SELECT
          scoped.*,
          COALESCE(sender_volume.message_count, 0) AS message_count,
          COALESCE(domain_volume.message_count, 0) AS domain_message_count
        FROM scoped
        LEFT JOIN sender_volume ON sender_volume.sender_email_norm = scoped.sender_email_norm
        LEFT JOIN domain_volume ON domain_volume.domain_norm = scoped.domain_norm
        ORDER BY message_count DESC, domain_message_count DESC, scoped.sender_email_norm, scoped.id
        LIMIT ${pageSize}
        OFFSET ${offset}
      )
      SELECT page.*, s.sender_display, s.subject, s.suggested_action, s.status,
        s.ai_category, s.ai_intent, s.ai_confidence, s.ai_reasoning, s.created_at,
        ${suggestionSourceReadable(input.userId)} AS source_readable
      FROM page
      JOIN email_sender_policy_suggestion s ON s.id=page.id AND s.tenant_id=${input.tenantId}
        AND s.user_id=${input.userId}
      ORDER BY page.message_count DESC, page.domain_message_count DESC, page.sender_email_norm, page.id
    `.execute(db)

    const suggestions: SenderPolicySuggestionBacklogRow[] = result.rows.map(visibleSuggestion).map((row) => ({
      id: row.id,
      sender_email_norm: row.sender_email_norm,
      sender_display: row.sender_display ?? null,
      domain_norm: row.domain_norm ?? null,
      suggested_action: row.suggested_action,
      status: row.status,
      origin: classifySuggestionOrigin(row.ai_reasoning),
      ai_category: row.ai_category ?? null,
      ai_intent: row.ai_intent ?? null,
      ai_confidence: row.ai_confidence == null ? null : Number(row.ai_confidence),
      ai_reasoning: row.ai_reasoning ?? null,
      sample_subject: row.subject ?? null,
      message_count: Number(row.message_count ?? 0),
      domain_message_count: Number(row.domain_message_count ?? 0),
      created_at: row.created_at ?? null,
    }))

    return {
      suggestions,
      pagination: { page: effectivePage, page_size: pageSize, total, total_pages },
      status_counts,
    }
  }

  async backfillSuggestionsFromInbox(input: {
    tenantId: string
    userId: string
    limit?: number
    sourceReceivedAfter?: Date
    config?: {
      enabled?: boolean
      minConfidence?: number
      blacklistKeywords?: string[]
      whitelistKeywords?: string[]
      matchFields?: Array<'subject' | 'snippet' | 'body' | 'category' | 'intent' | 'reasoning'>
      matchMode?: 'any' | 'all'
    }
  }): Promise<{ scanned: number; created: number }> {
    if (input.config?.enabled === false) return { scanned: 0, created: 0 }
    const db = getDatabase()
    const limit = Math.min(Math.max(Math.trunc(input.limit ?? 400), 20), 1200)

    let query = db
      .selectFrom('email_message')
      .select([
        'id',
        'tenant_id',
        'user_id',
        'from_addr',
        'subject',
        'snippet',
        'body_text',
        'flags',
      ])
      .where('tenant_id', '=', input.tenantId)
      .where(personalMail('email_message', input.userId))
      .where('deleted_at', 'is', null)
      .where('direction', '=', 'inbound')
      .orderBy('received_at', 'desc')
      .limit(limit)

    if (input.sourceReceivedAfter) {
      query = query.where('received_at', '>', input.sourceReceivedAfter)
    }

    const rows = await query.execute()
    const normalizedRows = await Promise.all(
      rows.map(async (row) => ({ row, senderEmailNorm: await this.resolveSenderEmail(row.from_addr) }))
    )
    const senderEmails = Array.from(
      new Set(
        normalizedRows.flatMap(({ senderEmailNorm }) => (senderEmailNorm ? [senderEmailNorm] : []))
      )
    )
    const existingSuggestions =
      senderEmails.length === 0
        ? []
        : await db
            .selectFrom('email_sender_policy_suggestion')
            .select('sender_email_norm')
            .distinct()
            .where('tenant_id', '=', input.tenantId)
            .where('sender_email_norm', '=', sql<string>`any(${senderEmails}::text[])`)
            .where('user_id', '=', input.userId)
            .execute()
    const seenSenders = new Set(existingSuggestions.map((suggestion) => suggestion.sender_email_norm))

    let created = 0
    for (const { row, senderEmailNorm } of normalizedRows) {
      if (!senderEmailNorm || seenSenders.has(senderEmailNorm)) continue

      // Recheck batch misses before entering a path that can write.
      const existingSuggestion = await db
        .selectFrom('email_sender_policy_suggestion')
        .select(['id'])
        .where('tenant_id', '=', input.tenantId)
        .where('sender_email_norm', '=', senderEmailNorm)
        .where('user_id', '=', input.userId)
        .executeTakeFirst()
      if (existingSuggestion) {
        seenSenders.add(senderEmailNorm)
        continue
      }

      const existingPolicy = await this.resolvePolicyForSender({
        tenantId: input.tenantId,
        userId: input.userId,
        fromAddr: row.from_addr,
      })
      if (existingPolicy.action === 'deny') continue

      const flags =
        row.flags && typeof row.flags === 'object' ? (row.flags as Record<string, any>) : {}
      const triageStepB =
        flags.triage_step_b && typeof flags.triage_step_b === 'object'
          ? (flags.triage_step_b as Record<string, any>)
          : null

      const inserted = await this.createSuggestionFromClassification({
        tenantId: input.tenantId,
        userId: input.userId,
        emailMessageId: row.id,
        senderEmailNorm,
        senderDisplay: typeof row.from_addr === 'string' ? row.from_addr : null,
        subject: row.subject,
        snippet: row.snippet,
        bodyText: row.body_text,
        category: triageStepB?.category ? String(triageStepB.category) : null,
        intent: triageStepB?.intent ? String(triageStepB.intent) : null,
        confidence:
          triageStepB?.confidence != null && Number.isFinite(Number(triageStepB.confidence))
            ? Number(triageStepB.confidence)
            : null,
        reasoning: triageStepB?.reasoning ? String(triageStepB.reasoning) : null,
        config: input.config,
      })
      if (inserted) {
        seenSenders.add(senderEmailNorm)
        created += 1
      }
    }

    return { scanned: rows.length, created }
  }

  async reviewSuggestions(input: {
    tenantId: string
    suggestionIds: string[]
    decision: 'approve' | 'reject'
    userId: string
  }) {
    if (input.suggestionIds.length === 0) {
      return { reviewed: 0, approved: 0, rejected: 0 }
    }
    const db = getDatabase()
    const now = new Date()

    const rows = await db
      .selectFrom('email_sender_policy_suggestion as s')
      .select(['s.id', 's.sender_email_norm', 's.ai_reasoning', 's.subject'])
      .select(suggestionSourceReadable(input.userId).as('source_readable'))
      .where('s.tenant_id', '=', input.tenantId)
      .where('s.user_id', '=', input.userId)
      .where('s.id', 'in', input.suggestionIds)
      .where('s.status', '=', 'pending')
      .execute()
    if (rows.length === 0) return { reviewed: 0, approved: 0, rejected: 0 }

    let approved = 0
    let rejected = 0

    if (input.decision === 'approve') {
      for (const row of rows.map(visibleSuggestion)) {
        await this.upsertPolicy({
          tenantId: input.tenantId,
          senderEmailNorm: row.sender_email_norm,
          action: 'deny',
          source: 'ai_suggested',
          reason: row.ai_reasoning ?? row.subject ?? 'Approved from suggestion queue',
          isActive: true,
          userId: input.userId,
        })
        approved += 1
      }
    } else {
      rejected = rows.length
    }

    await db
      .updateTable('email_sender_policy_suggestion')
      .set({
        status: input.decision === 'approve' ? 'approved' : 'rejected',
        reviewed_by: input.userId,
        reviewed_at: now,
        updated_at: now,
      })
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where(
        'id',
        'in',
        rows.map((row) => row.id)
      )
      .execute()

    return {
      reviewed: rows.length,
      approved,
      rejected,
    }
  }
}

export const emailSenderPolicyService = new EmailSenderPolicyService()
