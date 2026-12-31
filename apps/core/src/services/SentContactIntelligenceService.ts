import crypto from 'crypto'
import { sql } from 'kysely'
import { getDatabase } from '../config/database'
import { OperationError } from '../utils/errors'
import { autoContactCreator } from './contacts/auto-create/AutoContactCreator'
import { contactService } from './ContactService'
import { candidateContactIds, knownCandidateAddress } from './contacts/read/contactAddress'
import { ContactLifecycleService, deletedAddressError } from './contacts/lifecycle/service'
import { judgeDisplayNameRoles, type NameScope, type NameRoleCache } from './contacts/DisplayNameRoleJudgment'

type CandidateStatus = 'pending' | 'accepted' | 'rejected' | 'merged'

export function requireReviewedCandidateMerge(
  suggestedContactId: string | null,
  targetContactId: string
): void {
  if (suggestedContactId && suggestedContactId !== targetContactId) {
    throw new OperationError(
      'The suggested contact differs from the chosen target; review their merge with expected versions first',
      'MERGE_REVIEW_REQUIRED',
      409
    )
  }
}

type CounterpartySnapshot = {
  email: string
  display_name: string | null
  domain: string | null
  outbound_count: number
  inbound_count: number
  last_subject: string | null
  last_snippet: string | null
  last_sent_at: string | null
  last_received_at: string | null
  outbound_message_ids: string[]
  inbound_message_ids: string[]
  outbound_contexts: Array<Record<string, unknown>>
  inbound_contexts: Array<Record<string, unknown>>
}

type CandidateListInput = {
  tenantId: string
  /** Candidates come from this member's sent mail. */
  userId: string
  hatId: string
  page: number
  pageSize: number
  search?: string
  status?: CandidateStatus
}

type ManualNameOverride = {
  titleBefore: string | null
  firstName: string
  lastName: string
  titleAfter: string | null
}

type NameParseResult = {
  titleBefore: string | null
  firstName: string
  lastName: string
  titleAfter: string | null
  confidence: number
  requiresReview: boolean
  reasons: string[]
  source: 'display_name' | 'email_localpart' | 'manual_override' | 'fallback_unknown'
  normalizedDisplayName: string | null
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return value as Record<string, unknown>
}

function asRecordArray(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is Record<string, unknown> => !!item && typeof item === 'object')
}

function normalizeEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const next = value.trim().toLowerCase()
  return next.length > 0 ? next : null
}

function normalizeTextFilter(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const next = value.trim()
  return next.length > 0 ? next : null
}

function resolveTextFilters(value: unknown): string[] {
  if (Array.isArray(value)) {
    const normalized = value.flatMap((item) => resolveTextFilters(item))
    return Array.from(new Set(normalized))
  }
  if (typeof value === 'string') {
    const tokens = value
      .split(/[,\n;]+/g)
      .map((item) => item.trim())
      .filter((item) => item.length > 0)
    return Array.from(new Set(tokens))
  }
  return []
}

function resolveEmailFilters(value: unknown): string[] {
  if (Array.isArray(value)) {
    const normalized = value.flatMap((item) => resolveEmailFilters(item))
    return Array.from(new Set(normalized))
  }
  if (typeof value === 'string') {
    const tokens = value
      .split(/[,\n;]+/g)
      .map((item) => normalizeEmail(item))
      .filter((item): item is string => Boolean(item))
    return Array.from(new Set(tokens))
  }
  const single = normalizeEmail(value)
  return single ? [single] : []
}

function isUuid(value: unknown): value is string {
  if (typeof value !== 'string') return false
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
}

function firstUuid(values: unknown): string | null {
  if (!Array.isArray(values)) return null
  for (const value of values) {
    if (isUuid(value)) return value
  }
  return null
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
    return { name: null, email: normalizeEmail(trimmed.replace(/^"|"$/g, '')) }
  }
  if (Array.isArray(value)) {
    for (const row of value) {
      const parsed = extractAddress(row)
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
    const dedupe = new Set<string>()
    const list: Array<{ name: string | null; email: string }> = []
    for (const item of value) {
      const parsed = extractAddress(item)
      if (!parsed.email || dedupe.has(parsed.email)) continue
      dedupe.add(parsed.email)
      list.push({ name: parsed.name, email: parsed.email })
    }
    return list
  }
  const parsed = extractAddress(value)
  return parsed.email ? [{ name: parsed.name, email: parsed.email }] : []
}

function recipientsContainFilter(values: unknown[], filter: string | null): boolean {
  if (!filter) return true
  const needle = filter.toLowerCase()
  for (const value of values) {
    const recipients = extractAddressList(value)
    if (
      recipients.some(
        (entry) =>
          entry.email.toLowerCase().includes(needle) ||
          (entry.name ? entry.name.toLowerCase().includes(needle) : false)
      )
    ) {
      return true
    }
    const raw = JSON.stringify(value || '').toLowerCase()
    if (raw.includes(needle)) return true
  }
  return false
}

function recipientsContainAnyFilter(values: unknown[], filters: string[]): boolean {
  if (filters.length === 0) return true
  return filters.some((filter) => recipientsContainFilter(values, filter))
}

function recipientsContainNoFilter(values: unknown[], filters: string[]): boolean {
  if (filters.length === 0) return true
  return filters.every((filter) => !recipientsContainFilter(values, filter))
}

function textContainsAnyFilter(text: string, filters: string[]): boolean {
  if (filters.length === 0) return true
  const haystack = text.toLowerCase()
  return filters.some((filter) => haystack.includes(filter.toLowerCase()))
}

function textContainsNoFilter(text: string, filters: string[]): boolean {
  if (filters.length === 0) return true
  const haystack = text.toLowerCase()
  return filters.every((filter) => !haystack.includes(filter.toLowerCase()))
}

function extractDomain(email: string | null): string | null {
  if (!email) return null
  const at = email.lastIndexOf('@')
  if (at <= 0 || at >= email.length - 1) return null
  return email.slice(at + 1).toLowerCase()
}

function extractContactEmails(payload: Record<string, unknown>): string[] {
  const out = new Set<string>()
  const primary = normalizeEmail(payload.email)
  if (primary) out.add(primary)
  const fromList = extractAddressList(payload.emails)
  for (const entry of fromList) {
    if (entry.email) out.add(entry.email)
  }
  if (Array.isArray(payload.emails)) {
    for (const item of payload.emails) {
      const value = normalizeEmail(item)
      if (value) out.add(value)
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const row = item as Record<string, unknown>
        const candidate =
          normalizeEmail(row.value) ||
          normalizeEmail(row.email) ||
          normalizeEmail(row.address) ||
          normalizeEmail(row.raw)
        if (candidate) out.add(candidate)
      }
    }
  }
  return [...out]
}

function truncate(value: string | null | undefined, max = 320): string {
  const text = (value || '').trim()
  if (!text) return ''
  return text.length > max ? `${text.slice(0, max - 3)}...` : text
}

function detectLanguage(input: string): 'de' | 'en' | 'unknown' {
  const text = input.toLowerCase()
  if (!text.trim()) return 'unknown'
  const deSignals = [
    ' und ',
    ' der ',
    ' die ',
    ' das ',
    ' bitte ',
    'anfrage',
    'rechnung',
    'angebot',
  ]
  const enSignals = [' and ', ' the ', ' please ', 'request', 'invoice', 'offer', 'meeting']
  const deScore =
    deSignals.filter((signal) => text.includes(signal)).length + (/[äöüß]/.test(text) ? 2 : 0)
  const enScore = enSignals.filter((signal) => text.includes(signal)).length
  if (deScore === 0 && enScore === 0) return 'unknown'
  return deScore >= enScore ? 'de' : 'en'
}

function keywordHits(text: string): Record<string, number> {
  const patterns: Array<{ key: string; regex: RegExp }> = [
    { key: 'request', regex: /\b(request|anfrage|please|kannst|could you)\b/gi },
    { key: 'offer', regex: /\b(offer|angebot|proposal|quote)\b/gi },
    { key: 'invoice', regex: /\b(invoice|rechnung|payment|zahlung|contract|vertrag)\b/gi },
    { key: 'meeting', regex: /\b(meeting|call|termin|besprechung)\b/gi },
    { key: 'deadline', regex: /\b(deadline|due|frist|fällig|tomorrow)\b/gi },
    { key: 'follow_up', regex: /\b(follow[ -]?up|nachfassen|reminder|erinnerung)\b/gi },
  ]
  const result: Record<string, number> = {}
  for (const row of patterns) {
    const matches = text.match(row.regex)
    result[row.key] = matches ? matches.length : 0
  }
  return result
}

function scoreClamp(value: number): number {
  if (value < 0) return 0
  if (value > 1) return 1
  return Number(value.toFixed(2))
}

function normalizeToken(token: string): string {
  const trimmed = token.trim().replace(/^[^a-zA-Z0-9]+|[^a-zA-Z0-9]+$/g, '')
  if (!trimmed) return ''
  return trimmed
    .split(/([-'’])/g)
    .map((part) => {
      if (!part || part === '-' || part === "'" || part === '’') return part
      return part.charAt(0).toUpperCase() + part.slice(1).toLowerCase()
    })
    .join('')
}

function asNonEmpty(value: string | null | undefined): string | null {
  const text = typeof value === 'string' ? value.trim() : ''
  return text.length > 0 ? text : null
}

function parseDisplayNameCandidate(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  const match = raw.trim().match(/^(.*)<([^>]+)>$/)
  const maybeName = match ? match[1] : raw
  const normalized = maybeName
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/^['"]+|['"]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return normalized.length > 0 ? normalized : null
}

function nameFromEmailLocalPart(email: string): NameParseResult {
  const localPartRaw = email.split('@')[0] || ''
  const localPart = localPartRaw.toLowerCase().split('+')[0]
  const reasons: string[] = ['email_localpart_fallback']
  if (!localPart) {
    return {
      titleBefore: null,
      firstName: 'Unknown',
      lastName: 'Contact',
      titleAfter: null,
      confidence: 0.1,
      requiresReview: true,
      reasons: ['missing_email_localpart'],
      source: 'fallback_unknown',
      normalizedDisplayName: null,
    }
  }

  const tokenSource = localPart
    .replace(/[^a-z0-9._-]+/g, ' ')
    .replace(/[._-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const tokens = tokenSource
    .split(' ')
    .map((token) => token.replace(/[0-9]+/g, '').trim())
    .filter((token) => token.length > 0)

  if (tokens.length >= 2) {
    return {
      titleBefore: null,
      firstName: normalizeToken(tokens[0]) || 'Unknown',
      lastName: normalizeToken(tokens.slice(1).join(' ')) || 'Contact',
      titleAfter: null,
      confidence: 0.66,
      requiresReview: true,
      reasons: [...reasons, 'split_by_separator'],
      source: 'email_localpart',
      normalizedDisplayName: null,
    }
  }

  const token = tokens[0] || localPart.replace(/[0-9]+/g, '')
  if (/^[a-z][a-z]{3,}$/.test(token)) {
    return {
      titleBefore: null,
      firstName: normalizeToken(token.slice(0, 1)) || 'Unknown',
      lastName: normalizeToken(token.slice(1)) || 'Contact',
      titleAfter: null,
      confidence: 0.58,
      requiresReview: true,
      reasons: [...reasons, 'initial_plus_surname_guess'],
      source: 'email_localpart',
      normalizedDisplayName: null,
    }
  }

  return {
    titleBefore: null,
    firstName: normalizeToken(token) || 'Unknown',
    lastName: 'Contact',
    titleAfter: null,
    confidence: 0.45,
    requiresReview: true,
    reasons: [...reasons, 'single_token_localpart'],
    source: 'email_localpart',
    normalizedDisplayName: null,
  }
}

export async function parseNameFromDisplayOrEmail(input: {
  scope: NameScope
  cache?: NameRoleCache
  displayName: string | null
  email: string
  manualOverride?: ManualNameOverride | null
}): Promise<NameParseResult> {
  if (input.manualOverride) {
    return {
      titleBefore: asNonEmpty(input.manualOverride.titleBefore),
      firstName: normalizeToken(input.manualOverride.firstName) || 'Unknown',
      lastName: normalizeToken(input.manualOverride.lastName) || 'Contact',
      titleAfter: asNonEmpty(input.manualOverride.titleAfter),
      confidence: 1,
      requiresReview: false,
      reasons: ['manual_override'],
      source: 'manual_override',
      normalizedDisplayName: asNonEmpty(input.displayName),
    }
  }

  const display = parseDisplayNameCandidate(input.displayName)
  if (!display) {
    const fallback = nameFromEmailLocalPart(input.email)
    return {
      ...fallback,
      reasons: ['display_name_missing', ...fallback.reasons],
    }
  }

  let working = display
  const reasons: string[] = []
  if (working.includes('|')) {
    const segments = working
      .split('|')
      .map((part) => part.trim())
      .filter((part) => part.length > 0)
    if (segments.length > 0) {
      working = segments.sort((a, b) => b.length - a.length)[0]
      reasons.push('trimmed_alias_segment')
    }
  }

  working = working
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  if (working.includes('@')) {
    const fallback = nameFromEmailLocalPart(input.email)
    return {
      ...fallback,
      reasons: ['display_name_looks_like_email', ...fallback.reasons],
      normalizedDisplayName: display,
    }
  }

  const commaMatch = working.match(/^([^,]+),\s*(.+)$/)
  if (commaMatch) {
    working = `${commaMatch[2]} ${commaMatch[1]}`
    reasons.push('comma_inverted')
  }

  const roles = await judgeDisplayNameRoles({ scope: input.scope, displayName: working,
    emailLocalPart: input.email.split('@')[0] || '', cache: input.cache })
  const words = roles ?? [...new Intl.Segmenter('de', { granularity: 'word' }).segment(working)]
    .filter(word => word.isWordLike).map(word => ({ word: word.segment, start: word.index, end: word.index + word.segment.length, role: 'person' as const }))
  if (roles && roles.some(word => word.role === 'not_a_person')) {
    return { ...nameFromEmailLocalPart(input.email), requiresReview: true, confidence: 0.1,
      reasons: ['display_name_not_a_person'], normalizedDisplayName: display }
  }
  const person = words.filter(word => word.role === 'person')
  const before = words.filter(word => word.role === 'honorific_prefix')
  const after = words.filter(word => word.role === 'post_nominal')
  const spanEnd = (end: number) => working[end] === '.' ? end + 1 : end
  const title = (items: typeof words) => items.length ? working.slice(items[0].start, spanEnd(items[items.length - 1].end)).trim() : null
  if (!person.length) return { ...nameFromEmailLocalPart(input.email), requiresReview: true,
    reasons: [roles ? 'insufficient_name_tokens' : 'name_roles_unjudged'], normalizedDisplayName: display }
  const firstName = person.length === 1 && roles ? 'Unknown' : working.slice(person[0].start, spanEnd(person[0].end))
  const lastName = person.length > 1 ? working.slice(person[1].start, spanEnd(person[person.length - 1].end)) : roles ? working.slice(person[0].start, spanEnd(person[0].end)) : 'Contact'
  return { titleBefore: title(before), firstName, lastName, titleAfter: title(after),
    confidence: roles ? 0.88 : 0.45,
    requiresReview: !roles,
    reasons: [...reasons, roles ? 'parsed_display_name' : 'name_roles_unjudged'],
    source: 'display_name', normalizedDisplayName: display }

}

function extractManualOverride(sourceJson: Record<string, unknown>): ManualNameOverride | null {
  const override = asRecord(sourceJson.manual_name_override)
  const firstName = asNonEmpty(typeof override.first_name === 'string' ? override.first_name : null)
  const lastName = asNonEmpty(typeof override.last_name === 'string' ? override.last_name : null)
  if (!firstName || !lastName) return null
  return {
    titleBefore: asNonEmpty(
      typeof override.title_before === 'string' ? override.title_before : null
    ),
    firstName,
    lastName,
    titleAfter: asNonEmpty(typeof override.title_after === 'string' ? override.title_after : null),
  }
}

function toNameParseJson(parse: NameParseResult): Record<string, unknown> {
  return {
    title_before: parse.titleBefore,
    first_name: parse.firstName,
    last_name: parse.lastName,
    title_after: parse.titleAfter,
    confidence: parse.confidence,
    requires_review: parse.requiresReview,
    reasons: parse.reasons,
    source: parse.source,
    normalized_display_name: parse.normalizedDisplayName,
  }
}

export class SentContactIntelligenceService {
  private readonly db = getDatabase()

  async buildSentIncomingMap(input: {
    tenantId: string
    userId: string
    contextStage: Record<string, unknown>
    includeCc: boolean
    inboundLimit?: number
  }) {
    const sentOnboarding = asRecord(input.contextStage.sent_email_onboarding)
    const sinceIso =
      typeof sentOnboarding.since === 'string' && sentOnboarding.since.length > 0
        ? sentOnboarding.since
        : null
    const sinceDate = sinceIso ? new Date(sinceIso) : null
    const senderFilters = resolveEmailFilters(sentOnboarding.sender_filters)
    const senderInclude = resolveEmailFilters(sentOnboarding.sender_include)
    const senderExclude = resolveEmailFilters(sentOnboarding.sender_exclude)
    if (senderFilters.length === 0) {
      if (senderInclude.length > 0) {
        senderFilters.push(...senderInclude)
      }
    }
    if (senderFilters.length === 0) {
      const legacyHatEmailFilter = normalizeEmail(sentOnboarding.hat_email_filter)
      if (legacyHatEmailFilter) senderFilters.push(legacyHatEmailFilter)
    }
    const senderFilterSet = new Set(senderFilters)
    const senderExcludeSet = new Set(senderExclude)
    const hatEmailFilter = senderFilters[0] || null
    const receiverInclude = resolveTextFilters(sentOnboarding.receiver_include)
    const receiverExclude = resolveTextFilters(sentOnboarding.receiver_exclude)
    const subjectInclude = resolveTextFilters(sentOnboarding.subject_include)
    const subjectExclude = resolveTextFilters(sentOnboarding.subject_exclude)
    const contentInclude = resolveTextFilters(sentOnboarding.content_include)
    const contentExclude = resolveTextFilters(sentOnboarding.content_exclude)
    const receiverFilter = normalizeTextFilter(sentOnboarding.receiver_filter)
    const subjectFilter = normalizeTextFilter(sentOnboarding.subject_filter)
    const contentFilter = normalizeTextFilter(sentOnboarding.content_filter)
    const receiverIncludeFilters =
      receiverInclude.length > 0 ? receiverInclude : receiverFilter ? [receiverFilter] : []
    const subjectIncludeFilters =
      subjectInclude.length > 0 ? subjectInclude : subjectFilter ? [subjectFilter] : []
    const contentIncludeFilters =
      contentInclude.length > 0 ? contentInclude : contentFilter ? [contentFilter] : []
    let outboundItems = asRecordArray(sentOnboarding.items)
    const counterparties = new Map<string, CounterpartySnapshot>()

    const ensureCounterparty = (email: string, displayName: string | null) => {
      let row = counterparties.get(email)
      if (!row) {
        row = {
          email,
          display_name: displayName,
          domain: extractDomain(email),
          outbound_count: 0,
          inbound_count: 0,
          last_subject: null,
          last_snippet: null,
          last_sent_at: null,
          last_received_at: null,
          outbound_message_ids: [],
          inbound_message_ids: [],
          outbound_contexts: [],
          inbound_contexts: [],
        }
        counterparties.set(email, row)
      } else if (!row.display_name && displayName) {
        row.display_name = displayName
      }
      return row
    }

    if (outboundItems.length === 0) {
      let outboundQuery = this.db
        .selectFrom('email_message as em')
        .select([
          'em.id',
          'em.subject',
          'em.snippet',
          'em.body_text',
          'em.sent_at',
          'em.received_at',
          'em.from_addr',
          'em.to_addrs',
          'em.cc_addrs',
          'em.bcc_addrs',
        ])
        .where('em.tenant_id', '=', input.tenantId)
        .where('em.user_id', '=', input.userId)
        .where('em.deleted_at', 'is', null)

      if (sinceDate) {
        outboundQuery = outboundQuery.where(
          sql<boolean>`COALESCE(em.sent_at, em.received_at, em.ingested_at, em.updated_at) >= ${sinceDate}`
        )
      }
      if (senderFilters.length > 0) {
        outboundQuery = outboundQuery.where(
          sql<boolean>`LOWER(COALESCE(em.from_addr->>'email', em.from_addr->>'address', '')) IN (${sql.join(
            senderFilters
          )})`
        )
      } else {
        outboundQuery = outboundQuery.where('em.direction', '=', 'outbound')
      }
      if (senderExclude.length > 0) {
        outboundQuery = outboundQuery.where(
          sql<boolean>`LOWER(COALESCE(em.from_addr->>'email', em.from_addr->>'address', '')) NOT IN (${sql.join(
            senderExclude
          )})`
        )
      }
      if (receiverIncludeFilters.length > 0) {
        const includeClauses = receiverIncludeFilters.map((receiver) => {
          const receiverLike = `%${receiver}%`
          return sql<boolean>`(
            CAST(COALESCE(em.to_addrs, '[]'::jsonb) AS TEXT) ILIKE ${receiverLike}
            OR CAST(COALESCE(em.cc_addrs, '[]'::jsonb) AS TEXT) ILIKE ${receiverLike}
            OR CAST(COALESCE(em.bcc_addrs, '[]'::jsonb) AS TEXT) ILIKE ${receiverLike}
          )`
        })
        outboundQuery = outboundQuery.where(
          includeClauses.length === 1
            ? includeClauses[0]
            : sql<boolean>`(${sql.join(includeClauses, sql` OR `)})`
        )
      }
      if (receiverExclude.length > 0) {
        for (const receiver of receiverExclude) {
          const receiverLike = `%${receiver}%`
          outboundQuery = outboundQuery.where(
            sql<boolean>`NOT (
              CAST(COALESCE(em.to_addrs, '[]'::jsonb) AS TEXT) ILIKE ${receiverLike}
              OR CAST(COALESCE(em.cc_addrs, '[]'::jsonb) AS TEXT) ILIKE ${receiverLike}
              OR CAST(COALESCE(em.bcc_addrs, '[]'::jsonb) AS TEXT) ILIKE ${receiverLike}
            )`
          )
        }
      }
      if (subjectIncludeFilters.length > 0) {
        const includeClauses = subjectIncludeFilters.map((subjectToken) => {
          const subjectLike = `%${subjectToken}%`
          return sql<boolean>`COALESCE(em.subject, '') ILIKE ${subjectLike}`
        })
        outboundQuery = outboundQuery.where(
          includeClauses.length === 1
            ? includeClauses[0]
            : sql<boolean>`(${sql.join(includeClauses, sql` OR `)})`
        )
      }
      if (subjectExclude.length > 0) {
        for (const subjectToken of subjectExclude) {
          const subjectLike = `%${subjectToken}%`
          outboundQuery = outboundQuery.where(
            sql<boolean>`COALESCE(em.subject, '') NOT ILIKE ${subjectLike}`
          )
        }
      }
      if (contentIncludeFilters.length > 0) {
        const includeClauses = contentIncludeFilters.map((contentToken) => {
          const contentLike = `%${contentToken}%`
          return sql<boolean>`(
            COALESCE(em.snippet, '') ILIKE ${contentLike}
            OR COALESCE(em.body_text, '') ILIKE ${contentLike}
          )`
        })
        outboundQuery = outboundQuery.where(
          includeClauses.length === 1
            ? includeClauses[0]
            : sql<boolean>`(${sql.join(includeClauses, sql` OR `)})`
        )
      }
      if (contentExclude.length > 0) {
        for (const contentToken of contentExclude) {
          const contentLike = `%${contentToken}%`
          outboundQuery = outboundQuery.where(
            sql<boolean>`NOT (
              COALESCE(em.snippet, '') ILIKE ${contentLike}
              OR COALESCE(em.body_text, '') ILIKE ${contentLike}
            )`
          )
        }
      }

      const outboundRows = await outboundQuery
        .orderBy(sql`COALESCE(em.sent_at, em.received_at, em.ingested_at, em.updated_at)`, 'desc')
        .limit(1500)
        .execute()

      outboundItems = outboundRows.map((row) => ({
        message_id: row.id,
        subject: row.subject || '',
        snippet: truncate(row.snippet || row.body_text || '', 320),
        from_email: normalizeEmail(extractAddress(row.from_addr).email),
        sent_at: row.sent_at
          ? row.sent_at.toISOString()
          : row.received_at
            ? row.received_at.toISOString()
            : null,
        to_recipients: row.to_addrs,
        cc_recipients: row.cc_addrs,
        bcc_recipients: row.bcc_addrs,
      }))
    }

    if (
      senderFilters.length > 0 ||
      senderExclude.length > 0 ||
      receiverIncludeFilters.length > 0 ||
      receiverExclude.length > 0 ||
      subjectIncludeFilters.length > 0 ||
      subjectExclude.length > 0 ||
      contentIncludeFilters.length > 0 ||
      contentExclude.length > 0
    ) {
      outboundItems = outboundItems.filter((outbound) => {
        const fromEmail = normalizeEmail(outbound.from_email)
        if (senderFilters.length > 0 && fromEmail && !senderFilterSet.has(fromEmail)) {
          return false
        }
        if (fromEmail && senderExcludeSet.has(fromEmail)) {
          return false
        }
        if (
          !recipientsContainAnyFilter(
            [outbound.to_recipients, outbound.cc_recipients, outbound.bcc_recipients],
            receiverIncludeFilters
          )
        ) {
          return false
        }
        if (
          !recipientsContainNoFilter(
            [outbound.to_recipients, outbound.cc_recipients, outbound.bcc_recipients],
            receiverExclude
          )
        ) {
          return false
        }
        const subject = typeof outbound.subject === 'string' ? outbound.subject : ''
        if (!textContainsAnyFilter(subject, subjectIncludeFilters)) {
          return false
        }
        if (!textContainsNoFilter(subject, subjectExclude)) {
          return false
        }
        const bodySnippet = typeof outbound.snippet === 'string' ? outbound.snippet : ''
        if (!textContainsAnyFilter(bodySnippet, contentIncludeFilters)) {
          return false
        }
        if (!textContainsNoFilter(bodySnippet, contentExclude)) {
          return false
        }
        return true
      })
    }

    for (const outbound of outboundItems) {
      const messageId = typeof outbound.message_id === 'string' ? outbound.message_id : null
      const subject = typeof outbound.subject === 'string' ? outbound.subject : ''
      const snippet = typeof outbound.snippet === 'string' ? outbound.snippet : ''
      const sentAt =
        typeof outbound.sent_at === 'string' && outbound.sent_at.length > 0
          ? outbound.sent_at
          : null

      const toRecipients = extractAddressList(outbound.to_recipients)
      const ccRecipients = input.includeCc ? extractAddressList(outbound.cc_recipients) : []
      const bccRecipients = input.includeCc ? extractAddressList(outbound.bcc_recipients) : []
      const recipients = [...toRecipients, ...ccRecipients, ...bccRecipients]
      for (const recipient of recipients) {
        const row = ensureCounterparty(recipient.email, recipient.name)
        row.outbound_count += 1
        row.last_subject = subject || row.last_subject
        row.last_snippet = truncate(snippet || row.last_snippet, 280) || row.last_snippet
        row.last_sent_at = sentAt || row.last_sent_at
        if (isUuid(messageId) && !row.outbound_message_ids.includes(messageId)) {
          row.outbound_message_ids.push(messageId)
        }
        row.outbound_contexts.push({
          message_id: messageId,
          role: ccRecipients.some((cc) => cc.email === recipient.email)
            ? 'cc'
            : bccRecipients.some((bcc) => bcc.email === recipient.email)
              ? 'bcc'
              : 'to',
          subject,
          snippet: truncate(snippet, 280),
          sent_at: sentAt,
        })
      }
    }

    let inboundQuery = this.db
      .selectFrom('email_message as em')
      .select([
        'em.id',
        'em.subject',
        'em.snippet',
        'em.body_text',
        'em.received_at',
        'em.from_addr',
        'em.to_addrs',
        'em.cc_addrs',
        'em.bcc_addrs',
      ])
      .where('em.tenant_id', '=', input.tenantId)
      .where('em.user_id', '=', input.userId)
      .where('em.deleted_at', 'is', null)

    if (sinceDate) {
      inboundQuery = inboundQuery.where(
        sql<boolean>`COALESCE(em.received_at, em.sent_at, em.ingested_at, em.updated_at) >= ${sinceDate}`
      )
    }
    if (senderFilters.length > 0) {
      const senderRecipientClauses = senderFilters.map((senderFilter) => {
        const senderLike = `%${senderFilter}%`
        return sql<boolean>`(
          CAST(COALESCE(em.to_addrs, '[]'::jsonb) AS TEXT) ILIKE ${senderLike}
          OR CAST(COALESCE(em.cc_addrs, '[]'::jsonb) AS TEXT) ILIKE ${senderLike}
          OR CAST(COALESCE(em.bcc_addrs, '[]'::jsonb) AS TEXT) ILIKE ${senderLike}
        )`
      })
      inboundQuery = inboundQuery.where(
        senderRecipientClauses.length === 1
          ? senderRecipientClauses[0]
          : sql<boolean>`(${sql.join(senderRecipientClauses, sql` OR `)})`
      )
      inboundQuery = inboundQuery.where(
        sql<boolean>`LOWER(COALESCE(em.from_addr->>'email', em.from_addr->>'address', '')) NOT IN (${sql.join(
          senderFilters
        )})`
      )
    } else {
      inboundQuery = inboundQuery.where('em.direction', '=', 'inbound')
    }
    if (senderExclude.length > 0) {
      inboundQuery = inboundQuery.where(
        sql<boolean>`LOWER(COALESCE(em.from_addr->>'email', em.from_addr->>'address', '')) NOT IN (${sql.join(
          senderExclude
        )})`
      )
    }
    if (receiverIncludeFilters.length > 0) {
      const includeClauses = receiverIncludeFilters.map((receiver) => {
        const receiverLike = `%${receiver}%`
        return sql<boolean>`(
          LOWER(COALESCE(em.from_addr->>'email', em.from_addr->>'address', '')) ILIKE ${receiverLike}
          OR COALESCE(em.from_addr->>'name', '') ILIKE ${receiverLike}
          OR CAST(COALESCE(em.to_addrs, '[]'::jsonb) AS TEXT) ILIKE ${receiverLike}
          OR CAST(COALESCE(em.cc_addrs, '[]'::jsonb) AS TEXT) ILIKE ${receiverLike}
          OR CAST(COALESCE(em.bcc_addrs, '[]'::jsonb) AS TEXT) ILIKE ${receiverLike}
        )`
      })
      inboundQuery = inboundQuery.where(
        includeClauses.length === 1
          ? includeClauses[0]
          : sql<boolean>`(${sql.join(includeClauses, sql` OR `)})`
      )
    }
    if (receiverExclude.length > 0) {
      for (const receiver of receiverExclude) {
        const receiverLike = `%${receiver}%`
        inboundQuery = inboundQuery.where(
          sql<boolean>`NOT (
            LOWER(COALESCE(em.from_addr->>'email', em.from_addr->>'address', '')) ILIKE ${receiverLike}
            OR COALESCE(em.from_addr->>'name', '') ILIKE ${receiverLike}
            OR CAST(COALESCE(em.to_addrs, '[]'::jsonb) AS TEXT) ILIKE ${receiverLike}
            OR CAST(COALESCE(em.cc_addrs, '[]'::jsonb) AS TEXT) ILIKE ${receiverLike}
            OR CAST(COALESCE(em.bcc_addrs, '[]'::jsonb) AS TEXT) ILIKE ${receiverLike}
          )`
        )
      }
    }
    if (subjectIncludeFilters.length > 0) {
      const includeClauses = subjectIncludeFilters.map((subjectToken) => {
        const subjectLike = `%${subjectToken}%`
        return sql<boolean>`COALESCE(em.subject, '') ILIKE ${subjectLike}`
      })
      inboundQuery = inboundQuery.where(
        includeClauses.length === 1
          ? includeClauses[0]
          : sql<boolean>`(${sql.join(includeClauses, sql` OR `)})`
      )
    }
    if (subjectExclude.length > 0) {
      for (const subjectToken of subjectExclude) {
        const subjectLike = `%${subjectToken}%`
        inboundQuery = inboundQuery.where(
          sql<boolean>`COALESCE(em.subject, '') NOT ILIKE ${subjectLike}`
        )
      }
    }
    if (contentIncludeFilters.length > 0) {
      const includeClauses = contentIncludeFilters.map((contentToken) => {
        const contentLike = `%${contentToken}%`
        return sql<boolean>`(
          COALESCE(em.snippet, '') ILIKE ${contentLike}
          OR COALESCE(em.body_text, '') ILIKE ${contentLike}
        )`
      })
      inboundQuery = inboundQuery.where(
        includeClauses.length === 1
          ? includeClauses[0]
          : sql<boolean>`(${sql.join(includeClauses, sql` OR `)})`
      )
    }
    if (contentExclude.length > 0) {
      for (const contentToken of contentExclude) {
        const contentLike = `%${contentToken}%`
        inboundQuery = inboundQuery.where(
          sql<boolean>`NOT (
            COALESCE(em.snippet, '') ILIKE ${contentLike}
            OR COALESCE(em.body_text, '') ILIKE ${contentLike}
          )`
        )
      }
    }

    inboundQuery = inboundQuery.orderBy(
      sql`COALESCE(em.received_at, em.sent_at, em.ingested_at, em.updated_at)`,
      'desc'
    )

    const inboundRows = await inboundQuery.limit(input.inboundLimit ?? 2000).execute()
    for (const inbound of inboundRows) {
      const sender = extractAddress(inbound.from_addr)
      if (!sender.email) continue
      const row = ensureCounterparty(sender.email, sender.name)
      row.inbound_count += 1
      row.last_subject = (inbound.subject || row.last_subject) as string | null
      row.last_snippet = truncate(
        (inbound.snippet || inbound.body_text || row.last_snippet) as string,
        280
      )
      row.last_received_at = inbound.received_at
        ? inbound.received_at.toISOString()
        : row.last_received_at
      if (!row.inbound_message_ids.includes(inbound.id)) {
        row.inbound_message_ids.push(inbound.id)
      }
      row.inbound_contexts.push({
        message_id: inbound.id,
        role: 'from',
        subject: inbound.subject || '',
        snippet: truncate(inbound.snippet || inbound.body_text || '', 280),
        received_at: inbound.received_at ? inbound.received_at.toISOString() : null,
      })
    }

    const counterpartiesSorted = Array.from(counterparties.values()).sort((a, b) => {
      if (b.outbound_count !== a.outbound_count) return b.outbound_count - a.outbound_count
      if (b.inbound_count !== a.inbound_count) return b.inbound_count - a.inbound_count
      return a.email.localeCompare(b.email)
    })

    return {
      stage: 'sent_incoming_map',
      since: sinceIso,
      hat_email_filter: hatEmailFilter,
      sender_filters: senderFilters,
      sender_include: senderFilters,
      sender_exclude: senderExclude,
      receiver_filter: receiverFilter,
      receiver_include: receiverIncludeFilters,
      receiver_exclude: receiverExclude,
      subject_filter: subjectFilter,
      subject_include: subjectIncludeFilters,
      subject_exclude: subjectExclude,
      content_filter: contentFilter,
      content_include: contentIncludeFilters,
      content_exclude: contentExclude,
      counterparties_count: counterpartiesSorted.length,
      outbound_messages_scanned: outboundItems.length,
      inbound_messages_scanned: inboundRows.length,
      counterparties: counterpartiesSorted.slice(0, 1000),
    }
  }

  buildLanguageKeywordExtraction(input: { mapStage: Record<string, unknown> }) {
    const counterparties = asRecordArray(input.mapStage.counterparties)
    const languageTotals: Record<string, number> = {}
    const keywordTotals: Record<string, number> = {}

    const enriched = counterparties.map((row) => {
      const snippets: string[] = []
      for (const item of asRecordArray(row.outbound_contexts)) {
        const subject = typeof item.subject === 'string' ? item.subject : ''
        const snippet = typeof item.snippet === 'string' ? item.snippet : ''
        snippets.push(`${subject} ${snippet}`.trim())
      }
      for (const item of asRecordArray(row.inbound_contexts)) {
        const subject = typeof item.subject === 'string' ? item.subject : ''
        const snippet = typeof item.snippet === 'string' ? item.snippet : ''
        snippets.push(`${subject} ${snippet}`.trim())
      }
      const corpus = snippets.join(' ').trim()
      const language = detectLanguage(corpus)
      const hits = keywordHits(corpus)
      languageTotals[language] = (languageTotals[language] ?? 0) + 1
      for (const [key, value] of Object.entries(hits)) {
        keywordTotals[key] = (keywordTotals[key] ?? 0) + value
      }
      return {
        ...row,
        language,
        keyword_hits: hits,
      }
    })

    return {
      stage: 'language_keyword_extract',
      counterparties_count: enriched.length,
      language_totals: languageTotals,
      keyword_totals: keywordTotals,
      counterparties: enriched,
    }
  }

  async buildHatInitiativeTaskHints(input: {
    tenantId: string
    hatId: string
    mapStage: Record<string, unknown>
  }) {
    const counterparties = asRecordArray(input.mapStage.counterparties)
    const [initiatives, tasks] = await Promise.all([
      this.db
        .selectFrom('initiative')
        .select(['id', 'name', 'definition', 'status'])
        .where('tenant_id', '=', input.tenantId)
        .where('hat_id', '=', input.hatId)
        .where('archived_at', 'is', null)
        .execute(),
      this.db
        .selectFrom('task')
        .select(['id', 'title', 'description', 'status'])
        .where('tenant_id', '=', input.tenantId)
        .where('hat_id', '=', input.hatId)
        .where('deleted_at', 'is', null)
        .where('status', 'not in', ['done', 'cancelled'] as any)
        .execute(),
    ])

    const byEmail = counterparties.map((row) => {
      const corpus = [
        typeof row.last_subject === 'string' ? row.last_subject : '',
        typeof row.last_snippet === 'string' ? row.last_snippet : '',
      ]
        .join(' ')
        .toLowerCase()

      const initiativeScores = initiatives
        .map((initiative) => {
          const text = `${initiative.name || ''} ${initiative.definition || ''}`.toLowerCase()
          let score = 0
          const tokens = text.split(/[^a-z0-9äöüß]+/i).filter((token) => token.length > 3)
          for (const token of tokens) {
            if (corpus.includes(token)) score += 1
          }
          return { initiative_id: initiative.id, score, name: initiative.name }
        })
        .filter((item) => item.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, 3)

      const taskHints = tasks
        .map((task) => {
          const text = `${task.title || ''} ${task.description || ''}`.toLowerCase()
          let score = 0
          const candidateEmail = typeof row.email === 'string' ? row.email.toLowerCase() : ''
          const candidateDomain = extractDomain(candidateEmail)
          if (candidateEmail && text.includes(candidateEmail)) score += 5
          if (candidateDomain && text.includes(candidateDomain)) score += 2
          return { task_id: task.id, title: task.title, score }
        })
        .filter((item) => item.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, 3)

      return {
        email: typeof row.email === 'string' ? row.email : '',
        initiative_ids: initiativeScores.map((item) => item.initiative_id),
        initiative_matches: initiativeScores,
        task_ids: taskHints.map((item) => item.task_id),
        task_matches: taskHints,
      }
    })

    return {
      stage: 'hat_initiative_task_hints',
      initiatives_considered: initiatives.length,
      open_tasks_considered: tasks.length,
      by_email: byEmail,
    }
  }

  async upsertContactCandidates(input: {
    tenantId: string
    userId: string
    hatId: string
    mapStage: Record<string, unknown>
    languageStage: Record<string, unknown> | null
    hintsStage: Record<string, unknown> | null
  }) {
    const mapRows = asRecordArray(input.mapStage.counterparties)
    const languageByEmail = new Map<string, Record<string, unknown>>()
    for (const row of asRecordArray(input.languageStage?.counterparties)) {
      const email = normalizeEmail(row.email)
      if (email) languageByEmail.set(email, row)
    }
    const hintsByEmail = new Map<string, Record<string, unknown>>()
    for (const row of asRecordArray(input.hintsStage?.by_email)) {
      const email = normalizeEmail(row.email)
      if (email) hintsByEmail.set(email, row)
    }

    const addresses = mapRows.map((row) => normalizeEmail(row.email)).filter((email): email is string => !!email)
    const contacts = await sql<{ email: string; id: string; display_name: string }>`
      SELECT DISTINCT ON (address.email) address.email, p.id,
        coalesce(nullif(btrim(concat_ws(' ', p.first_name, p.last_name)), ''), 'Contact') AS display_name
      FROM unnest(${addresses}::text[]) address(email)
      CROSS JOIN LATERAL (${candidateContactIds(input.tenantId, sql.ref('address.email'))}) hits
      JOIN public.contact p ON p.tenant_id = ${input.tenantId}::uuid AND p.id = hits.id
      WHERE p.deleted_at IS NULL
      ORDER BY address.email, p.created_at, p.id
    `.execute(this.db)
    const contactByEmail = new Map(contacts.rows.map((row) => [row.email, row]))

    let created = 0
    let updated = 0
    let linkedExisting = 0
    const linkedContacts: Array<Record<string, unknown>> = []
    const candidateRows: Array<Record<string, unknown>> = []

    const nameRoleCache: NameRoleCache = new Map()
    for (const row of mapRows) {
      const email = normalizeEmail(row.email)
      if (!email) continue
      const displayName =
        typeof row.display_name === 'string' && row.display_name.trim().length > 0
          ? row.display_name.trim()
          : null
      const nameParse = await parseNameFromDisplayOrEmail({
        scope: { tenantId: input.tenantId, userId: input.userId }, cache: nameRoleCache,
        displayName,
        email,
      })
      const known = contactByEmail.get(email)
      const languageRow = languageByEmail.get(email)
      const hintsRow = hintsByEmail.get(email)
      if (known) {
        linkedExisting += 1
        linkedContacts.push({
          email,
          contact_id: known.id,
          source: 'existing_contact',
          display_name: known.display_name,
        })
        await this.db
          .updateTable('contact_candidate')
          .set({
            status: 'merged',
            suggested_contact_id: known.id,
            updated_at: new Date(),
          })
          .where('tenant_id', '=', input.tenantId)
          .where('user_id', '=', input.userId)
          .where('hat_id', '=', input.hatId)
          .where('email_norm', '=', email)
          .execute()
        continue
      }

      const now = new Date()
      const inserted = await this.db
        .insertInto('contact_candidate')
        .values({
          id: crypto.randomUUID(),
          tenant_id: input.tenantId,
          user_id: input.userId,
          hat_id: input.hatId,
          email_norm: email,
          display_name: displayName,
          company_name: extractDomain(email),
          language:
            languageRow && typeof languageRow.language === 'string' ? languageRow.language : null,
          outbound_count: Number(row.outbound_count || 0),
          inbound_count: Number(row.inbound_count || 0),
          last_subject:
            typeof row.last_subject === 'string' && row.last_subject.length > 0
              ? row.last_subject
              : null,
          last_snippet:
            typeof row.last_snippet === 'string' && row.last_snippet.length > 0
              ? row.last_snippet
              : null,
          last_email_message_id:
            firstUuid(row.outbound_message_ids) || firstUuid(row.inbound_message_ids),
          status: 'pending',
          suggested_contact_id: null,
          source_json: {
            map: row,
            language: languageRow ?? null,
            name_parse: toNameParseJson(nameParse),
          } as any,
          hints_json: (hintsRow ?? null) as any,
          created_at: now,
          updated_at: now,
        })
        .onConflict((oc) =>
          oc.columns(['tenant_id', 'user_id', 'hat_id', 'email_norm']).doUpdateSet({
            display_name: displayName,
            company_name: extractDomain(email),
            language:
              languageRow && typeof languageRow.language === 'string' ? languageRow.language : null,
            outbound_count: Number(row.outbound_count || 0),
            inbound_count: Number(row.inbound_count || 0),
            last_subject:
              typeof row.last_subject === 'string' && row.last_subject.length > 0
                ? row.last_subject
                : null,
            last_snippet:
              typeof row.last_snippet === 'string' && row.last_snippet.length > 0
                ? row.last_snippet
                : null,
            last_email_message_id:
              firstUuid(row.outbound_message_ids) || firstUuid(row.inbound_message_ids),
            source_json: {
              map: row,
              language: languageRow ?? null,
              name_parse: toNameParseJson(nameParse),
            } as any,
            hints_json: (hintsRow ?? null) as any,
            updated_at: now,
          })
        )
        .returningAll()
        .executeTakeFirstOrThrow()

      if (inserted.created_at.getTime() === inserted.updated_at.getTime()) {
        created += 1
      } else {
        updated += 1
      }
      candidateRows.push(inserted as unknown as Record<string, unknown>)
    }

    return {
      stage: 'contact_candidate_generate',
      created,
      updated,
      linked_existing: linkedExisting,
      pending_candidates: candidateRows.length,
      linked_contacts: linkedContacts,
      candidate_rows: candidateRows,
    }
  }

  async upsertAssociations(input: {
    tenantId: string
    hatId: string
    mapStage: Record<string, unknown>
    candidateStage: Record<string, unknown>
    hintsStage: Record<string, unknown> | null
  }) {
    const counterparties = asRecordArray(input.mapStage.counterparties)
    const linkedContacts = asRecordArray(input.candidateStage.linked_contacts)
    const hintsByEmail = new Map<string, Record<string, unknown>>()
    for (const hint of asRecordArray(input.hintsStage?.by_email)) {
      const email = normalizeEmail(hint.email)
      if (email) hintsByEmail.set(email, hint)
    }

    const emailToContact = new Map<string, string>()
    for (const row of linkedContacts) {
      const email = normalizeEmail(row.email)
      const contactId = typeof row.contact_id === 'string' ? row.contact_id : null
      if (email && contactId) emailToContact.set(email, contactId)
    }

    const contactIds = new Set<string>()
    let emailLinksUpserted = 0
    let associationsInserted = 0
    let initiativeStakeholdersInserted = 0
    const now = new Date()

    for (const row of counterparties) {
      const email = normalizeEmail(row.email)
      if (!email) continue
      const contactId = emailToContact.get(email)
      if (!contactId) continue
      contactIds.add(contactId)

      const outboundIds = Array.isArray(row.outbound_message_ids)
        ? row.outbound_message_ids.map((value) => String(value)).filter((value) => isUuid(value))
        : []
      const inboundIds = Array.isArray(row.inbound_message_ids)
        ? row.inbound_message_ids.map((value) => String(value)).filter((value) => isUuid(value))
        : []

      // The role each sent mail had this person in. A person in copy must not be noted as the recipient.
      const sentRole = new Map(
        asRecordArray(row.outbound_contexts)
          .filter((context) => context.role === 'cc' || context.role === 'bcc')
          .map((context) => [String(context.message_id), context.role as 'cc' | 'bcc'])
      )
      for (const messageId of outboundIds) {
        await this.db
          .insertInto('email_contact_link')
          .values({
            tenant_id: input.tenantId,
            email_message_id: messageId,
            contact_id: contactId,
            link_role: sentRole.get(messageId) ?? 'to',
            link_source: 'exact_contact_point',
            confidence: 0.94,
            created_at: now,
          })
          .onConflict((oc) =>
            oc.columns(['tenant_id', 'email_message_id', 'contact_id', 'link_role']).doUpdateSet({
              confidence: 0.94,
            })
          )
          .execute()
        emailLinksUpserted += 1
      }

      for (const messageId of inboundIds) {
        await this.db
          .insertInto('email_contact_link')
          .values({
            tenant_id: input.tenantId,
            email_message_id: messageId,
            contact_id: contactId,
            link_role: 'from',
            link_source: 'exact_contact_point',
            confidence: 0.94,
            created_at: now,
          })
          .onConflict((oc) =>
            oc.columns(['tenant_id', 'email_message_id', 'contact_id', 'link_role']).doUpdateSet({
              confidence: 0.94,
            })
          )
          .execute()
        emailLinksUpserted += 1
      }

      const messageIds = [...outboundIds, ...inboundIds]
      if (messageIds.length > 0) {
        const existingAssociations = await this.db
          .selectFrom('entity_association')
          .select(['external_entity_id', 'crm_entity_id'])
          .where('tenant_id', '=', input.tenantId)
          .where('external_entity_type', '=', 'email_message')
          .where('crm_entity_type', '=', 'person')
          .where('crm_entity_id', '=', contactId)
          .where('external_entity_id', 'in', messageIds as any)
          .execute()
        const existingKeys = new Set(
          existingAssociations.map((item) => `${item.external_entity_id}:${item.crm_entity_id}`)
        )
        const missing = messageIds.filter(
          (messageId) => !existingKeys.has(`${messageId}:${contactId}`)
        )
        if (missing.length > 0) {
          await this.db
            .insertInto('entity_association')
            .values(
              missing.map((messageId) => ({
                id: crypto.randomUUID(),
                tenant_id: input.tenantId,
                external_entity_type: 'email_message' as const,
                external_entity_id: messageId,
                crm_entity_type: 'person' as const,
                crm_entity_id: contactId,
                association_type: 'rule_based' as const,
                confidence_score: null,
                created_by: 'system' as const,
                created_at: now,
              }))
            )
            .execute()
          associationsInserted += missing.length
        }
      }

      const hint = hintsByEmail.get(email)
      const initiativeIds = Array.isArray(hint?.initiative_ids)
        ? hint!.initiative_ids.map((value) => String(value))
        : []
      for (const initiativeId of initiativeIds) {
        await this.db
          .insertInto('initiative_stakeholder')
          .values({
            initiative_id: initiativeId,
            person_id: contactId,
            agent_id: null,
            role: 'related_contact',
            influence: 40,
            note: 'Linked from sent-contact-intelligence onboarding.',
          })
          .onConflict((oc) => oc.columns(['initiative_id', 'person_id']).doNothing())
          .execute()
        initiativeStakeholdersInserted += 1
      }
    }

    if (contactIds.size > 0) {
      const ids = [...contactIds]
      const existingHatLinks = await this.db
        .selectFrom('hat_links')
        .select(['entity_id'])
        .where('tenant_id', '=', input.tenantId)
        .where('hat_id', '=', input.hatId)
        .where('entity_type', '=', 'person')
        .where('entity_id', 'in', ids as any)
        .execute()
      const existing = new Set(existingHatLinks.map((row) => row.entity_id))
      const missing = ids.filter((id) => !existing.has(id))
      if (missing.length > 0) {
        await this.db
          .insertInto('hat_links')
          .values(
            missing.map((contactId) => ({
              id: crypto.randomUUID(),
              tenant_id: input.tenantId,
              hat_id: input.hatId,
              entity_type: 'person' as const,
              entity_id: contactId,
              tag: 'sent-contact-intelligence',
              created_by: null,
              created_at: now,
            }))
          )
          .execute()
      }
    }

    return {
      stage: 'association_upsert',
      linked_contacts: contactIds.size,
      email_links_upserted: emailLinksUpserted,
      entity_associations_inserted: associationsInserted,
      initiative_stakeholders_inserted: initiativeStakeholdersInserted,
    }
  }

  async listCandidates(input: CandidateListInput) {
    const unlinked = sql<boolean>`(status <> 'pending' OR NOT ${knownCandidateAddress(input.tenantId, 'contact_candidate')})`
    let query = this.db
      .selectFrom('contact_candidate')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('hat_id', '=', input.hatId)
      .where(unlinked)
      .orderBy('outbound_count', 'desc')
      .orderBy('updated_at', 'desc')
    let countQuery = this.db
      .selectFrom('contact_candidate')
      .select((eb) => eb.fn.countAll().as('count'))
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('hat_id', '=', input.hatId)
      .where(unlinked)

    if (input.status) {
      query = query.where('status', '=', input.status)
      countQuery = countQuery.where('status', '=', input.status)
    }
    if (input.search && input.search.trim().length > 0) {
      const pattern = `%${input.search.trim()}%`
      query = query.where((eb) =>
        eb.or([
          eb('email_norm', 'ilike', pattern),
          eb('display_name', 'ilike', pattern),
          eb('company_name', 'ilike', pattern),
        ])
      )
      countQuery = countQuery.where((eb) =>
        eb.or([
          eb('email_norm', 'ilike', pattern),
          eb('display_name', 'ilike', pattern),
          eb('company_name', 'ilike', pattern),
        ])
      )
    }

    const offset = Math.max(0, (input.page - 1) * input.pageSize)
    const [rows, totalRow] = await Promise.all([
      query.limit(input.pageSize).offset(offset).execute(),
      countQuery.executeTakeFirst(),
    ])

    const contactIds = rows
      .map((row) => row.suggested_contact_id)
      .filter((value): value is string => typeof value === 'string')
    const contacts =
      contactIds.length > 0
        ? await this.db
            .selectFrom('contact')
            .select(['id', 'first_name', 'last_name'])
            .where('tenant_id', '=', input.tenantId)
            .where('id', 'in', contactIds as any)
            .execute()
        : []
    const contactMap = new Map(
      contacts.map((row) => [row.id, `${row.first_name || ''} ${row.last_name || ''}`.trim()])
    )

    return {
      items: rows.map((row) => ({
        ...row,
        name_parse: asRecord(asRecord(row.source_json).name_parse),
        suggested_contact_name: row.suggested_contact_id
          ? contactMap.get(row.suggested_contact_id) || null
          : null,
      })),
      total: Number(totalRow?.count ?? 0),
      page: input.page,
      page_size: input.pageSize,
    }
  }

  private async ensureCandidateMessageLinks(input: {
    tenantId: string
    userId: string
    email: string
    contactId: string
  }) {
    const rows = await this.db
      .selectFrom('email_message')
      .select(['id', 'from_addr', 'to_addrs', 'cc_addrs', 'bcc_addrs'])
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('deleted_at', 'is', null)
      .where((eb) =>
        eb.or([
          sql<boolean>`LOWER(COALESCE(email_message.from_addr->>'email', email_message.from_addr->>'address', '')) = ${input.email}`,
          sql<boolean>`CAST(email_message.to_addrs AS TEXT) ILIKE ${`%${input.email}%`}`,
          sql<boolean>`CAST(email_message.cc_addrs AS TEXT) ILIKE ${`%${input.email}%`}`,
          sql<boolean>`CAST(email_message.bcc_addrs AS TEXT) ILIKE ${`%${input.email}%`}`,
        ])
      )
      .orderBy('received_at', 'desc')
      .limit(2000)
      .execute()

    if (rows.length === 0) {
      return { email_links_upserted: 0, associations_inserted: 0 }
    }

    const now = new Date()
    let linksUpserted = 0
    for (const row of rows) {
      const roles = new Set<string>()
      const from = extractAddress(row.from_addr)
      if (from.email === input.email) roles.add('from')
      if (extractAddressList(row.to_addrs).some((item) => item.email === input.email))
        roles.add('to')
      if (extractAddressList(row.cc_addrs).some((item) => item.email === input.email))
        roles.add('cc')
      if (extractAddressList(row.bcc_addrs).some((item) => item.email === input.email))
        roles.add('bcc')
      if (roles.size === 0) continue

      for (const role of roles) {
        await this.db
          .insertInto('email_contact_link')
          .values({
            tenant_id: input.tenantId,
            email_message_id: row.id,
            contact_id: input.contactId,
            link_role: role as any,
            link_source: 'candidate_accept',
            confidence: 0.98,
            created_at: now,
          })
          .onConflict((oc) =>
            oc.columns(['tenant_id', 'email_message_id', 'contact_id', 'link_role']).doUpdateSet({
              confidence: 0.98,
              link_source: 'candidate_accept',
            })
          )
          .execute()
        linksUpserted += 1
      }
    }

    const existing = await this.db
      .selectFrom('entity_association')
      .select(['external_entity_id'])
      .where('tenant_id', '=', input.tenantId)
      .where('external_entity_type', '=', 'email_message')
      .where('crm_entity_type', '=', 'person')
      .where('crm_entity_id', '=', input.contactId)
      .where('external_entity_id', 'in', rows.map((row) => row.id) as any)
      .execute()
    const existingSet = new Set(existing.map((row) => row.external_entity_id))
    const missingRows = rows.filter((row) => !existingSet.has(row.id))
    if (missingRows.length > 0) {
      await this.db
        .insertInto('entity_association')
        .values(
          missingRows.map((row) => ({
            id: crypto.randomUUID(),
            tenant_id: input.tenantId,
            external_entity_type: 'email_message' as const,
            external_entity_id: row.id,
            crm_entity_type: 'person' as const,
            crm_entity_id: input.contactId,
            association_type: 'manual' as const,
            confidence_score: null,
            created_by: 'user' as const,
            created_at: now,
          }))
        )
        .execute()
    }

    return { email_links_upserted: linksUpserted, associations_inserted: missingRows.length }
  }

  async updateCandidate(input: {
    tenantId: string
    userId: string
    hatId: string
    candidateId: string
    displayName?: string | null
    titleBefore?: string | null
    firstName?: string | null
    lastName?: string | null
    titleAfter?: string | null
  }) {
    const candidate = await this.db
      .selectFrom('contact_candidate')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('hat_id', '=', input.hatId)
      .where('id', '=', input.candidateId)
      .executeTakeFirst()
    if (!candidate) throw new Error('Candidate not found')

    const sourceJson = asRecord(candidate.source_json)
    const nextDisplayName =
      input.displayName === undefined
        ? candidate.display_name
        : asNonEmpty(typeof input.displayName === 'string' ? input.displayName : null)

    let manualOverride = extractManualOverride(sourceJson)
    const explicitFirstName = asNonEmpty(input.firstName)
    const explicitLastName = asNonEmpty(input.lastName)
    if (explicitFirstName && explicitLastName) {
      manualOverride = {
        titleBefore: asNonEmpty(input.titleBefore),
        firstName: explicitFirstName,
        lastName: explicitLastName,
        titleAfter: asNonEmpty(input.titleAfter),
      }
    }

    const parse = await parseNameFromDisplayOrEmail({
      scope: { tenantId: input.tenantId, userId: candidate.user_id },
      displayName: nextDisplayName,
      email: candidate.email_norm,
      manualOverride,
    })
    const nextSourceJson: Record<string, unknown> = {
      ...sourceJson,
      name_parse: toNameParseJson(parse),
    }
    if (manualOverride) {
      nextSourceJson.manual_name_override = {
        title_before: manualOverride.titleBefore,
        first_name: manualOverride.firstName,
        last_name: manualOverride.lastName,
        title_after: manualOverride.titleAfter,
      }
    }

    const updated = await this.db
      .updateTable('contact_candidate')
      .set({
        display_name: nextDisplayName,
        source_json: nextSourceJson as any,
        updated_at: new Date(),
      })
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('hat_id', '=', input.hatId)
      .where('id', '=', input.candidateId)
      .returningAll()
      .executeTakeFirstOrThrow()

    return { ...updated, name_parse: toNameParseJson(parse) }
  }

  async acceptCandidate(input: {
    tenantId: string
    userId: string
    hatId: string
    candidateId: string
    actorUserId: string | null
  }) {
    const now = new Date()
    const candidate = await this.db
      .selectFrom('contact_candidate')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('hat_id', '=', input.hatId)
      .where('id', '=', input.candidateId)
      .executeTakeFirst()
    if (!candidate) {
      throw new Error('Candidate not found')
    }

    const sourceJson = asRecord(candidate.source_json)
    const manualOverride = extractManualOverride(sourceJson)
    const nameParse = await parseNameFromDisplayOrEmail({
      scope: { tenantId: input.tenantId, userId: input.actorUserId ?? candidate.user_id },
      displayName: candidate.display_name,
      email: candidate.email_norm,
      manualOverride,
    })

    const lifecycle = new ContactLifecycleService(this.db)
    if (candidate.suggested_contact_id) {
      const suggested = await lifecycle.resolveContact(input.tenantId, candidate.suggested_contact_id)
      if (suggested.state === 'trash') throw deletedAddressError({
        email: candidate.email_norm, contact_id: suggested.id, state: 'trash', purge_at: null,
      })
    }
    const deleted = (await lifecycle.deletedAddresses(input.tenantId, [candidate.email_norm])).get(candidate.email_norm)
    if (deleted) throw deletedAddressError(deleted)
    // A known exact-email identity may be accepted without inventing a name from its mailbox.
    // The canonical transaction rechecks that identity with matchOnly; a stale read cannot insert.
    let names = { firstName: nameParse.firstName, lastName: nameParse.lastName,
      titleBefore: nameParse.titleBefore, titleAfter: nameParse.titleAfter }
    let matchOnly = false
    if (nameParse.requiresReview ||
        !['display_name', 'manual_override'].includes(nameParse.source) ||
        !nameParse.firstName?.trim() || !nameParse.lastName?.trim()) {
      const known = (await contactService.findByEmails(input.tenantId, [candidate.email_norm]))[0]
      if (!known?.first_name?.trim()) return {
        status: 'needs_review' as const,
        candidate_id: candidate.id,
        reason: 'low_name_confidence',
        name_parse: toNameParseJson(nameParse),
      }
      names = { firstName: known.first_name, lastName: known.last_name,
        titleBefore: known.title_before ?? null, titleAfter: known.title_after ?? null }
      matchOnly = true
    }
    const result = await autoContactCreator.create({
      tenantId: input.tenantId,
      userId: input.actorUserId ?? candidate.user_id,
      agentId: null,
      source: { kind: 'sent_mail_candidate', id: candidate.id },
      ...names,
      matchOnly,
      email: candidate.email_norm,
      language: candidate.language ?? undefined,
      active: true,
    })
    if (!result.contactId) {
      throw new OperationError('Candidate cannot create a contact',
        result.status === 'suppressed' ? 'CONTACT_ADDRESS_DELETED' : 'CONTACT_CANDIDATE_NOT_ELIGIBLE', 409)
    }
    const contactId = result.contactId

    const existingHatLink = await this.db
      .selectFrom('hat_links')
      .select(['id'])
      .where('tenant_id', '=', input.tenantId)
      .where('hat_id', '=', input.hatId)
      .where('entity_type', '=', 'person')
      .where('entity_id', '=', contactId)
      .where('tag', '=', 'sent-contact-intelligence')
      .executeTakeFirst()
    if (!existingHatLink) {
      await this.db
        .insertInto('hat_links')
        .values({
          id: crypto.randomUUID(),
          tenant_id: input.tenantId,
          hat_id: input.hatId,
          entity_type: 'person',
          entity_id: contactId,
          tag: 'sent-contact-intelligence',
          created_by: input.actorUserId,
          created_at: now,
        })
        .execute()
    }

    const linkResult = await this.ensureCandidateMessageLinks({
      tenantId: input.tenantId,
      userId: candidate.user_id,
      email: candidate.email_norm,
      contactId,
    })

    const hints = asRecord(candidate.hints_json)
    const initiativeIds = Array.isArray(hints.initiative_ids)
      ? hints.initiative_ids.map((value) => String(value))
      : []
    for (const initiativeId of initiativeIds) {
      await this.db
        .insertInto('initiative_stakeholder')
        .values({
          initiative_id: initiativeId,
          person_id: contactId,
          agent_id: null,
          role: 'related_contact',
          influence: 50,
          note: 'Added from sent-contact candidate acceptance.',
        })
        .onConflict((oc) => oc.columns(['initiative_id', 'person_id']).doNothing())
        .execute()
    }

    await this.db
      .updateTable('contact_candidate')
      .set({
        status: 'accepted',
        suggested_contact_id: contactId,
        source_json: {
          ...sourceJson,
          name_parse: toNameParseJson(nameParse),
        } as any,
        updated_at: now,
      })
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('hat_id', '=', input.hatId)
      .where('id', '=', input.candidateId)
      .execute()

    return {
      status: 'accepted' as const,
      candidate_id: candidate.id,
      contact_id: contactId,
      initiative_links_added: initiativeIds.length,
      name_parse: toNameParseJson(nameParse),
      ...linkResult,
    }
  }

  async mergeCandidateIntoContact(input: {
    tenantId: string
    userId: string
    hatId: string
    candidateId: string
    targetContactId: string
    actorUserId: string | null
  }) {
    const candidate = await this.db
      .selectFrom('contact_candidate')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('hat_id', '=', input.hatId)
      .where('id', '=', input.candidateId)
      .executeTakeFirst()
    if (!candidate) {
      throw new Error('Candidate not found')
    }

    const target = await this.db
      .selectFrom('contact')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.targetContactId)
      .executeTakeFirst()
    if (!target) {
      throw new Error('Target contact not found')
    }

    requireReviewedCandidateMerge(candidate.suggested_contact_id, input.targetContactId)
    const contactsPayload = asRecord(target.contacts)
    const mergedEmails = new Set<string>(extractContactEmails(contactsPayload))
    mergedEmails.add(candidate.email_norm)
    const nextPrimaryEmail = normalizeEmail(contactsPayload.email) || candidate.email_norm
    await this.db
      .updateTable('contact')
      .set({
        contacts: {
          ...contactsPayload,
          email: nextPrimaryEmail,
          emails: [...mergedEmails],
        } as any,
        updated_at: new Date(),
      })
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.targetContactId)
      .execute()

    const linkResult = await this.ensureCandidateMessageLinks({
      tenantId: input.tenantId,
      userId: candidate.user_id,
      email: candidate.email_norm,
      contactId: input.targetContactId,
    })

    const hints = asRecord(candidate.hints_json)
    const initiativeIds = Array.isArray(hints.initiative_ids)
      ? hints.initiative_ids.map((value) => String(value))
      : []
    for (const initiativeId of initiativeIds) {
      await this.db
        .insertInto('initiative_stakeholder')
        .values({
          initiative_id: initiativeId,
          person_id: input.targetContactId,
          agent_id: null,
          role: 'related_contact',
          influence: 50,
          note: 'Merged from sent-contact candidate.',
        })
        .onConflict((oc) => oc.columns(['initiative_id', 'person_id']).doNothing())
        .execute()
    }

    await this.db
      .updateTable('contact_candidate')
      .set({
        status: 'merged',
        suggested_contact_id: input.targetContactId,
        updated_at: new Date(),
      })
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('hat_id', '=', input.hatId)
      .where('id', '=', input.candidateId)
      .execute()

    return {
      status: 'merged' as const,
      candidate_id: candidate.id,
      contact_id: input.targetContactId,
      initiative_links_added: initiativeIds.length,
      ...linkResult,
    }
  }

  async backfillAcceptedCandidateNames(input: {
    tenantId: string
    userId: string
    hatId: string
    actorUserId: string | null
  }) {
    const rows = await this.db
      .selectFrom('contact_candidate')
      .select(['id', 'email_norm', 'display_name', 'suggested_contact_id', 'source_json'])
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('hat_id', '=', input.hatId)
      .where('status', '=', 'accepted')
      .where('suggested_contact_id', 'is not', null)
      .execute()

    let updated = 0
    let skipped = 0
    let lowConfidenceApplied = 0
    const now = new Date()

    const nameRoleCache: NameRoleCache = new Map()
    for (const row of rows) {
      const contactId = row.suggested_contact_id
      if (!contactId) {
        skipped += 1
        continue
      }
      const sourceJson = asRecord(row.source_json)
      const manualOverride = extractManualOverride(sourceJson)
      const parse = await parseNameFromDisplayOrEmail({
        scope: { tenantId: input.tenantId, userId: input.actorUserId }, cache: nameRoleCache,
        displayName: row.display_name,
        email: row.email_norm,
        manualOverride,
      })
      if (parse.requiresReview) { skipped += 1; continue }
      if (parse.confidence < 0.7) lowConfidenceApplied += 1

      const person = await this.db
        .selectFrom('contact')
        .select(['metadata'])
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', contactId)
        .executeTakeFirst()
      const contactMetadata = asRecord(person?.metadata)

      await Promise.all([
        this.db
          .updateTable('contact')
          .set({
            title_before: parse.titleBefore,
            first_name: parse.firstName,
            last_name: parse.lastName,
            title_after: parse.titleAfter,
            metadata: {
              ...contactMetadata,
              name_backfill: {
                source: 'sent_contact_candidate',
                candidate_id: row.id,
                actor_user_id: input.actorUserId,
                at: now.toISOString(),
                confidence: parse.confidence,
                reasons: parse.reasons,
              },
            } as any,
            updated_at: now,
          })
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', contactId)
          .execute(),
        this.db
          .updateTable('contact_candidate')
          .set({
            source_json: {
              ...sourceJson,
              name_parse: toNameParseJson(parse),
            } as any,
            updated_at: now,
          })
          .where('tenant_id', '=', input.tenantId)
          .where('user_id', '=', input.userId)
          .where('hat_id', '=', input.hatId)
          .where('id', '=', row.id)
          .execute(),
      ])
      updated += 1
    }

    return {
      scanned: rows.length,
      updated,
      skipped,
      low_confidence_applied: lowConfidenceApplied,
      mode: 'full_auto_rewrite',
    }
  }

  async rejectCandidate(input: { tenantId: string; userId: string; hatId: string; candidateId: string }) {
    const updated = await this.db
      .updateTable('contact_candidate')
      .set({
        status: 'rejected',
        updated_at: new Date(),
      })
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('hat_id', '=', input.hatId)
      .where('id', '=', input.candidateId)
      .returning(['id'])
      .executeTakeFirst()
    if (!updated) {
      throw new Error('Candidate not found')
    }
    return { candidate_id: updated.id }
  }
}

export const sentContactIntelligenceService = new SentContactIntelligenceService()
