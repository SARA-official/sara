/**
 * Company suggestions from e-mail sender domains ("Domains, keine Firmen").
 *
 * Read side: one aggregate over the tenant's received mail, grouped by registrable sender domain,
 * then classified in memory. Every domain that is not offered is counted under exactly one reason,
 * so the caller can show "N excluded: ..." instead of silently hiding rows.
 *
 * Write side reuses what exists: CompanyService.create (website = https://<domain>) and
 * CompanyService.addContactsByDomain. Dismissals live in the registered tenant setting
 * `company_domain_suggestions`; they are a visible, bounded, reversible list and never touch the
 * mail gate's sender-domain policy.
 */

import { sql } from 'kysely'
import { getDatabase } from '../config/database'
import { OperationError, ValidationError } from '../utils/errors'
import { companyService } from './CompanyService'
import { ownIdentityService, type OwnIdentityService } from './OwnIdentityService'
import type { RequestActorContext } from './logging/types'
import {
  TenantSettingMutationError,
  tenantSettingsService,
  type TenantSettingsService,
} from './TenantSettingsService'
import {
  BULK_LOCAL_PART_PATTERN,
  TWO_LABEL_PUBLIC_SUFFIXES,
  emailHost,
  isConsumerMailDomain,
  registrableDomain,
} from './senderDomainClassification'

export const COMPANY_DOMAIN_SUGGESTIONS_SETTING_KEY = 'company_domain_suggestions'
export type CompanyDomainSuggestionScope = 'replied' | 'all'
/** Visible bound of the dismissed list. Reaching it is an explicit 409, never a silent drop. */
export const COMPANY_DOMAIN_SUGGESTIONS_DISMISSED_LIMIT = 500
/** How long one tenant's mail aggregate is reused. The response carries `computed_at`. */
export const COMPANY_DOMAIN_SUGGESTIONS_AGGREGATE_TTL_MS = 60_000
/** Grouped subdomain hosts returned per candidate; the full count is always returned beside it. */
const GROUPED_HOST_SAMPLE = 5

export const COMPANY_DOMAIN_EXCLUSION_REASONS = [
  'free_mail',
  'own_domain',
  'existing_company',
  'dismissed',
  'bulk_sender',
] as const
export type CompanyDomainExclusionReason = (typeof COMPANY_DOMAIN_EXCLUSION_REASONS)[number]

interface SenderDomainAggregateRow {
  domain: string | null
  messages: number
  threads: number
  sender_addresses: number
  replied_threads: number
  bulk_local_messages: number
  bulk_marker_messages: number
  personal_messages: number
  first_mail_at: Date | string | null
  last_mail_at: Date | string | null
  grouped_hosts: string[] | null
}

interface SenderDomainAggregate {
  computedAt: Date
  rows: SenderDomainAggregateRow[]
  unparsedSenderMessages: number
}

interface StoredDismissedDomain {
  domain: string
  dismissed_at: string
  dismissed_by: string | null
}

interface StoredCompanyDomainSuggestionSettings {
  dismissed?: StoredDismissedDomain[]
}

export interface CompanyDomainSuggestionContact {
  id: string
  name: string
}

export interface CompanyDomainSuggestionItem {
  domain: string
  /** Subdomain hosts folded into `domain` (sample), e.g. mail.example.com under example.com. */
  grouped_hosts: string[]
  grouped_host_count: number
  threads: number
  messages: number
  sender_addresses: number
  replied_threads: number
  automated_messages: number
  first_mail_at: string | null
  last_mail_at: string | null
  /** Contacts with an address on this domain that have no current company. */
  contacts: CompanyDomainSuggestionContact[]
  excluded_reason: CompanyDomainExclusionReason | null
}

export interface CompanyDomainSuggestionList {
  items: CompanyDomainSuggestionItem[]
  total: number
  page: number
  page_size: number
  list: 'candidates' | 'excluded'
  reason: CompanyDomainExclusionReason | null
  /** Applies to list=candidates: `replied` keeps only domains with an owner-replied thread. */
  scope: CompanyDomainSuggestionScope
  /** Candidate counts for both scopes, independent of the requested one. */
  scope_counts: { replied: number; all: number }
  sender_domains_total: number
  excluded: {
    total: number
    /** Each excluded domain is counted once, under the first reason that applies, in this order. */
    counting: 'first_matching_reason'
    reasons: Array<{ reason: CompanyDomainExclusionReason; count: number }>
  }
  dismissed: Array<{ domain: string; dismissed_at: string }>
  dismissed_limit: number
  /** Received messages without a usable sender address; they belong to no domain. */
  unparsed_sender_messages: number
  computed_at: string
  registrable_domain_rule: 'last_two_labels_with_two_label_suffix_list'
}

function toIso(value: Date | string | null): string | null {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

function timeValue(value: Date | string | null): number {
  if (!value) return 0
  const time = (value instanceof Date ? value : new Date(value)).getTime()
  return Number.isNaN(time) ? 0 : time
}

export class CompanyDomainSuggestionService {
  private readonly aggregateCache = new Map<string, SenderDomainAggregate>()

  constructor(
    private readonly settings: Pick<
      TenantSettingsService,
      'getSettingRecord' | 'upsertSetting'
    > = tenantSettingsService,
    private readonly ownIdentity: Pick<OwnIdentityService, 'getOwnDomains'> = ownIdentityService
  ) {}

  /** Parse a caller-supplied domain; it must already be the registrable domain. */
  normalizeSuggestionDomain(value: unknown): string {
    const domain = typeof value === 'string' ? registrableDomain(value) : null
    if (!domain || domain.length > 253) {
      throw new ValidationError('A valid sender domain is required', 'domain')
    }
    return domain
  }

  private async loadAggregate(tenantId: string, refresh: boolean): Promise<SenderDomainAggregate> {
    const cached = this.aggregateCache.get(tenantId)
    if (
      !refresh &&
      cached &&
      Date.now() - cached.computedAt.getTime() < COMPANY_DOMAIN_SUGGESTIONS_AGGREGATE_TTL_MS
    ) {
      return cached
    }

    const db = getDatabase()
    // Columns: public.email_message (tenant_id, direction, deleted_at, thread_id, from_email_norm,
    // received_at, sent_at, ingested_at, is_auto_generated, raw_headers) -- database/schema-v1/schema.sql.
    // raw_headers is an array of {name, value}. The header test is the expensive part (TOAST), so it
    // runs once per message in a MATERIALIZED CTE and only when the cheaper signals did not decide.
    const result = await sql<SenderDomainAggregateRow>`
      WITH replied AS (
        SELECT DISTINCT o.thread_id
          FROM public.email_message o
         WHERE o.tenant_id = ${tenantId}::uuid
           AND o.direction = 'outbound'
           AND o.deleted_at IS NULL
           AND o.thread_id IS NOT NULL
      ), inbound AS MATERIALIZED (
        SELECT m.thread_id,
               m.from_email_norm,
               COALESCE(m.received_at, m.sent_at, m.ingested_at) AS mail_at,
               split_part(m.from_email_norm, '@', 2) AS host,
               string_to_array(split_part(m.from_email_norm, '@', 2), '.') AS labels,
               (split_part(m.from_email_norm, '@', 1) ~ ${BULK_LOCAL_PART_PATTERN}) AS bulk_local,
               (CASE
                  WHEN m.is_auto_generated THEN true
                  WHEN split_part(m.from_email_norm, '@', 1) ~ ${BULK_LOCAL_PART_PATTERN} THEN false
                  ELSE COALESCE(
                    m.raw_headers @? '$[*] ? ((@.name like_regex "^list-(unsubscribe|id)$" flag "i") || (@.name like_regex "^precedence$" flag "i" && @.value like_regex "^ *(bulk|list|junk) *$" flag "i"))',
                    false
                  )
                END) AS bulk_marker
          FROM public.email_message m
         WHERE m.tenant_id = ${tenantId}::uuid
           AND m.direction = 'inbound'
           AND m.deleted_at IS NULL
      ), keyed AS (
        SELECT i.*,
               CASE
                 WHEN i.from_email_norm IS NULL
                   OR i.from_email_norm !~ '^[^@[:space:]]+@[a-z0-9-]+([.][a-z0-9-]+)+$' THEN NULL
                 WHEN cardinality(i.labels) <= 2 THEN i.host
                 WHEN (i.labels[cardinality(i.labels) - 1] || '.' || i.labels[cardinality(i.labels)])
                      = ANY (${[...TWO_LABEL_PUBLIC_SUFFIXES]}::text[])
                   THEN i.labels[cardinality(i.labels) - 2] || '.' ||
                        i.labels[cardinality(i.labels) - 1] || '.' ||
                        i.labels[cardinality(i.labels)]
                 ELSE i.labels[cardinality(i.labels) - 1] || '.' || i.labels[cardinality(i.labels)]
               END AS domain
          FROM inbound i
      )
      SELECT k.domain,
             count(*)::int AS messages,
             count(DISTINCT k.thread_id)::int AS threads,
             count(DISTINCT k.from_email_norm)::int AS sender_addresses,
             (count(DISTINCT k.thread_id) FILTER (WHERE r.thread_id IS NOT NULL))::int AS replied_threads,
             (count(*) FILTER (WHERE k.bulk_local))::int AS bulk_local_messages,
             (count(*) FILTER (WHERE k.bulk_marker AND NOT COALESCE(k.bulk_local, false)))::int AS bulk_marker_messages,
             (count(*) FILTER (WHERE NOT COALESCE(k.bulk_local, false) AND NOT k.bulk_marker))::int AS personal_messages,
             min(k.mail_at) AS first_mail_at,
             max(k.mail_at) AS last_mail_at,
             (array_agg(DISTINCT k.host) FILTER (WHERE k.host <> k.domain)) AS grouped_hosts
        FROM keyed k
        LEFT JOIN replied r ON r.thread_id = k.thread_id
       GROUP BY k.domain
    `.execute(db)

    const rows: SenderDomainAggregateRow[] = []
    let unparsedSenderMessages = 0
    for (const row of result.rows) {
      if (!row.domain) unparsedSenderMessages += Number(row.messages)
      else rows.push(row)
    }
    const aggregate: SenderDomainAggregate = { computedAt: new Date(), rows, unparsedSenderMessages }

    const now = Date.now()
    for (const [key, entry] of this.aggregateCache) {
      if (now - entry.computedAt.getTime() >= COMPANY_DOMAIN_SUGGESTIONS_AGGREGATE_TTL_MS) {
        this.aggregateCache.delete(key)
      }
    }
    this.aggregateCache.set(tenantId, aggregate)
    return aggregate
  }

  /**
   * The tenant's own domains, read from the one canonical source (OwnIdentityService): strong
   * derivation plus manual additions, minus manual removals. No view-local store exists.
   */
  async getOwnDomains(tenantId: string): Promise<Set<string>> {
    return this.ownIdentity.getOwnDomains(tenantId)
  }

  /** Registrable domains of active companies' websites, with the first company id per domain. */
  private async loadCompanyWebsiteDomains(tenantId: string): Promise<Map<string, string>> {
    const rows = await getDatabase()
      .selectFrom('company')
      .select(['id', 'website'])
      .where('tenant_id', '=', tenantId)
      .where('deleted_at', 'is', null)
      .where('website', 'is not', null)
      .orderBy('created_at', 'asc')
      .execute()
    const domains = new Map<string, string>()
    for (const row of rows) {
      const domain = registrableDomain(row.website)
      if (domain && !domains.has(domain)) domains.set(domain, row.id)
    }
    return domains
  }

  /**
   * Active contacts with their e-mail addresses (same `contacts` JSON fields that
   * CompanyService.addContactsByDomain reads) and whether they currently belong to an active company.
   */
  private async loadContactDomains(tenantId: string): Promise<{
    withCompany: Set<string>
    withoutCompany: Map<string, CompanyDomainSuggestionContact[]>
  }> {
    const db = getDatabase()
    // Columns: contact (id, tenant_id, first_name, last_name, contacts, deleted_at),
    // contact_company (tenant_id, contact_id, company_id, is_current), company (id, deleted_at).
    const result = await sql<{
      id: string
      first_name: string | null
      last_name: string | null
      email: string | null
      has_company: boolean
    }>`
      SELECT c.id,
             c.first_name,
             c.last_name,
             lower(btrim(e.email)) AS email,
             EXISTS (
               SELECT 1
                 FROM public.contact_company cc
                 JOIN public.company co ON co.id = cc.company_id AND co.tenant_id = cc.tenant_id
                WHERE cc.tenant_id = c.tenant_id
                  AND cc.contact_id = c.id
                  AND cc.is_current IS TRUE
                  AND co.deleted_at IS NULL
             ) AS has_company
        FROM public.contact c
       CROSS JOIN LATERAL (
              SELECT c.contacts ->> 'email' AS email
              UNION ALL
              SELECT CASE jsonb_typeof(entry)
                       WHEN 'string' THEN entry #>> '{}'
                       WHEN 'object' THEN COALESCE(entry ->> 'value', entry ->> 'email')
                     END
                FROM jsonb_array_elements(
                       CASE WHEN jsonb_typeof(c.contacts -> 'emails') = 'array'
                            THEN c.contacts -> 'emails' ELSE '[]'::jsonb END
                     ) AS entry
            ) e
       WHERE c.tenant_id = ${tenantId}::uuid
         AND c.deleted_at IS NULL
         AND e.email IS NOT NULL
    `.execute(db)

    const withCompany = new Set<string>()
    const withoutCompany = new Map<string, CompanyDomainSuggestionContact[]>()
    for (const row of result.rows) {
      const domain = registrableDomain(emailHost(row.email))
      if (!domain) continue
      if (row.has_company) {
        withCompany.add(domain)
        continue
      }
      const list = withoutCompany.get(domain) ?? []
      if (!list.some((entry) => entry.id === row.id)) {
        list.push({
          id: row.id,
          name: [row.first_name, row.last_name].filter(Boolean).join(' ').trim(),
        })
      }
      withoutCompany.set(domain, list)
    }
    return { withCompany, withoutCompany }
  }

  private async loadDismissed(
    tenantId: string
  ): Promise<{ revision: number; dismissed: StoredDismissedDomain[] }> {
    const record = await this.settings.getSettingRecord<StoredCompanyDomainSuggestionSettings>(
      tenantId,
      COMPANY_DOMAIN_SUGGESTIONS_SETTING_KEY
    )
    const stored = Array.isArray(record?.value?.dismissed) ? record!.value.dismissed! : []
    const dismissed = stored.filter(
      (entry): entry is StoredDismissedDomain =>
        Boolean(entry) && typeof entry.domain === 'string' && typeof entry.dismissed_at === 'string'
    )
    return { revision: record?.revision ?? 0, dismissed }
  }

  async list(input: {
    tenantId: string
    page: number
    pageSize: number
    scope?: CompanyDomainSuggestionScope
    list?: 'candidates' | 'excluded'
    reason?: CompanyDomainExclusionReason | null
    refresh?: boolean
  }): Promise<CompanyDomainSuggestionList> {
    const [aggregate, ownDomains, companyDomains, contactDomains, dismissedState] =
      await Promise.all([
        this.loadAggregate(input.tenantId, input.refresh === true),
        this.getOwnDomains(input.tenantId),
        this.loadCompanyWebsiteDomains(input.tenantId),
        this.loadContactDomains(input.tenantId),
        this.loadDismissed(input.tenantId),
      ])
    const dismissedDomains = new Set(dismissedState.dismissed.map((entry) => entry.domain))

    const classify = (row: SenderDomainAggregateRow): CompanyDomainExclusionReason | null => {
      const domain = row.domain as string
      if (isConsumerMailDomain(domain)) return 'free_mail'
      if (ownDomains.has(domain)) return 'own_domain'
      if (companyDomains.has(domain) || contactDomains.withCompany.has(domain)) {
        return 'existing_company'
      }
      if (dismissedDomains.has(domain)) return 'dismissed'
      // Automated-only: no message that looks written by a person and the owner never replied.
      if (Number(row.personal_messages) === 0 && Number(row.replied_threads) === 0) {
        return 'bulk_sender'
      }
      return null
    }

    const reasonCounts = new Map<CompanyDomainExclusionReason, number>()
    const candidates: CompanyDomainSuggestionItem[] = []
    const excluded: CompanyDomainSuggestionItem[] = []
    for (const row of aggregate.rows) {
      const reason = classify(row)
      const groupedHosts = [...(row.grouped_hosts ?? [])].sort()
      const item: CompanyDomainSuggestionItem = {
        domain: row.domain as string,
        grouped_hosts: groupedHosts.slice(0, GROUPED_HOST_SAMPLE),
        grouped_host_count: groupedHosts.length,
        threads: Number(row.threads),
        messages: Number(row.messages),
        sender_addresses: Number(row.sender_addresses),
        replied_threads: Number(row.replied_threads),
        automated_messages: Number(row.bulk_local_messages) + Number(row.bulk_marker_messages),
        first_mail_at: toIso(row.first_mail_at),
        last_mail_at: toIso(row.last_mail_at),
        contacts: contactDomains.withoutCompany.get(row.domain as string) ?? [],
        excluded_reason: reason,
      }
      if (reason) {
        reasonCounts.set(reason, (reasonCounts.get(reason) ?? 0) + 1)
        excluded.push(item)
      } else {
        candidates.push(item)
      }
    }

    const order = (left: CompanyDomainSuggestionItem, right: CompanyDomainSuggestionItem) =>
      right.replied_threads - left.replied_threads ||
      timeValue(right.last_mail_at) - timeValue(left.last_mail_at) ||
      left.domain.localeCompare(right.domain)

    const listKind = input.list === 'excluded' ? 'excluded' : 'candidates'
    const reason = listKind === 'excluded' ? (input.reason ?? null) : null
    const scope: CompanyDomainSuggestionScope = input.scope === 'all' ? 'all' : 'replied'
    const repliedCandidates = candidates.filter((item) => item.replied_threads > 0)
    const source =
      listKind === 'candidates'
        ? scope === 'replied'
          ? repliedCandidates
          : candidates
        : reason
          ? excluded.filter((item) => item.excluded_reason === reason)
          : excluded
    source.sort(order)
    const offset = (input.page - 1) * input.pageSize

    return {
      items: source.slice(offset, offset + input.pageSize),
      total: source.length,
      page: input.page,
      page_size: input.pageSize,
      list: listKind,
      reason,
      scope,
      scope_counts: { replied: repliedCandidates.length, all: candidates.length },
      sender_domains_total: aggregate.rows.length,
      excluded: {
        total: excluded.length,
        counting: 'first_matching_reason',
        reasons: COMPANY_DOMAIN_EXCLUSION_REASONS.map((entry) => ({
          reason: entry,
          count: reasonCounts.get(entry) ?? 0,
        })),
      },
      dismissed: dismissedState.dismissed
        .map((entry) => ({ domain: entry.domain, dismissed_at: entry.dismissed_at }))
        .sort((left, right) => right.dismissed_at.localeCompare(left.dismissed_at)),
      dismissed_limit: COMPANY_DOMAIN_SUGGESTIONS_DISMISSED_LIMIT,
      unparsed_sender_messages: aggregate.unparsedSenderMessages,
      computed_at: aggregate.computedAt.toISOString(),
      registrable_domain_rule: 'last_two_labels_with_two_label_suffix_list',
    }
  }

  /**
   * Create the company for a sender domain through the existing create path and link the contacts
   * on that domain through the existing add-by-domain path. Idempotent on the domain: a second call
   * returns the company that already carries it. Never starts a Setup run.
   */
  async accept(input: {
    tenantId: string
    domain: string
    actorContext: RequestActorContext
  }): Promise<{
    company_id: string
    domain: string
    created: boolean
    matched_contacts: number | null
    linked_contacts: number | null
    contact_link_failed: boolean
    setup_available: true
  }> {
    const domain = this.normalizeSuggestionDomain(input.domain)
    if (isConsumerMailDomain(domain)) {
      throw new OperationError(
        'A consumer mail provider cannot become a company',
        'COMPANY_DOMAIN_IS_CONSUMER_MAIL',
        422
      )
    }

    let companyId = (await this.loadCompanyWebsiteDomains(input.tenantId)).get(domain) ?? null
    let created = false
    if (!companyId) {
      try {
        const company = await companyService.create(
          {
            tenant_id: input.tenantId,
            // Neutral placeholder; Setup proposes the real name and the user can edit it.
            name: domain,
            website: `https://${domain}`,
          },
          input.actorContext
        )
        companyId = company.id as string
        created = true
      } catch (error) {
        // A concurrent accept of the same domain created it first: same name, same website.
        if (error instanceof OperationError && error.code === 'COMPANY_NAME_EXISTS') {
          const existing = (await this.loadCompanyWebsiteDomains(input.tenantId)).get(domain)
          if (!existing) throw error
          companyId = existing
        } else {
          throw error
        }
      }
    }

    // The existing create path owns its transaction, so linking is a second step. It is idempotent
    // (only missing links are inserted), so a failed link is repaired by accepting again.
    let matched: number | null = null
    let linked: number | null = null
    let linkFailed = false
    try {
      const result = await companyService.addContactsByDomain(companyId as string, input.tenantId)
      matched = result.matched_contacts
      linked = result.created_links
    } catch (error) {
      linkFailed = true
      console.error('[CompanyDomainSuggestionService] Linking contacts by domain failed', {
        companyId,
        domain,
        error: error instanceof Error ? error.message : String(error),
      })
    }

    return {
      company_id: companyId as string,
      domain,
      created,
      matched_contacts: matched,
      linked_contacts: linked,
      contact_link_failed: linkFailed,
      setup_available: true,
    }
  }

  private async mutateDismissed(
    tenantId: string,
    userId: string | null,
    reason: string,
    change: (current: StoredDismissedDomain[]) => StoredDismissedDomain[] | null
  ): Promise<StoredDismissedDomain[]> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const state = await this.loadDismissed(tenantId)
      const next = change(state.dismissed)
      if (!next) return state.dismissed
      try {
        await this.settings.upsertSetting({
          tenantId,
          key: COMPANY_DOMAIN_SUGGESTIONS_SETTING_KEY,
          value: { dismissed: next },
          actorId: userId,
          actorKind: 'user',
          expectedRevision: state.revision,
          reason,
        })
        return next
      } catch (error) {
        if (
          error instanceof TenantSettingMutationError &&
          error.code === 'STALE_SETTING_REVISION' &&
          attempt < 2
        ) {
          continue
        }
        throw error
      }
    }
    throw new OperationError(
      'The dismissed-domain list changed concurrently; try again',
      'COMPANY_DOMAIN_DISMISS_CONFLICT',
      409
    )
  }

  async dismiss(input: { tenantId: string; domain: string; userId: string | null }) {
    const domain = this.normalizeSuggestionDomain(input.domain)
    const dismissed = await this.mutateDismissed(
      input.tenantId,
      input.userId,
      'company_domain_suggestion_dismissed',
      (current) => {
        if (current.some((entry) => entry.domain === domain)) return null
        if (current.length >= COMPANY_DOMAIN_SUGGESTIONS_DISMISSED_LIMIT) {
          throw new OperationError(
            `The dismissed-domain list is full (${COMPANY_DOMAIN_SUGGESTIONS_DISMISSED_LIMIT}); restore entries before dismissing more`,
            'COMPANY_DOMAIN_DISMISS_LIMIT',
            409,
            { limit: COMPANY_DOMAIN_SUGGESTIONS_DISMISSED_LIMIT }
          )
        }
        return [
          ...current,
          { domain, dismissed_at: new Date().toISOString(), dismissed_by: input.userId },
        ]
      }
    )
    return {
      domain,
      dismissed: true,
      dismissed_count: dismissed.length,
      dismissed_limit: COMPANY_DOMAIN_SUGGESTIONS_DISMISSED_LIMIT,
    }
  }

  /** Undo of a dismissal: the domain is offered again. */
  async restore(input: { tenantId: string; domain: string; userId: string | null }) {
    const domain = this.normalizeSuggestionDomain(input.domain)
    const dismissed = await this.mutateDismissed(
      input.tenantId,
      input.userId,
      'company_domain_suggestion_restored',
      (current) =>
        current.some((entry) => entry.domain === domain)
          ? current.filter((entry) => entry.domain !== domain)
          : null
    )
    return {
      domain,
      dismissed: false,
      dismissed_count: dismissed.length,
      dismissed_limit: COMPANY_DOMAIN_SUGGESTIONS_DISMISSED_LIMIT,
    }
  }
}

export const companyDomainSuggestionService = new CompanyDomainSuggestionService()
