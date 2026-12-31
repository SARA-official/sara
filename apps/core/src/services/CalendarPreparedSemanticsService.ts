import { calendarActiveSql, calendarEventActiveSql, effectiveCalendarSettings, calendarDescriptionContext, calendarPriorityContext } from './CalendarOwnerSettings'
import crypto from 'crypto'
import { sql, type RawBuilder } from 'kysely'
import { getDatabase } from '../config/database'
import { aiModelRuntimeResolver } from './AIModelRuntimeResolver'

type Db = ReturnType<typeof getDatabase>

export type CalendarAttendeeSourceState = 'present' | 'empty' | 'not_supported' | 'unknown'
export type CalendarIntentType =
  | 'confirmed_meeting'
  | 'tentative_meeting'
  | 'scheduling_option'
  | 'personal_block'
  | 'travel_block'
  | 'focus_block'
  | 'deadline'
  | 'reminder'
  | 'holiday_or_calendar_marker'
  | 'unknown'
export type CalendarConfirmationState =
  | 'confirmed'
  | 'tentative'
  | 'proposed'
  | 'unconfirmed'
  | 'cancelled'
  | 'unknown'
export type CalendarAvailabilitySemantics =
  | 'reserved_slot'
  | 'busy'
  | 'free'
  | 'optional'
  | 'out_of_office'
  | 'unknown'
export type CalendarPreparationStatus = 'ready' | 'weak' | 'missing' | 'unknown'
export type CalendarSemanticSource = 'event' | 'series' | 'subscription_noise'
export type CalendarSeriesRefreshState = 'fresh' | 'stale' | 'missing'
export type CalendarPreparedDisplayPolicy =
  | 'show'
  | 'show_if_user_asks_complete_schedule'
  | 'omit_from_preparation'
  | 'omit'
export type CalendarPreparedRefreshScope =
  | 'all_future'
  | 'recurring_series'
  | 'stale'
  | 'subscription_noise'
export type CalendarSeriesRefreshPolicy =
  | 'manual'
  | 'monthly'
  | 'quarterly'
  | 'yearly'
  | 'on_change'

export interface CalendarPreparedEventRow {
  id: string
  tenant_id: string
  user_id: string
  source_provider: string
  source_account_id: string
  source_object_id?: string | null
  ical_uid?: string | null
  calendar_container_id: string | null
  title: string | null
  description: string | null
  location: string | null
  is_all_day: boolean
  start_time: Date | null
  end_time: Date | null
  start_date: Date | string | null
  end_date: Date | string | null
  status: string | null
  visibility: string | null
  recurrence_rule: string | null
  recurrence_raw: unknown
  series_master_source_object_id?: string | null
  recurrence_id?: string | null
  original_start_time?: Date | null
  conference: unknown
  raw: unknown
  ai_summary: string | null
  ai_action_items: unknown
  calendar_name?: string | null
  calendar_owner_settings?: Record<string, unknown> | null
  calendar_source_container_id?: string | null
  calendar_attributes?: unknown
  account_label?: string | null
  account_email?: string | null
  updated_at?: Date | string | null
  source_last_modified_at?: Date | string | null
}

export interface CalendarPreparedAttendeeRow {
  id: string
  calendar_event_id: string
  name: string | null
  email: string | null
  role: string | null
  response_status: string | null
  is_organizer: boolean
  is_self: boolean
}

export interface CalendarSemanticVocabularyItem {
  id: string
  term: string
  normalized_meaning: string
  semantic_type: string
  applies_to: string[]
  confidence: number
  is_active: boolean
}

interface EntityCandidate {
  entity_type: 'person' | 'company'
  entity_id: string | null
  label: string
  match_source: string
  confidence: number
  evidence: Record<string, unknown>
}

interface TopicCandidate {
  topic_key: string
  topic_label: string
  confidence: number
  match_source: string
  evidence: Record<string, unknown>
  strategic_priority?: string
}

interface CalendarSeriesKeyInfo {
  series_key: string
  series_key_source:
    | 'series_master_source_object_id'
    | 'ical_uid'
    | 'provider_recurrence_identity'
    | 'source_object_id_fallback'
}

interface SubscriptionNoiseClassification {
  is_noise: boolean
  noise_kind: 'holiday_calendar' | 'week_number_calendar' | null
  evidence: Record<string, unknown>
}

interface CalendarTriageSettings {
  recurring_series_refresh_policy: CalendarSeriesRefreshPolicy
  model_backed_calendar_enrichment_enabled: boolean
  calendar_enrichment_model: string | null
  subscription_noise_shallow_enabled: boolean
}

interface PreparedWriteMeta {
  semantic_source: CalendarSemanticSource
  semantic_inherited: boolean
  series_key?: string | null
  series_brief_id?: string | null
  series_refresh_state?: CalendarSeriesRefreshState | null
  display_policy?: CalendarPreparedDisplayPolicy
  priority_reasons_extra?: Record<string, unknown>
}

interface CalendarRefreshStats {
  processed_events: number
  processed_series: number
  inherited_occurrences: number
  shallow_noise_rows: number
  detail_required: number
  failed_count: number
  skipped_events: Array<{ event_id: string; reason: 'ohne Beginn' }>
}

export interface CalendarPreparedRefreshResult extends CalendarRefreshStats {
  run_id: string
  status: 'completed' | 'failed'
}

export interface CalendarPreparedSemantics {
  semantic_source: CalendarSemanticSource
  semantic_inherited: boolean
  series_key: string | null
  series_brief_id: string | null
  series_refresh_state: CalendarSeriesRefreshState | null
  display_policy: CalendarPreparedDisplayPolicy
  attendee_source_state: CalendarAttendeeSourceState
  attendee_count_source: number
  attendee_count_inferred: number
  calendar_intent_type: CalendarIntentType
  confirmation_state: CalendarConfirmationState
  availability_semantics: CalendarAvailabilitySemantics | null
  semantic_matches: Array<Record<string, unknown>>
  inferred_persons: Array<Record<string, unknown>>
  inferred_companies: Array<Record<string, unknown>>
  inferred_topics: Array<Record<string, unknown>>
  inferred_project_refs: Array<Record<string, unknown>>
  preparation_signals: Record<string, unknown>
  preparation_status: CalendarPreparationStatus
  importance_score: number
  urgency_score: number
  preparation_score: number
  confidence_score: number
  missing_data_flags: string[]
  ambiguity_flags: string[]
  evidence: Array<Record<string, unknown>>
  summary_for_agent: string | null
  agentic_summary: string | null
  agentic_reasoning_hints: Array<Record<string, unknown>>
  agentic_risk_flags: string[]
  agentic_required_checks: string[]
  detail_required: boolean
  detail_reason: string | null
  safe_to_answer_from_overview: boolean
  recommended_next_tool_calls: Array<Record<string, unknown>>
  linked_entities: EntityCandidate[]
  linked_topics: TopicCandidate[]
}

interface SemanticContext {
  vocabulary: CalendarSemanticVocabularyItem[]
  contacts: Array<{ id: string; label: string; emails: string[]; company_name: string | null }>
  companies: Array<{ id: string; name: string }>
  topics: TopicCandidate[]
}

const KNOWN_ATTENDEE_PROVIDERS = new Set(['google', 'microsoft', 'sara'])
const UNTITLED_MARKERS = new Set(['untitled', 'ohne titel', 'no title', ''])
const ENTITY_STOPWORDS = new Set([
  'anfahrt',
  'ruckfahrt',
  'rueckfahrt',
  'fahrt',
  'travel',
  'drive',
  'buffer',
  'blocker',
  'raum',
  'baden',
  'wien',
  'neustadt',
  'calendar',
  'kalender',
])

function toIsoDate(value: Date | string | null | undefined): string | null {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

function normalizeText(value: unknown): string {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9@.+-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function extractPlainText(value: string | null | undefined): string {
  if (!value) return ''
  return value
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim()
}

function normalizeMeaningfulTitle(value: string | null | undefined): string | null {
  const title = value?.trim() ?? ''
  if (!title) return null
  if (UNTITLED_MARKERS.has(normalizeText(title))) return null
  return title
}

function containsNormalized(haystack: string, needle: string): boolean {
  if (!needle || needle.length < 2) return false
  return ` ${haystack} `.includes(` ${needle} `) || haystack.includes(needle)
}

function cleanEntityLabel(value: string): string | null {
  const label = value
    .replace(/\s+/g, ' ')
    .replace(/^[\s:|,;./-]+|[\s:|,;./-]+$/g, '')
    .trim()
  if (label.length < 3 || label.length > 90) return null
  if (ENTITY_STOPWORDS.has(normalizeText(label))) return null
  if (/^\d+$/.test(label)) return null
  return label
}

function addUniqueEntity(target: EntityCandidate[], candidate: EntityCandidate): void {
  const label = cleanEntityLabel(candidate.label)
  if (!label) return
  const key = `${candidate.entity_type}|${candidate.entity_id ?? ''}|${normalizeText(label)}`
  const exists = target.some(
    (item) => `${item.entity_type}|${item.entity_id ?? ''}|${normalizeText(item.label)}` === key
  )
  if (!exists) {
    target.push({ ...candidate, label })
  }
}

function inferCompaniesFromContent(
  rawTitle: string | null,
  description: string
): EntityCandidate[] {
  const source = [rawTitle, description].filter(Boolean).join(' ')
  const candidates: EntityCandidate[] = []
  const legalEntityPattern =
    /([A-ZÄÖÜ][\p{L}0-9&.' -]{1,80}?\b(?:GmbH|m\.b\.H\.|AG|KG|OG|Group|GROUP|Inc\.?|LLC|Ltd\.?|Corp\.?))/gu
  for (const match of source.matchAll(legalEntityPattern)) {
    addUniqueEntity(candidates, {
      entity_type: 'company',
      entity_id: null,
      label: match[1],
      match_source: 'title_description_entity_extraction',
      confidence: 0.8,
      evidence: {
        matched_text: match[1],
        source_field:
          source.includes(match[1]) && rawTitle?.includes(match[1]) ? 'title' : 'description',
        method: 'legal_suffix_entity_candidate',
      },
    })
  }

  const title = rawTitle ?? ''
  const titleSegments = title
    .split(/[:|,;]+/u)
    .map((part) => part.trim())
    .filter(Boolean)
  for (const segment of titleSegments) {
    const words = segment.split(/\s+/u).filter(Boolean)
    for (const word of words) {
      if (/^[A-ZÄÖÜ0-9]{3,12}$/u.test(word) && !ENTITY_STOPWORDS.has(normalizeText(word))) {
        addUniqueEntity(candidates, {
          entity_type: 'company',
          entity_id: null,
          label: word,
          match_source: 'title_entity_extraction',
          confidence: 0.74,
          evidence: {
            matched_text: word,
            source_field: 'title',
            method: 'acronym_or_org_marker',
          },
        })
      }
    }
  }

  const firstTitleWord = cleanEntityLabel(titleSegments[0]?.split(/\s+/u)[0] ?? '')
  if (firstTitleWord && /^[A-ZÄÖÜ][\p{L}0-9-]{2,}$/u.test(firstTitleWord)) {
    addUniqueEntity(candidates, {
      entity_type: 'company',
      entity_id: null,
      label: firstTitleWord,
      match_source: 'title_entity_extraction',
      confidence: 0.7,
      evidence: {
        matched_text: firstTitleWord,
        source_field: 'title',
        method: 'leading_title_entity_candidate',
      },
    })
  }

  return candidates
}

function inferPeopleFromTitle(rawTitle: string | null): EntityCandidate[] {
  if (!rawTitle) return []
  const candidates: EntityCandidate[] = []
  const hasPeopleSeparator = /[&+]|\bund\b|\band\b/iu.test(rawTitle)
  const parts = rawTitle
    .split(/[:|,;]+|[&+]/u)
    .map((part) => part.trim())
    .filter(Boolean)
  for (const part of parts) {
    const words = part.split(/\s+/u).filter(Boolean)
    if (words.length === 0 || words.length > 2) continue
    const label = cleanEntityLabel(part)
    if (!label) continue
    const normalized = normalizeText(label)
    if (ENTITY_STOPWORDS.has(normalized)) continue
    if (!/^[A-ZÄÖÜ][\p{L}'-]{1,}$/u.test(words[0])) continue
    if (/^[A-ZÄÖÜ0-9]{3,12}$/u.test(words[0])) continue
    addUniqueEntity(candidates, {
      entity_type: 'person',
      entity_id: null,
      label,
      match_source: 'title_entity_extraction',
      confidence: hasPeopleSeparator || words.length === 2 ? 0.72 : 0.62,
      evidence: {
        matched_text: label,
        source_field: 'title',
        method: hasPeopleSeparator ? 'co_participant_title_segment' : 'name_like_title_segment',
      },
    })
  }
  return candidates
}

function deepStringValue(source: unknown, paths: string[][]): string | null {
  if (!source || typeof source !== 'object') return null
  for (const path of paths) {
    let current: unknown = source
    for (const segment of path) {
      if (!current || typeof current !== 'object') {
        current = null
        break
      }
      current = (current as Record<string, unknown>)[segment]
    }
    if (typeof current === 'string' && current.trim()) {
      return current.trim()
    }
  }
  return null
}

// PostgreSQL DATE arrives as local-midnight Date with the default pg parser.
// Preserve its calendar fields; toISOString() would shift positive-offset dates back a day.
function calendarDate(value: Date | string | null): Date | null {
  if (!value) return null
  const day =
    value instanceof Date
      ? `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`
      : value
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null
  const date = new Date(`${day}T00:00:00Z`)
  return Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== day ? null : date
}

export function eventStartDate(row: CalendarPreparedEventRow): Date | null {
  if (row.start_time) {
    const date = row.start_time instanceof Date ? row.start_time : new Date(row.start_time)
    return Number.isNaN(date.getTime()) ? null : date
  }
  if (row.start_date) {
    return calendarDate(row.start_date)
  }
  return null
}

function eventEndDate(row: CalendarPreparedEventRow): Date | null {
  if (row.end_time) {
    const date = row.end_time instanceof Date ? row.end_time : new Date(row.end_time)
    return Number.isNaN(date.getTime()) ? null : date
  }
  if (row.end_date) {
    return calendarDate(row.end_date)
  }
  return null
}

function recurrenceIdentityFromProvider(row: CalendarPreparedEventRow): string | null {
  const raw = parseJsonObject(row.raw)
  const recurrenceRaw = parseJsonObject(row.recurrence_raw)
  return (
    deepStringValue(recurrenceRaw, [
      ['seriesId'],
      ['series_id'],
      ['recurringEventId'],
      ['recurring_event_id'],
      ['masterId'],
      ['master_id'],
    ]) ??
    deepStringValue(raw, [
      ['seriesMasterId'],
      ['series_master_id'],
      ['recurringEventId'],
      ['recurring_event_id'],
      ['recurrence', 'seriesId'],
      ['recurrence', 'masterId'],
    ])
  )
}

function isRecurrenceMarked(row: CalendarPreparedEventRow): boolean {
  return Boolean(
    row.series_master_source_object_id ||
    row.recurrence_id ||
    row.recurrence_rule ||
    hasNonEmptyJsonObject(row.recurrence_raw) ||
    recurrenceIdentityFromProvider(row)
  )
}

export function resolveCalendarSeriesKey(
  row: CalendarPreparedEventRow
): CalendarSeriesKeyInfo | null {
  const prefix = `${row.source_provider}:${row.source_account_id}:${row.calendar_container_id ?? 'none'}`
  if (row.series_master_source_object_id) {
    return {
      series_key: `${prefix}:master:${normalizeSeriesKeyPart(row.series_master_source_object_id)}`,
      series_key_source: 'series_master_source_object_id',
    }
  }
  if (row.ical_uid && isRecurrenceMarked(row)) {
    return {
      series_key: `${prefix}:ical:${normalizeSeriesKeyPart(row.ical_uid)}`,
      series_key_source: 'ical_uid',
    }
  }
  const providerIdentity = recurrenceIdentityFromProvider(row)
  if (providerIdentity) {
    return {
      series_key: `${prefix}:provider:${normalizeSeriesKeyPart(providerIdentity)}`,
      series_key_source: 'provider_recurrence_identity',
    }
  }
  if (isRecurrenceMarked(row) && row.source_object_id) {
    return {
      series_key: `${prefix}:object:${normalizeSeriesKeyPart(row.source_object_id)}`,
      series_key_source: 'source_object_id_fallback',
    }
  }
  return null
}

function classifySubscriptionNoise(row: CalendarPreparedEventRow): SubscriptionNoiseClassification {
  const calendarName = normalizeText(row.calendar_name)
  const sourceContainerId = normalizeText(row.calendar_source_container_id)
  const attributesText = normalizeText(JSON.stringify(row.calendar_attributes ?? {}))
  const rawText = normalizeText(
    JSON.stringify({
      calendar: parseJsonObject(row.raw).calendar,
      calendarId: parseJsonObject(row.raw).calendarId,
      calendar_id: parseJsonObject(row.raw).calendar_id,
    })
  )
  const sourceText = [calendarName, sourceContainerId, attributesText, rawText]
    .filter(Boolean)
    .join(' ')

  const isWeekNumber =
    sourceText.includes('week number') ||
    sourceText.includes('week numbers') ||
    sourceText.includes('calendar week') ||
    sourceText.includes('kalenderwoche') ||
    sourceText.includes('kalenderwochen')
  if (isWeekNumber) {
    return {
      is_noise: true,
      noise_kind: 'week_number_calendar',
      evidence: { source: 'calendar_container_metadata', kind: 'week_number_calendar' },
    }
  }

  const isHoliday =
    !sourceText.includes('geburtstag') &&
    (sourceText.includes('holiday') ||
      sourceText.includes('holidays') ||
      sourceText.includes('feiertag') ||
      sourceText.includes('feiertage') ||
      sourceText.includes('public holiday') ||
      sourceText.includes('public holidays'))
  if (isHoliday) {
    return {
      is_noise: true,
      noise_kind: 'holiday_calendar',
      evidence: { source: 'calendar_container_metadata', kind: 'holiday_calendar' },
    }
  }

  return { is_noise: false, noise_kind: null, evidence: {} }
}

function parseNumber(value: number | string | null | undefined): number {
  const numeric = Number(value)
  return Number.isFinite(numeric) ? numeric : 0
}

function jsonb<T>(value: T): RawBuilder<T> {
  return sql<T>`${JSON.stringify(value)}::jsonb`
}

function stableHash(value: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function parseJsonArray(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value)
    ? value.filter((item): item is Record<string, unknown> =>
        Boolean(item && typeof item === 'object' && !Array.isArray(item))
      )
    : []
}

function parseStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : []
}

function parseJsonObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function hasNonEmptyJsonObject(value: unknown): boolean {
  return Object.keys(parseJsonObject(value)).length > 0
}

function normalizeSeriesKeyPart(value: string): string {
  return value.trim().replace(/\s+/g, ' ').slice(0, 300)
}

function addMonths(date: Date, months: number): Date {
  const next = new Date(date)
  next.setMonth(next.getMonth() + months)
  return next
}

function uniqueByLabel<T extends { label?: string; entity_id?: string | null }>(items: T[]): T[] {
  const seen = new Set<string>()
  const result: T[] = []
  for (const item of items) {
    const key = `${item.entity_id ?? ''}|${normalizeText(item.label)}`
    if (seen.has(key)) continue
    seen.add(key)
    result.push(item)
  }
  return result
}

function uniqueTopics(items: TopicCandidate[]): TopicCandidate[] {
  const seen = new Set<string>()
  const result: TopicCandidate[] = []
  for (const item of items) {
    if (seen.has(item.topic_key)) continue
    seen.add(item.topic_key)
    result.push(item)
  }
  return result
}

function isStrategicTopic(topic: TopicCandidate): boolean {
  return topic.strategic_priority === 'critical' || topic.strategic_priority === 'high'
}

function summarizeDetailReasons(flags: string[]): string | null {
  if (flags.length === 0) return null
  return flags.slice(0, 3).join('; ')
}

function buildRecommendedCalls(detailReason: string | null): Array<Record<string, unknown>> {
  if (!detailReason) return []
  return [
    {
      tool: 'calendar_event_lookup_one',
      reason: detailReason,
      payload_preview: { selector_type: 'event_ref' },
    },
  ]
}

export function deriveCalendarPreparedSemantics(params: {
  row: CalendarPreparedEventRow
  attendees: CalendarPreparedAttendeeRow[]
  context: SemanticContext
  now?: Date
}): CalendarPreparedSemantics {
  const { row, attendees, context } = params
  const now = params.now ?? new Date()
  const title = normalizeMeaningfulTitle(row.title)
  const description = extractPlainText(row.description)
  const text = normalizeText(
    [title, description, row.location, row.ai_summary, row.calendar_name].filter(Boolean).join(' ')
  )
  const rawShowAs = deepStringValue(row.raw, [
    ['showAs'],
    ['freeBusyStatus'],
    ['transparency'],
    ['availability'],
  ])
  const sourceProvider = normalizeText(row.source_provider)
  const attendeeSourceState: CalendarAttendeeSourceState = attendees.length
    ? 'present'
    : KNOWN_ATTENDEE_PROVIDERS.has(sourceProvider)
      ? 'empty'
      : 'unknown'
  const attendeeCountSource = attendees.length

  const semanticMatches = context.vocabulary
    .filter((item) => item.applies_to.length === 0 || item.applies_to.includes('calendar_event'))
    .filter((item) => containsNormalized(text, normalizeText(item.term)))
    .map((item) => ({
      vocabulary_id: item.id,
      term: item.term,
      semantic_type: item.semantic_type,
      interpreted_as: item.normalized_meaning,
      confidence: item.confidence,
      evidence: {
        matched_text: item.term,
        source_field: 'title_description_location',
        model_or_method: 'user_semantic_vocabulary_exact_match',
      },
    }))

  const inferredContacts: EntityCandidate[] = []
  for (const attendee of attendees) {
    const label = attendee.name?.trim() || attendee.email?.trim()
    if (!label) continue
    addUniqueEntity(inferredContacts, {
      entity_type: 'person',
      entity_id: null,
      label,
      match_source: 'attendee',
      confidence: 1,
      evidence: {
        email_present: Boolean(attendee.email),
        response_status: attendee.response_status ?? null,
      },
    })
  }
  for (const contact of context.contacts) {
    const label = normalizeText(contact.label)
    if (label && containsNormalized(text, label)) {
      addUniqueEntity(inferredContacts, {
        entity_type: 'person',
        entity_id: contact.id,
        label: contact.label,
        match_source: 'title_description',
        confidence: 0.76,
        evidence: { matched_label: contact.label },
      })
    }
    for (const email of contact.emails) {
      const normalizedEmail = normalizeText(email)
      if (normalizedEmail && text.includes(normalizedEmail)) {
        addUniqueEntity(inferredContacts, {
          entity_type: 'person',
          entity_id: contact.id,
          label: contact.label || email,
          match_source: 'title_description',
          confidence: 0.86,
          evidence: { matched_email: email },
        })
      }
    }
  }
  for (const candidate of inferPeopleFromTitle(title)) {
    addUniqueEntity(inferredContacts, candidate)
  }

  const inferredCompanies: EntityCandidate[] = []
  for (const company of context.companies) {
    const normalizedName = normalizeText(company.name)
    if (normalizedName.length >= 3 && containsNormalized(text, normalizedName)) {
      addUniqueEntity(inferredCompanies, {
        entity_type: 'company',
        entity_id: company.id,
        label: company.name,
        match_source: 'title_description',
        confidence: 0.82,
        evidence: { matched_label: company.name },
      })
    }
  }
  for (const contact of context.contacts) {
    if (!contact.company_name) continue
    const normalizedCompany = normalizeText(contact.company_name)
    if (normalizedCompany.length >= 3 && containsNormalized(text, normalizedCompany)) {
      addUniqueEntity(inferredCompanies, {
        entity_type: 'company',
        entity_id: null,
        label: contact.company_name,
        match_source: 'title_description',
        confidence: 0.72,
        evidence: { matched_contact_company: contact.company_name },
      })
    }
  }
  for (const candidate of inferCompaniesFromContent(title, description)) {
    addUniqueEntity(inferredCompanies, candidate)
  }

  const inferredTopics = uniqueTopics(
    context.topics.filter((topic) => containsNormalized(text, normalizeText(topic.topic_label)))
  )

  const hasSemanticScheduling = semanticMatches.some((match) => {
    const semanticType = String(match.semantic_type ?? '')
    return semanticType.includes('calendar_availability') || semanticType.includes('scheduling')
  })
  const availabilityFromProvider = normalizeText(rawShowAs)
  let availabilitySemantics: CalendarAvailabilitySemantics | null = 'unknown'
  if (availabilityFromProvider.includes('free')) availabilitySemantics = 'free'
  if (availabilityFromProvider.includes('busy')) availabilitySemantics = 'busy'
  if (availabilityFromProvider.includes('tentative')) availabilitySemantics = 'optional'
  if (
    availabilityFromProvider.includes('oof') ||
    availabilityFromProvider.includes('out of office')
  ) {
    availabilitySemantics = 'out_of_office'
  }
  if (hasSemanticScheduling) availabilitySemantics = 'reserved_slot'

  let confirmationState: CalendarConfirmationState = 'unknown'
  if (row.status === 'cancelled') confirmationState = 'cancelled'
  else if (row.status === 'tentative') confirmationState = 'tentative'
  else if (hasSemanticScheduling) confirmationState = 'proposed'
  else if (row.status === 'confirmed') confirmationState = 'confirmed'

  let calendarIntentType: CalendarIntentType = 'unknown'
  if (row.status === 'tentative') calendarIntentType = 'tentative_meeting'
  else if (hasSemanticScheduling) calendarIntentType = 'scheduling_option'
  else if (
    confirmationState === 'confirmed' &&
    (attendees.length > 0 || inferredContacts.length > 0 || inferredCompanies.length > 0)
  ) {
    calendarIntentType = 'confirmed_meeting'
  } else if (availabilitySemantics === 'free') calendarIntentType = 'reminder'
  else if (!title && attendeeSourceState === 'empty') calendarIntentType = 'focus_block'

  const missingDataFlags: string[] = []
  const ambiguityFlags: string[] = []
  if (!title) missingDataFlags.push('missing_meaningful_title')
  if (!description && !row.ai_summary) missingDataFlags.push('missing_description_or_summary')
  if (attendeeSourceState !== 'present')
    ambiguityFlags.push(`attendee_source_${attendeeSourceState}`)
  if (confirmationState === 'unknown') ambiguityFlags.push('unknown_confirmation_state')

  const uniqueContacts = uniqueByLabel(inferredContacts)
  const uniqueCompanies = uniqueByLabel(inferredCompanies)
  const hasKnownEntity =
    inferredContacts.some((person) => person.confidence >= 0.7) ||
    inferredCompanies.some((company) => company.confidence >= 0.7) ||
    inferredTopics.some((topic) => topic.confidence >= 0.7)
  const hasAgenda = Boolean(description || row.ai_summary || row.ai_action_items)
  let preparationStatus: CalendarPreparationStatus = 'unknown'
  if (row.status === 'cancelled') preparationStatus = 'unknown'
  else if (hasAgenda && (attendees.length > 0 || hasKnownEntity || row.location))
    preparationStatus = 'ready'
  else if (title || row.location || hasKnownEntity) preparationStatus = 'weak'
  else preparationStatus = 'missing'

  const start = eventStartDate(row)
  if (!start) missingDataFlags.push('missing_start')
  const hoursUntilStart = start ? (start.getTime() - now.getTime()) / 36e5 : null
  const urgencyScore =
    hoursUntilStart === null
      ? 0
      : hoursUntilStart < 0
        ? 15
        : hoursUntilStart <= 24
          ? 85
          : hoursUntilStart <= 72
            ? 65
            : hoursUntilStart <= 168
              ? 45
              : 20
  const importanceScore = Math.min(
    100,
    20 +
      (hasKnownEntity ? 35 : 0) +
      (inferredTopics.some(isStrategicTopic) ? 25 : 0) +
      (calendarIntentType === 'confirmed_meeting' ? 20 : 0) +
      (calendarIntentType === 'scheduling_option' ? 25 : 0) +
      (preparationStatus === 'weak' || preparationStatus === 'missing' ? 15 : 0)
  )
  const preparationScore =
    preparationStatus === 'ready'
      ? 85
      : preparationStatus === 'weak'
        ? 40
        : preparationStatus === 'missing'
          ? 10
          : 0
  const confidenceScore = Math.max(
    0,
    Math.min(
      1,
      0.85 -
        (attendeeSourceState === 'present' ? 0 : 0.18) -
        (confirmationState === 'unknown' ? 0.14 : 0) -
        missingDataFlags.length * 0.05 +
        (semanticMatches.length ? 0.08 : 0) +
        (hasKnownEntity ? 0.06 : 0)
    )
  )

  const detailTriggers: string[] = []
  if (!start) detailTriggers.push('ohne Beginn')
  if (attendeeSourceState !== 'present') detailTriggers.push('attendee source is not complete')
  if (hasKnownEntity) detailTriggers.push('known person, company, or topic inferred')
  if (calendarIntentType === 'scheduling_option')
    detailTriggers.push('tentative scheduling context inferred')
  if (['tentative', 'proposed', 'unconfirmed', 'unknown'].includes(confirmationState)) {
    detailTriggers.push('confirmation state is not final')
  }
  if (preparationStatus === 'weak' || preparationStatus === 'missing') {
    detailTriggers.push(`preparation status is ${preparationStatus}`)
  }
  if (ambiguityFlags.length > 0) detailTriggers.push('ambiguity flags are present')

  const detailReason = summarizeDetailReasons(Array.from(new Set(detailTriggers)))
  const detailRequired = Boolean(detailReason)
  const safeToAnswerFromOverview =
    !detailRequired &&
    ambiguityFlags.length === 0 &&
    missingDataFlags.length === 0 &&
    confidenceScore >= 0.8 &&
    !hasKnownEntity &&
    !inferredTopics.some(isStrategicTopic)

  const calendarSettings = effectiveCalendarSettings({ name: row.calendar_name ?? '', owner_settings: row.calendar_owner_settings ?? {} })
  const preparationSignals = {
    calendar_name: calendarSettings.display_name,
    calendar_weight: calendarSettings.weight,
    calendar_priority_context: calendarPriorityContext(calendarSettings.weight),
    ...(calendarSettings.description ? {calendar_context: calendarDescriptionContext(calendarSettings.description)} : {}),
    has_agenda: hasAgenda,
    has_location: Boolean(row.location),
    has_attendees: attendeeSourceState === 'present',
    has_known_entity: hasKnownEntity,
    limited: preparationStatus === 'weak' || preparationStatus === 'missing',
  }

  return {
    semantic_source: 'event',
    semantic_inherited: false,
    series_key: null,
    series_brief_id: null,
    series_refresh_state: null,
    display_policy: 'show',
    attendee_source_state: attendeeSourceState,
    attendee_count_source: attendeeCountSource,
    attendee_count_inferred: Math.max(
      attendeeCountSource,
      uniqueContacts.length + (uniqueCompanies.length > 0 ? 1 : 0)
    ),
    calendar_intent_type: calendarIntentType,
    confirmation_state: confirmationState,
    availability_semantics: availabilitySemantics,
    semantic_matches: semanticMatches,
    inferred_persons: uniqueContacts,
    inferred_companies: uniqueCompanies,
    inferred_topics: inferredTopics.map((topic) => ({
      topic_key: topic.topic_key,
      topic_label: topic.topic_label,
      confidence: topic.confidence,
      match_source: topic.match_source,
      strategic_priority: topic.strategic_priority ?? 'normal',
      evidence: topic.evidence,
    })),
    inferred_project_refs: [],
    preparation_signals: preparationSignals,
    preparation_status: preparationStatus,
    importance_score: importanceScore,
    urgency_score: urgencyScore,
    preparation_score: preparationScore,
    confidence_score: Number(confidenceScore.toFixed(2)),
    missing_data_flags: missingDataFlags,
    ambiguity_flags: ambiguityFlags,
    evidence: [
      {
        source: 'calendar_prepared_semantics_v1',
        attendee_source_state: attendeeSourceState,
        semantic_match_count: semanticMatches.length,
        inferred_entity_count: inferredContacts.length + inferredCompanies.length,
      },
    ],
    summary_for_agent: title,
    agentic_summary: title,
    agentic_reasoning_hints: [
      {
        hint: 'Do not treat empty calendar attendees as evidence that no people are involved.',
      },
    ],
    agentic_risk_flags: ambiguityFlags,
    agentic_required_checks: detailRequired ? ['calendar_event_lookup_one'] : [],
    detail_required: detailRequired,
    detail_reason: detailReason,
    safe_to_answer_from_overview: safeToAnswerFromOverview,
    recommended_next_tool_calls: buildRecommendedCalls(detailReason),
    linked_entities: uniqueByLabel([...inferredContacts, ...inferredCompanies]),
    linked_topics: inferredTopics,
  }
}

function applyPreparedMeta(
  prepared: CalendarPreparedSemantics,
  meta: Partial<
    Pick<
      CalendarPreparedSemantics,
      | 'semantic_source'
      | 'semantic_inherited'
      | 'series_key'
      | 'series_brief_id'
      | 'series_refresh_state'
      | 'display_policy'
    >
  >
): CalendarPreparedSemantics {
  return {
    ...prepared,
    semantic_source: meta.semantic_source ?? prepared.semantic_source,
    semantic_inherited: meta.semantic_inherited ?? prepared.semantic_inherited,
    series_key: meta.series_key ?? prepared.series_key,
    series_brief_id: meta.series_brief_id ?? prepared.series_brief_id,
    series_refresh_state: meta.series_refresh_state ?? prepared.series_refresh_state,
    display_policy: meta.display_policy ?? prepared.display_policy,
  }
}

function deriveSubscriptionNoiseSemantics(params: {
  row: CalendarPreparedEventRow
  attendees: CalendarPreparedAttendeeRow[]
  context: SemanticContext
  noise: SubscriptionNoiseClassification
  now?: Date
}): CalendarPreparedSemantics {
  const base = deriveCalendarPreparedSemantics(params)
  return {
    ...base,
    semantic_source: 'subscription_noise',
    semantic_inherited: false,
    series_key: null,
    series_brief_id: null,
    series_refresh_state: null,
    display_policy: 'show_if_user_asks_complete_schedule',
    calendar_intent_type: 'holiday_or_calendar_marker',
    confirmation_state: base.confirmation_state === 'cancelled' ? 'cancelled' : 'confirmed',
    preparation_status: 'missing',
    importance_score: 0,
    urgency_score: base.urgency_score,
    preparation_score: 0,
    confidence_score: 0.95,
    missing_data_flags: [],
    ambiguity_flags: [],
    evidence: [
      ...base.evidence,
      {
        source: 'calendar_subscription_noise_preclassifier_v2',
        noise_kind: params.noise.noise_kind,
        evidence: params.noise.evidence,
      },
    ],
    agentic_reasoning_hints: [
      {
        hint: 'Subscription calendar marker; show in full schedule but exclude from preparation ranking.',
      },
    ],
    agentic_risk_flags: [],
    agentic_required_checks: [],
    detail_required: false,
    detail_reason: null,
    safe_to_answer_from_overview: true,
    recommended_next_tool_calls: [],
    linked_entities: [],
    linked_topics: [],
  }
}

export class CalendarPreparedSemanticsService {
  constructor(private db: Db = getDatabase()) {}

  async removePreparedBriefForEvent(
    tenantId: string,
    userId: string,
    eventId: string
  ): Promise<void> {
    await this.db
      .deleteFrom('prepared_schedule_brief')
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', userId)
      .where('calendar_event_id', '=', eventId)
      .execute()
  }

  async prepareEventById(tenantId: string, userId: string, eventId: string): Promise<void> {
    const rows = await this.loadFutureRows(tenantId, userId, 'all_future', eventId)
    if (!rows.length) {
      // Disabling is reversible: retain its stored preparation, do not treat it as deletion.
      const disabled = await this.db.selectFrom('calendar_event as ce').select('ce.id')
        .where('ce.tenant_id', '=', tenantId).where('ce.user_id', '=', userId).where('ce.id', '=', eventId)
        .where('ce.deleted_at', 'is', null).where('ce.sync_state', '!=', 'tombstoned')
        .where(sql<boolean>`not ${calendarEventActiveSql('ce')}`).executeTakeFirst()
      if (disabled) return
      await this.removePreparedBriefForEvent(tenantId, userId, eventId)
      return
    }
    await this.prepareRowsForTool({
      tenantId,
      userId,
      rows,
      attendeesByEvent: await this.loadAttendeesByEventIds([eventId]),
    })
  }

  /** Read the existing preparation in one batch; the arrival/refresh path owns all preparation writes. */
  async readPreparedRowsForTool(params: {
    tenantId: string
    userId: string
    rows: CalendarPreparedEventRow[]
    /** The caller's transaction. A reader that holds one must not check out a second connection. */
    db?: Pick<ReturnType<typeof getDatabase>, 'selectFrom'>
  }): Promise<Map<string, CalendarPreparedSemantics>> {
    const result = new Map<string, CalendarPreparedSemantics>()
    if (!params.rows.length) return result
    if (params.rows.some(row => row.tenant_id !== params.tenantId || row.user_id !== params.userId)) {
      throw new Error('CALENDAR_PREPARED_READ_SCOPE_MISMATCH')
    }
    const sources = new Map(params.rows.map(row => [row.id, row]))
    const stored = await (params.db ?? this.db).selectFrom('prepared_schedule_brief').selectAll()
      .where('tenant_id', '=', params.tenantId).where('user_id', '=', params.userId)
      .where('calendar_event_id', 'in', [...sources.keys()]).execute()
    for (const row of stored) {
      const source = sources.get(row.calendar_event_id)
      if (!source || row.source_provider !== source.source_provider ||
        row.source_account_id !== source.source_account_id) continue
      // Both tables store the same semantic fields; reuse their existing decoder, then retain
      // the event-specific provenance rather than the series decoder's defaults.
      const prepared = this.seriesRowToPrepared(row)
      prepared.semantic_source = row.semantic_source
      prepared.semantic_inherited = row.semantic_inherited
      prepared.series_key = row.series_key
      prepared.series_brief_id = row.series_brief_id
      prepared.series_refresh_state = row.series_refresh_state
      prepared.display_policy = row.display_policy
      prepared.attendee_count_source = parseNumber(row.attendee_count_source)
      const calendarSettings = effectiveCalendarSettings({ name: source.calendar_name ?? '', owner_settings: source.calendar_owner_settings ?? {} })
      const {calendar_context,calendar_name,...sourceSignals} = prepared.preparation_signals
      prepared.preparation_signals = { ...sourceSignals, calendar_name: calendarSettings.display_name,
        calendar_weight: calendarSettings.weight, calendar_priority_context:calendarPriorityContext(calendarSettings.weight),
        ...(calendarSettings.description ? {calendar_context:calendarDescriptionContext(calendarSettings.description)} : {}) }
      const sourceModifiedAt = source.source_last_modified_at ?? source.updated_at
      const stale = sourceModifiedAt != null &&
        new Date(sourceModifiedAt).getTime() > new Date(row.prepared_at).getTime()
      if (stale) {
        prepared.detail_required = true
        prepared.safe_to_answer_from_overview = false
        prepared.series_refresh_state = prepared.series_key ? 'stale' : prepared.series_refresh_state
        prepared.missing_data_flags = [...new Set([...prepared.missing_data_flags, 'prepared_metadata_stale'])]
        prepared.detail_reason = [prepared.detail_reason, 'Stored calendar preparation is stale; current event fields remain authoritative.'].filter(Boolean).join(' ')
      }
      result.set(row.calendar_event_id, prepared)
    }
    return result
  }

  async prepareRowsForTool(params: {
    tenantId: string
    userId: string
    rows: CalendarPreparedEventRow[]
    attendeesByEvent: Map<string, CalendarPreparedAttendeeRow[]>
  }): Promise<Map<string, CalendarPreparedSemantics>> {
    const context = await this.loadContext(params.tenantId, params.userId)
    const settings = await this.getTriageSettings(params.tenantId, params.userId)
    return this.prepareRowsWithContext({
      tenantId: params.tenantId,
      userId: params.userId,
      rows: params.rows,
      attendeesByEvent: params.attendeesByEvent,
      context,
      settings,
    })
  }

  async backfillUpcoming(
    tenantId: string,
    userId: string,
    limit = 200
  ): Promise<{
    processed: number
    detail_required: number
  }> {
    void limit
    const result = await this.refreshPreparedSemantics({
      tenantId,
      userId,
      scope: 'all_future',
      requestedBy: 'manual',
    })

    return {
      processed: result.processed_events,
      detail_required: result.detail_required,
    }
  }

  async refreshPreparedSemantics(params: {
    tenantId: string
    userId: string
    scope: CalendarPreparedRefreshScope
    requestedBy?: string
  }): Promise<CalendarPreparedRefreshResult> {
    const startedAt = new Date()
    const runId = crypto.randomUUID()
    await this.db
      .insertInto('calendar_enrichment_run')
      .values({
        id: runId,
        tenant_id: params.tenantId,
        user_id: params.userId,
        scope: params.scope,
        status: 'running',
        requested_by: params.requestedBy ?? 'manual',
        started_at: startedAt,
        summary: jsonb({}),
      })
      .execute()

    try {
      const [settings, context, rows] = await Promise.all([
        this.getTriageSettings(params.tenantId, params.userId),
        this.loadContext(params.tenantId, params.userId),
        this.loadFutureRows(params.tenantId, params.userId, params.scope),
      ])
      if (params.scope === 'all_future') {
        const deletedBriefs = await this.db
          .selectFrom('prepared_schedule_brief as psb')
          .innerJoin('calendar_event as ce', 'ce.id', 'psb.calendar_event_id')
          .select('ce.id')
          .where('psb.tenant_id', '=', params.tenantId)
          .where('psb.user_id', '=', params.userId)
          .where('ce.tenant_id', '=', params.tenantId)
          .where('ce.user_id', '=', params.userId)
          .where(sql<boolean>`(ce.deleted_at IS NOT NULL OR ce.sync_state = 'tombstoned')`)
          .where(
            sql<boolean>`(psb.start_at >= NOW() OR COALESCE(ce.start_time, ce.start_date::timestamptz) >= NOW())`
          )
          .execute()
        for (const event of deletedBriefs) {
          await this.removePreparedBriefForEvent(params.tenantId, params.userId, event.id)
        }
      }
      const attendeesByEvent = await this.loadAttendeesByEventIds(rows.map((row) => row.id))
      const preparedByEvent = await this.prepareRowsWithContext({
        tenantId: params.tenantId,
        userId: params.userId,
        rows,
        attendeesByEvent,
        context,
        settings,
        scope: params.scope,
      })
      const stats: CalendarRefreshStats = {
        processed_events: rows.length,
        processed_series: new Set(
          Array.from(preparedByEvent.values())
            .map((item) => item.series_key)
            .filter(Boolean)
        ).size,
        inherited_occurrences: Array.from(preparedByEvent.values()).filter(
          (item) => item.semantic_inherited
        ).length,
        shallow_noise_rows: Array.from(preparedByEvent.values()).filter(
          (item) => item.semantic_source === 'subscription_noise'
        ).length,
        detail_required: Array.from(preparedByEvent.values()).filter((item) => item.detail_required)
          .length,
        failed_count: 0,
        skipped_events: rows
          .filter((row) => !eventStartDate(row))
          .map((row) => ({
            event_id: row.id,
            reason: 'ohne Beginn' as const,
          })),
      }

      await this.finishRun(runId, startedAt, 'completed', stats)
      return { run_id: runId, status: 'completed', ...stats }
    } catch (error) {
      const stats: CalendarRefreshStats = {
        processed_events: 0,
        processed_series: 0,
        inherited_occurrences: 0,
        shallow_noise_rows: 0,
        detail_required: 0,
        failed_count: 1,
        skipped_events: [],
      }
      await this.finishRun(runId, startedAt, 'failed', stats, error)
      throw error
    }
  }

  private async prepareRowsWithContext(params: {
    tenantId: string
    userId: string
    rows: CalendarPreparedEventRow[]
    attendeesByEvent: Map<string, CalendarPreparedAttendeeRow[]>
    context: SemanticContext
    settings: CalendarTriageSettings
    scope?: CalendarPreparedRefreshScope
  }): Promise<Map<string, CalendarPreparedSemantics>> {
    const result = new Map<string, CalendarPreparedSemantics>()
    const seriesGroups = new Map<
      string,
      { info: CalendarSeriesKeyInfo; rows: CalendarPreparedEventRow[] }
    >()
    const standaloneRows: CalendarPreparedEventRow[] = []

    for (const row of params.rows) {
      if (!eventStartDate(row)) {
        const prepared = deriveCalendarPreparedSemantics({
          row,
          attendees: params.attendeesByEvent.get(row.id) ?? [],
          context: params.context,
        })
        result.set(row.id, prepared)
        await this.removePreparedBriefForEvent(row.tenant_id, row.user_id, row.id)
        continue
      }
      const noise = classifySubscriptionNoise(row)
      if (noise.is_noise && params.settings.subscription_noise_shallow_enabled) {
        const prepared = deriveSubscriptionNoiseSemantics({
          row,
          attendees: params.attendeesByEvent.get(row.id) ?? [],
          context: params.context,
          noise,
        })
        result.set(row.id, prepared)
        await this.upsertPreparedBrief(row, prepared, {
          semantic_source: 'subscription_noise',
          semantic_inherited: false,
          display_policy: 'show_if_user_asks_complete_schedule',
          priority_reasons_extra: {
            semantic_source: 'subscription_noise',
            noise_kind: noise.noise_kind,
          },
        })
        continue
      }

      if (params.scope === 'subscription_noise') continue

      const seriesInfo = resolveCalendarSeriesKey(row)
      if (seriesInfo) {
        const group = seriesGroups.get(seriesInfo.series_key) ?? { info: seriesInfo, rows: [] }
        group.rows.push(row)
        seriesGroups.set(seriesInfo.series_key, group)
        continue
      }

      if (params.scope === 'recurring_series') continue
      standaloneRows.push(row)
    }

    for (const group of seriesGroups.values()) {
      const sample = this.chooseSeriesSample(group.rows, params.attendeesByEvent)
      const sourceHash = this.buildSeriesSourceHash(
        group.info,
        sample,
        group.rows,
        params.attendeesByEvent
      )
      const dependencyHash = this.buildDependencyHash(params.context, params.settings)
      const series = await this.getOrCreateSeriesPrepared({
        tenantId: params.tenantId,
        userId: params.userId,
        info: group.info,
        sample,
        sampleAttendees: params.attendeesByEvent.get(sample.id) ?? [],
        context: params.context,
        settings: params.settings,
        sourceHash,
        dependencyHash,
      })

      for (const row of group.rows) {
        const inherited = !this.hasMaterialOccurrenceOverride(row, sample)
        const prepared = inherited
          ? applyPreparedMeta(series.prepared, {
              semantic_source: 'series',
              semantic_inherited: true,
              series_key: group.info.series_key,
              series_brief_id: series.seriesBriefId,
              series_refresh_state: series.refreshState,
              display_policy: 'show',
            })
          : applyPreparedMeta(
              deriveCalendarPreparedSemantics({
                row,
                attendees: params.attendeesByEvent.get(row.id) ?? [],
                context: params.context,
              }),
              {
                semantic_source: 'event',
                semantic_inherited: false,
                series_key: group.info.series_key,
                series_brief_id: series.seriesBriefId,
                series_refresh_state: series.refreshState,
                display_policy: 'show',
              }
            )

        result.set(row.id, prepared)
        await this.upsertPreparedBrief(row, prepared, {
          semantic_source: prepared.semantic_source,
          semantic_inherited: prepared.semantic_inherited,
          series_key: group.info.series_key,
          series_brief_id: series.seriesBriefId,
          series_refresh_state: series.refreshState,
          display_policy: prepared.display_policy,
          priority_reasons_extra: {
            semantic_source: prepared.semantic_source,
            semantic_inherited: prepared.semantic_inherited,
            series_key_source: group.info.series_key_source,
          },
        })
      }
    }

    for (const row of standaloneRows) {
      const prepared = deriveCalendarPreparedSemantics({
        row,
        attendees: params.attendeesByEvent.get(row.id) ?? [],
        context: params.context,
      })
      result.set(row.id, prepared)
      await this.upsertPreparedBrief(row, prepared, {
        semantic_source: 'event',
        semantic_inherited: false,
        display_policy: 'show',
      })
    }

    return result
  }

  private async loadFutureRows(
    tenantId: string,
    userId: string,
    scope: CalendarPreparedRefreshScope,
    eventId?: string
  ): Promise<CalendarPreparedEventRow[]> {
    let query: any = this.db
      .selectFrom('calendar_event as ce')
      .leftJoin('external_container as ec', 'ec.id', 'ce.calendar_container_id')
      .leftJoin('integration_account as ia', 'ia.id', 'ce.source_account_id')
      .select([
        'ce.id',
        'ce.tenant_id',
        'ce.user_id',
        'ce.source_provider',
        'ce.source_account_id',
        'ce.source_object_id',
        'ce.ical_uid',
        'ce.calendar_container_id',
        'ce.title',
        'ce.description',
        'ce.location',
        'ce.is_all_day',
        'ce.start_time',
        'ce.end_time',
        'ce.start_date',
        'ce.end_date',
        'ce.status',
        'ce.visibility',
        'ce.recurrence_rule',
        'ce.recurrence_raw',
        'ce.series_master_source_object_id',
        'ce.recurrence_id',
        'ce.original_start_time',
        'ce.conference',
        'ce.raw',
        'ce.ai_summary',
        'ce.ai_action_items',
        'ec.name as calendar_name',
        'ec.owner_settings as calendar_owner_settings',
        'ec.source_container_id as calendar_source_container_id',
        'ec.attributes as calendar_attributes',
        'ia.account_label',
        'ia.account_email',
      ])
      .where('ce.tenant_id', '=', tenantId)
      .where('ce.user_id', '=', userId)
      .where('ce.deleted_at', 'is', null)
      .where(calendarActiveSql('ec'))
      .where(sql<boolean>`ce.sync_state IS DISTINCT FROM 'tombstoned'`)

    if (eventId) {
      query = query.where('ce.id', '=', eventId)
    } else {
      query = query.where(sql<boolean>`(COALESCE(ce.start_time, ce.start_date::timestamptz) >= NOW()
        OR (ce.start_time IS NULL AND ce.start_date IS NULL))`)
    }

    if (scope === 'recurring_series') {
      query = query.where(
        sql<boolean>`(
          ce.series_master_source_object_id IS NOT NULL
          OR ce.recurrence_id IS NOT NULL
          OR ce.recurrence_rule IS NOT NULL
          OR (ce.recurrence_raw IS NOT NULL AND ce.recurrence_raw::text NOT IN ('{}', 'null'))
        )`
      )
    }

    if (scope === 'stale') {
      query = query
        .leftJoin('prepared_schedule_brief as psb', (join: any) =>
          join
            .onRef('psb.calendar_event_id', '=', 'ce.id')
            .onRef('psb.tenant_id', '=', 'ce.tenant_id')
            .onRef('psb.user_id', '=', 'ce.user_id')
        )
        .where(
          sql<boolean>`(
            psb.calendar_event_id IS NULL
            OR psb.expires_at < NOW()
            OR psb.series_refresh_state IN ('stale', 'missing')
          )`
        )
    }

    return (await query
      .orderBy(sql`COALESCE(ce.start_time, ce.start_date::timestamptz)`, 'asc')
      .execute()) as CalendarPreparedEventRow[]
  }

  private chooseSeriesSample(
    rows: CalendarPreparedEventRow[],
    attendeesByEvent: Map<string, CalendarPreparedAttendeeRow[]>
  ): CalendarPreparedEventRow {
    const scored = rows.map((row) => ({
      row,
      score:
        (normalizeMeaningfulTitle(row.title) ? 10 : 0) +
        (extractPlainText(row.description) ? 6 : 0) +
        (row.location ? 4 : 0) +
        ((attendeesByEvent.get(row.id)?.length ?? 0) > 0 ? 8 : 0) +
        (row.status !== 'cancelled' ? 3 : 0),
    }))
    scored.sort(
      (a, b) =>
        b.score - a.score ||
        (eventStartDate(a.row)?.getTime() ?? 0) - (eventStartDate(b.row)?.getTime() ?? 0)
    )
    return scored[0]?.row ?? rows[0]
  }

  private buildSeriesSourceHash(
    info: CalendarSeriesKeyInfo,
    sample: CalendarPreparedEventRow,
    rows: CalendarPreparedEventRow[],
    attendeesByEvent: Map<string, CalendarPreparedAttendeeRow[]>
  ): string {
    const attendeeCountMax = Math.max(
      ...rows.map((row) => attendeesByEvent.get(row.id)?.length ?? 0),
      0
    )
    return stableHash({
      series_key: info.series_key,
      series_key_source: info.series_key_source,
      source_provider: sample.source_provider,
      source_account_id: sample.source_account_id,
      calendar_container_id: sample.calendar_container_id,
      calendar_owner_settings: sample.calendar_owner_settings ?? {},
      title: normalizeText(normalizeMeaningfulTitle(sample.title)),
      description: normalizeText(extractPlainText(sample.description).slice(0, 1_000)),
      location: normalizeText(sample.location),
      recurrence_rule: sample.recurrence_rule ?? null,
      attendee_count_max: attendeeCountMax,
    })
  }

  private buildDependencyHash(context: SemanticContext, settings: CalendarTriageSettings): string {
    return stableHash({
      vocabulary: context.vocabulary.map((item) => [
        item.id,
        item.term,
        item.normalized_meaning,
        item.semantic_type,
        item.confidence,
      ]),
      companies: context.companies.map((item) => [item.id, item.name]).slice(0, 300),
      contacts: context.contacts
        .map((item) => [item.id, item.label, item.company_name])
        .slice(0, 300),
      topics: context.topics.map((item) => [
        item.topic_key,
        item.topic_label,
        item.strategic_priority,
      ]),
      settings: {
        recurring_series_refresh_policy: settings.recurring_series_refresh_policy,
        model_backed_calendar_enrichment_enabled: settings.model_backed_calendar_enrichment_enabled,
        calendar_enrichment_model: settings.calendar_enrichment_model,
      },
    })
  }

  private seriesExpiresAt(policy: CalendarSeriesRefreshPolicy, from: Date): Date | null {
    if (policy === 'manual' || policy === 'on_change') return null
    if (policy === 'quarterly') return addMonths(from, 3)
    if (policy === 'yearly') return addMonths(from, 12)
    return addMonths(from, 1)
  }

  private isSeriesFresh(params: {
    existing: any
    sourceHash: string
    dependencyHash: string
    settings: CalendarTriageSettings
    now: Date
  }): boolean {
    if (!params.existing) return false
    if (params.existing.source_hash !== params.sourceHash) return false
    if ((params.existing.dependency_hash ?? null) !== params.dependencyHash) return false
    const expiresAt = params.existing.expires_at ? new Date(params.existing.expires_at) : null
    if (expiresAt && expiresAt <= params.now) return false

    const lastDeep = params.existing.last_deep_enriched_at
      ? new Date(params.existing.last_deep_enriched_at)
      : null
    if (!lastDeep) return false
    const dueAt = this.seriesExpiresAt(params.settings.recurring_series_refresh_policy, lastDeep)
    return !dueAt || dueAt > params.now
  }

  private async getOrCreateSeriesPrepared(params: {
    tenantId: string
    userId: string
    info: CalendarSeriesKeyInfo
    sample: CalendarPreparedEventRow
    sampleAttendees: CalendarPreparedAttendeeRow[]
    context: SemanticContext
    settings: CalendarTriageSettings
    sourceHash: string
    dependencyHash: string
  }): Promise<{
    prepared: CalendarPreparedSemantics
    seriesBriefId: string
    refreshState: CalendarSeriesRefreshState
  }> {
    const now = new Date()
    const existing = await this.db
      .selectFrom('prepared_calendar_series_brief')
      .selectAll()
      .where('tenant_id', '=', params.tenantId)
      .where('user_id', '=', params.userId)
      .where('series_key', '=', params.info.series_key)
      .executeTakeFirst()

    if (
      existing &&
      this.isSeriesFresh({
        existing,
        sourceHash: params.sourceHash,
        dependencyHash: params.dependencyHash,
        settings: params.settings,
        now,
      })
    ) {
      return {
        prepared: this.seriesRowToPrepared(existing),
        seriesBriefId: existing.id,
        refreshState: 'fresh',
      }
    }

    const prepared = applyPreparedMeta(
      deriveCalendarPreparedSemantics({
        row: params.sample,
        attendees: params.sampleAttendees,
        context: params.context,
      }),
      {
        semantic_source: 'series',
        semantic_inherited: false,
        series_key: params.info.series_key,
        series_brief_id: existing?.id ?? null,
        series_refresh_state: 'fresh',
        display_policy: 'show',
      }
    )
    const seriesBriefId = await this.upsertSeriesBrief({
      info: params.info,
      sample: params.sample,
      prepared,
      settings: params.settings,
      sourceHash: params.sourceHash,
      dependencyHash: params.dependencyHash,
    })
    return {
      prepared: applyPreparedMeta(prepared, { series_brief_id: seriesBriefId }),
      seriesBriefId,
      refreshState: 'fresh',
    }
  }

  private seriesRowToPrepared(row: any): CalendarPreparedSemantics {
    const inferredContacts = parseJsonArray(row.inferred_persons)
    const inferredCompanies = parseJsonArray(row.inferred_companies)
    const inferredTopics = parseJsonArray(row.inferred_topics)
    return {
      semantic_source: 'series',
      semantic_inherited: false,
      series_key: row.series_key,
      series_brief_id: row.id,
      series_refresh_state:
        row.expires_at && new Date(row.expires_at) <= new Date() ? 'stale' : 'fresh',
      display_policy: 'show',
      attendee_source_state: row.attendee_source_state ?? 'unknown',
      attendee_count_source: parseNumber(row.attendee_count_source_max),
      attendee_count_inferred: parseNumber(row.attendee_count_inferred),
      calendar_intent_type: row.calendar_intent_type ?? 'unknown',
      confirmation_state: row.confirmation_state ?? 'unknown',
      availability_semantics: row.availability_semantics ?? 'unknown',
      semantic_matches: parseJsonArray(row.semantic_matches),
      inferred_persons: inferredContacts,
      inferred_companies: inferredCompanies,
      inferred_topics: inferredTopics,
      inferred_project_refs: parseJsonArray(row.inferred_project_refs),
      preparation_signals: parseJsonObject(row.preparation_signals),
      preparation_status: row.preparation_status ?? 'unknown',
      importance_score: parseNumber(row.importance_score),
      urgency_score: parseNumber(row.urgency_score),
      preparation_score: parseNumber(row.preparation_score),
      confidence_score: parseNumber(row.confidence_score),
      missing_data_flags: parseStringArray(row.missing_data_flags),
      ambiguity_flags: parseStringArray(row.ambiguity_flags),
      evidence: parseJsonArray(row.evidence),
      summary_for_agent: row.summary_for_agent ?? null,
      agentic_summary: row.agentic_summary ?? null,
      agentic_reasoning_hints: parseJsonArray(row.agentic_reasoning_hints),
      agentic_risk_flags: parseStringArray(row.agentic_risk_flags),
      agentic_required_checks: parseStringArray(row.agentic_required_checks),
      detail_required: Boolean(row.detail_required),
      detail_reason: row.detail_reason ?? null,
      safe_to_answer_from_overview: Boolean(row.safe_to_answer_from_overview),
      recommended_next_tool_calls: parseJsonArray(row.recommended_next_tool_calls),
      linked_entities: [...inferredContacts, ...inferredCompanies] as EntityCandidate[],
      linked_topics: inferredTopics as TopicCandidate[],
    }
  }

  private async upsertSeriesBrief(params: {
    info: CalendarSeriesKeyInfo
    sample: CalendarPreparedEventRow
    prepared: CalendarPreparedSemantics
    settings: CalendarTriageSettings
    sourceHash: string
    dependencyHash: string
  }): Promise<string> {
    const now = new Date()
    const expiresAt = this.seriesExpiresAt(params.settings.recurring_series_refresh_policy, now)
    const evidence = [
      ...params.prepared.evidence,
      { source: 'calendar_series_prepared_semantics_v2' },
    ]
    const row = await this.db
      .insertInto('prepared_calendar_series_brief')
      .values({
        id: crypto.randomUUID(),
        tenant_id: params.sample.tenant_id,
        user_id: params.sample.user_id,
        source_provider: params.sample.source_provider,
        source_account_id: params.sample.source_account_id,
        calendar_container_id: params.sample.calendar_container_id,
        series_key: params.info.series_key,
        series_key_source: params.info.series_key_source,
        sample_calendar_event_id: params.sample.id,
        normalized_title: normalizeMeaningfulTitle(params.sample.title),
        normalized_description_excerpt:
          extractPlainText(params.sample.description).slice(0, 1_000) || null,
        normalized_location: params.sample.location ?? null,
        attendee_source_state: params.prepared.attendee_source_state,
        attendee_count_source_max: params.prepared.attendee_count_source,
        attendee_count_inferred: params.prepared.attendee_count_inferred,
        calendar_intent_type: params.prepared.calendar_intent_type,
        confirmation_state: params.prepared.confirmation_state,
        availability_semantics: params.prepared.availability_semantics,
        semantic_matches: jsonb(params.prepared.semantic_matches),
        inferred_persons: jsonb(params.prepared.inferred_persons),
        inferred_companies: jsonb(params.prepared.inferred_companies),
        inferred_topics: jsonb(params.prepared.inferred_topics),
        inferred_project_refs: jsonb(params.prepared.inferred_project_refs),
        preparation_signals: jsonb(params.prepared.preparation_signals),
        preparation_status: params.prepared.preparation_status,
        importance_score: params.prepared.importance_score,
        urgency_score: params.prepared.urgency_score,
        preparation_score: params.prepared.preparation_score,
        confidence_score: params.prepared.confidence_score,
        missing_data_flags: jsonb(params.prepared.missing_data_flags),
        ambiguity_flags: jsonb(params.prepared.ambiguity_flags),
        evidence: jsonb(evidence),
        summary_for_agent: params.prepared.summary_for_agent,
        agentic_summary: params.prepared.agentic_summary,
        agentic_reasoning_hints: jsonb(params.prepared.agentic_reasoning_hints),
        agentic_risk_flags: jsonb(params.prepared.agentic_risk_flags),
        agentic_required_checks: jsonb(params.prepared.agentic_required_checks),
        detail_required: params.prepared.detail_required,
        detail_reason: params.prepared.detail_reason,
        safe_to_answer_from_overview: params.prepared.safe_to_answer_from_overview,
        recommended_next_tool_calls: jsonb(params.prepared.recommended_next_tool_calls),
        refresh_policy: params.settings.recurring_series_refresh_policy,
        semantic_method: params.settings.model_backed_calendar_enrichment_enabled
          ? 'deterministic_v2_model_backed_disabled'
          : 'deterministic_v2',
        model_id: params.settings.model_backed_calendar_enrichment_enabled
          ? params.settings.calendar_enrichment_model
          : null,
        model_provider: null,
        source_hash: params.sourceHash,
        dependency_hash: params.dependencyHash,
        last_deep_enriched_at: now,
        prepared_at: now,
        expires_at: expiresAt,
      })
      .onConflict((oc) =>
        oc.columns(['tenant_id', 'user_id', 'series_key']).doUpdateSet({
          sample_calendar_event_id: params.sample.id,
          normalized_title: normalizeMeaningfulTitle(params.sample.title),
          normalized_description_excerpt:
            extractPlainText(params.sample.description).slice(0, 1_000) || null,
          normalized_location: params.sample.location ?? null,
          attendee_source_state: params.prepared.attendee_source_state,
          attendee_count_source_max: params.prepared.attendee_count_source,
          attendee_count_inferred: params.prepared.attendee_count_inferred,
          calendar_intent_type: params.prepared.calendar_intent_type,
          confirmation_state: params.prepared.confirmation_state,
          availability_semantics: params.prepared.availability_semantics,
          semantic_matches: jsonb(params.prepared.semantic_matches),
          inferred_persons: jsonb(params.prepared.inferred_persons),
          inferred_companies: jsonb(params.prepared.inferred_companies),
          inferred_topics: jsonb(params.prepared.inferred_topics),
          inferred_project_refs: jsonb(params.prepared.inferred_project_refs),
          preparation_signals: jsonb(params.prepared.preparation_signals),
          preparation_status: params.prepared.preparation_status,
          importance_score: params.prepared.importance_score,
          urgency_score: params.prepared.urgency_score,
          preparation_score: params.prepared.preparation_score,
          confidence_score: params.prepared.confidence_score,
          missing_data_flags: jsonb(params.prepared.missing_data_flags),
          ambiguity_flags: jsonb(params.prepared.ambiguity_flags),
          evidence: jsonb(evidence),
          summary_for_agent: params.prepared.summary_for_agent,
          agentic_summary: params.prepared.agentic_summary,
          agentic_reasoning_hints: jsonb(params.prepared.agentic_reasoning_hints),
          agentic_risk_flags: jsonb(params.prepared.agentic_risk_flags),
          agentic_required_checks: jsonb(params.prepared.agentic_required_checks),
          detail_required: params.prepared.detail_required,
          detail_reason: params.prepared.detail_reason,
          safe_to_answer_from_overview: params.prepared.safe_to_answer_from_overview,
          recommended_next_tool_calls: jsonb(params.prepared.recommended_next_tool_calls),
          refresh_policy: params.settings.recurring_series_refresh_policy,
          semantic_method: params.settings.model_backed_calendar_enrichment_enabled
            ? 'deterministic_v2_model_backed_disabled'
            : 'deterministic_v2',
          model_id: params.settings.model_backed_calendar_enrichment_enabled
            ? params.settings.calendar_enrichment_model
            : null,
          model_provider: null,
          source_hash: params.sourceHash,
          dependency_hash: params.dependencyHash,
          last_deep_enriched_at: now,
          prepared_at: now,
          expires_at: expiresAt,
          updated_at: now,
        })
      )
      .returning(['id'])
      .executeTakeFirstOrThrow()

    return row.id
  }

  private hasMaterialOccurrenceOverride(
    row: CalendarPreparedEventRow,
    sample: CalendarPreparedEventRow
  ): boolean {
    const rowTitle = normalizeMeaningfulTitle(row.title)
    const sampleTitle = normalizeMeaningfulTitle(sample.title)
    if (rowTitle && sampleTitle && normalizeText(rowTitle) !== normalizeText(sampleTitle))
      return true

    const rowLocation = normalizeText(row.location)
    const sampleLocation = normalizeText(sample.location)
    if (rowLocation && sampleLocation && rowLocation !== sampleLocation) return true

    const rowDescription = normalizeText(extractPlainText(row.description).slice(0, 500))
    const sampleDescription = normalizeText(extractPlainText(sample.description).slice(0, 500))
    return Boolean(rowDescription && sampleDescription && rowDescription !== sampleDescription)
  }

  private async getTriageSettings(
    tenantId: string,
    userId: string
  ): Promise<CalendarTriageSettings> {
    const row = await this.db
      .selectFrom('calendar_settings')
      .select([
        'recurring_series_refresh_policy',
        'model_backed_calendar_enrichment_enabled',
        'calendar_enrichment_model',
        'subscription_noise_shallow_enabled',
      ])
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', userId)
      .executeTakeFirst()

    const policy = row?.recurring_series_refresh_policy
    return {
      recurring_series_refresh_policy:
        policy === 'manual' ||
        policy === 'quarterly' ||
        policy === 'yearly' ||
        policy === 'on_change'
          ? policy
          : 'monthly',
      model_backed_calendar_enrichment_enabled: Boolean(
        row?.model_backed_calendar_enrichment_enabled
      ),
      calendar_enrichment_model: row?.calendar_enrichment_model?.trim() || null,
      subscription_noise_shallow_enabled:
        typeof row?.subscription_noise_shallow_enabled === 'boolean'
          ? row.subscription_noise_shallow_enabled
          : true,
    }
  }

  private async finishRun(
    runId: string,
    startedAt: Date,
    status: 'completed' | 'failed',
    stats: CalendarRefreshStats,
    error?: unknown
  ): Promise<void> {
    const finishedAt = new Date()
    await this.db
      .updateTable('calendar_enrichment_run')
      .set({
        status,
        finished_at: finishedAt,
        duration_ms: finishedAt.getTime() - startedAt.getTime(),
        processed_events: stats.processed_events,
        processed_series: stats.processed_series,
        inherited_occurrences: stats.inherited_occurrences,
        shallow_noise_rows: stats.shallow_noise_rows,
        failed_count: stats.failed_count,
        error_json: error
          ? jsonb({
              message: error instanceof Error ? error.message : String(error),
            })
          : null,
        summary: jsonb(stats),
      })
      .where('id', '=', runId)
      .execute()
  }

  async getStatus(tenantId: string, userId: string) {
    const [summary, vocabularyCount, entityCount, topicCount] = await Promise.all([
      this.db
        .selectFrom('prepared_schedule_brief')
        .select([
          sql<string>`count(*)`.as('prepared_count'),
          sql<string>`count(*) filter (where detail_required = true)`.as('detail_required_count'),
          sql<string>`count(*) filter (where safe_to_answer_from_overview = true)`.as(
            'safe_overview_count'
          ),
          sql<string>`count(*) filter (where expires_at is not null and expires_at < now())`.as(
            'stale_count'
          ),
          sql<Date | null>`max(prepared_at)`.as('latest_prepared_at'),
        ])
        .where('tenant_id', '=', tenantId)
        .where('user_id', '=', userId)
        .executeTakeFirst(),
      this.db
        .selectFrom('user_semantic_vocabulary')
        .select(sql<string>`count(*)`.as('count'))
        .where('tenant_id', '=', tenantId)
        .where((eb) => eb.or([eb('user_id', '=', userId), eb('user_id', 'is', null)]))
        .where('is_active', '=', true)
        .executeTakeFirst(),
      this.db
        .selectFrom('source_entity_link')
        .select(sql<string>`count(*)`.as('count'))
        .where('tenant_id', '=', tenantId)
        .where('source_type', '=', 'calendar_event')
        .executeTakeFirst(),
      this.db
        .selectFrom('source_topic_link')
        .select(sql<string>`count(*)`.as('count'))
        .where('tenant_id', '=', tenantId)
        .where('source_type', '=', 'calendar_event')
        .executeTakeFirst(),
    ])

    return {
      prepared_count: parseNumber(summary?.prepared_count),
      detail_required_count: parseNumber(summary?.detail_required_count),
      safe_overview_count: parseNumber(summary?.safe_overview_count),
      stale_count: parseNumber(summary?.stale_count),
      latest_prepared_at: summary?.latest_prepared_at
        ? toIsoDate(summary.latest_prepared_at)
        : null,
      active_vocabulary_count: parseNumber(vocabularyCount?.count),
      entity_link_count: parseNumber(entityCount?.count),
      topic_link_count: parseNumber(topicCount?.count),
    }
  }

  async getTriageStatus(tenantId: string, userId: string) {
    const settings = await this.getTriageSettings(tenantId, userId)
    const [coverage, recurrence, preparedRecurrence, noise, quality, latestRun, recentRuns] =
      await Promise.all([
        sql<{
          active_events: string
          future_events: string
          future_enriched_events: string
          future_missing_events: string
          stale_events: string
          expired_events: string
        }>`
        WITH future_events AS (
          SELECT ce.id
          FROM calendar_event ce
          WHERE ce.tenant_id = ${tenantId}
            AND ce.user_id = ${userId}
            AND ce.deleted_at IS NULL
            AND COALESCE(ce.start_time, ce.start_date::timestamptz) >= NOW()
        )
        SELECT
          (SELECT COUNT(*) FROM calendar_event ce WHERE ce.tenant_id = ${tenantId} AND ce.user_id = ${userId} AND ce.deleted_at IS NULL)::text AS active_events,
          (SELECT COUNT(*) FROM future_events)::text AS future_events,
          (SELECT COUNT(*) FROM future_events fe JOIN prepared_schedule_brief psb ON psb.calendar_event_id = fe.id AND psb.tenant_id = ${tenantId} AND psb.user_id = ${userId})::text AS future_enriched_events,
          (SELECT COUNT(*) FROM future_events fe LEFT JOIN prepared_schedule_brief psb ON psb.calendar_event_id = fe.id AND psb.tenant_id = ${tenantId} AND psb.user_id = ${userId} WHERE psb.calendar_event_id IS NULL)::text AS future_missing_events,
          (SELECT COUNT(*) FROM prepared_schedule_brief psb WHERE psb.tenant_id = ${tenantId} AND psb.user_id = ${userId} AND psb.expires_at IS NOT NULL AND psb.expires_at < NOW())::text AS stale_events,
          (SELECT COUNT(*) FROM prepared_schedule_brief psb WHERE psb.tenant_id = ${tenantId} AND psb.user_id = ${userId} AND psb.expires_at IS NOT NULL AND psb.expires_at < NOW())::text AS expired_events
      `.execute(this.db),
        sql<{
          future_series: string
          future_recurring_occurrences: string
          largest_series_occurrence_count: string
        }>`
        WITH recurring AS (
          SELECT
            COALESCE(
              ce.series_master_source_object_id,
              CASE
                WHEN ce.ical_uid IS NOT NULL
                  AND (
                    ce.series_master_source_object_id IS NOT NULL
                    OR ce.recurrence_id IS NOT NULL
                    OR ce.recurrence_rule IS NOT NULL
                    OR (ce.recurrence_raw IS NOT NULL AND ce.recurrence_raw::text NOT IN ('{}', 'null'))
                  )
                THEN ce.ical_uid
              END,
              ce.source_object_id
            ) AS series_key
          FROM calendar_event ce
          WHERE ce.tenant_id = ${tenantId}
            AND ce.user_id = ${userId}
            AND ce.deleted_at IS NULL
            AND COALESCE(ce.start_time, ce.start_date::timestamptz) >= NOW()
            AND (
              ce.series_master_source_object_id IS NOT NULL
              OR ce.recurrence_id IS NOT NULL
              OR ce.recurrence_rule IS NOT NULL
              OR (ce.recurrence_raw IS NOT NULL AND ce.recurrence_raw::text NOT IN ('{}', 'null'))
            )
        ),
        grouped AS (
          SELECT series_key, COUNT(*) AS occurrence_count
          FROM recurring
          WHERE series_key IS NOT NULL
          GROUP BY series_key
        )
        SELECT
          (SELECT COUNT(*) FROM grouped)::text AS future_series,
          (SELECT COUNT(*) FROM recurring)::text AS future_recurring_occurrences,
          COALESCE((SELECT MAX(occurrence_count) FROM grouped), 0)::text AS largest_series_occurrence_count
      `.execute(this.db),
        this.db
          .selectFrom('prepared_schedule_brief')
          .select([
            sql<string>`count(*) filter (where semantic_source = 'series')`.as(
              'inherited_occurrences'
            ),
            sql<string>`count(*) filter (where series_refresh_state = 'stale')`.as('stale_series'),
            sql<string>`count(*) filter (where series_refresh_state = 'missing')`.as(
              'missing_series'
            ),
          ])
          .where('tenant_id', '=', tenantId)
          .where('user_id', '=', userId)
          .executeTakeFirst(),
        this.db
          .selectFrom('prepared_schedule_brief')
          .select([
            sql<string>`count(*) filter (where semantic_source = 'subscription_noise')`.as(
              'subscription_noise_rows'
            ),
            sql<string>`count(*) filter (where priority_reasons->>'noise_kind' = 'holiday_calendar')`.as(
              'holiday_calendar_rows'
            ),
            sql<string>`count(*) filter (where priority_reasons->>'noise_kind' = 'week_number_calendar')`.as(
              'week_number_rows'
            ),
          ])
          .where('tenant_id', '=', tenantId)
          .where('user_id', '=', userId)
          .executeTakeFirst(),
        this.db
          .selectFrom('prepared_schedule_brief')
          .select([
            sql<string>`count(*) filter (where detail_required = true)`.as('detail_required_rows'),
            sql<string>`count(*) filter (where safe_to_answer_from_overview = true)`.as(
              'safe_overview_rows'
            ),
            sql<string>`count(*) filter (where confidence_score::numeric < 0.70)`.as(
              'low_confidence_rows'
            ),
            sql<string>`count(*) filter (where jsonb_array_length(inferred_persons) > 0)`.as(
              'rows_with_inferred_persons'
            ),
            sql<string>`count(*) filter (where jsonb_array_length(inferred_companies) > 0)`.as(
              'rows_with_inferred_companies'
            ),
            sql<string>`count(*) filter (where jsonb_array_length(inferred_topics) > 0)`.as(
              'rows_with_inferred_topics'
            ),
            sql<string>`count(*) filter (where jsonb_array_length(semantic_matches) > 0)`.as(
              'rows_with_semantic_matches'
            ),
            sql<string>`coalesce(avg(confidence_score::numeric), 0)::text`.as(
              'average_confidence_score'
            ),
          ])
          .where('tenant_id', '=', tenantId)
          .where('user_id', '=', userId)
          .executeTakeFirst(),
        this.db
          .selectFrom('calendar_enrichment_run')
          .select(['started_at', 'status'])
          .where('tenant_id', '=', tenantId)
          .where('user_id', '=', userId)
          .orderBy('started_at', 'desc')
          .limit(1)
          .executeTakeFirst(),
        this.db
          .selectFrom('calendar_enrichment_run')
          .select([
            'id',
            'scope',
            'status',
            'started_at',
            'finished_at',
            'duration_ms',
            'processed_events',
            'processed_series',
            'inherited_occurrences',
            'shallow_noise_rows',
            'failed_count',
          ])
          .where('tenant_id', '=', tenantId)
          .where('user_id', '=', userId)
          .orderBy('started_at', 'desc')
          .limit(10)
          .execute(),
      ])

    const coverageRow = coverage.rows[0]
    const recurrenceRow = recurrence.rows[0]
    const rawFutureSeries = parseNumber(recurrenceRow?.future_series)
    const seriesBriefs = await this.db
      .selectFrom('prepared_calendar_series_brief')
      .select(sql<string>`count(*)`.as('count'))
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', userId)
      .executeTakeFirst()
    const defaultModel =
      settings.calendar_enrichment_model || (await aiModelRuntimeResolver.getStandardModel(userId))

    return {
      coverage: {
        active_events: parseNumber(coverageRow?.active_events),
        future_events: parseNumber(coverageRow?.future_events),
        future_enriched_events: parseNumber(coverageRow?.future_enriched_events),
        future_missing_events: parseNumber(coverageRow?.future_missing_events),
        stale_events: parseNumber(coverageRow?.stale_events),
        expired_events: parseNumber(coverageRow?.expired_events),
      },
      recurrence: {
        future_series: rawFutureSeries,
        future_recurring_occurrences: parseNumber(recurrenceRow?.future_recurring_occurrences),
        series_briefs: parseNumber(seriesBriefs?.count),
        inherited_occurrences: parseNumber(preparedRecurrence?.inherited_occurrences),
        stale_series: parseNumber(preparedRecurrence?.stale_series),
        missing_series: parseNumber(preparedRecurrence?.missing_series),
        largest_series_occurrence_count: parseNumber(
          recurrenceRow?.largest_series_occurrence_count
        ),
      },
      noise: {
        subscription_noise_rows: parseNumber(noise?.subscription_noise_rows),
        holiday_calendar_rows: parseNumber(noise?.holiday_calendar_rows),
        week_number_rows: parseNumber(noise?.week_number_rows),
      },
      quality: {
        detail_required_rows: parseNumber(quality?.detail_required_rows),
        safe_overview_rows: parseNumber(quality?.safe_overview_rows),
        low_confidence_rows: parseNumber(quality?.low_confidence_rows),
        rows_with_inferred_persons: parseNumber(quality?.rows_with_inferred_persons),
        rows_with_inferred_companies: parseNumber(quality?.rows_with_inferred_companies),
        rows_with_inferred_topics: parseNumber(quality?.rows_with_inferred_topics),
        rows_with_semantic_matches: parseNumber(quality?.rows_with_semantic_matches),
        average_confidence_score: Number(parseNumber(quality?.average_confidence_score).toFixed(2)),
      },
      runtime: {
        enrichment_method: settings.model_backed_calendar_enrichment_enabled
          ? 'deterministic_v2_model_backed_disabled'
          : 'deterministic_v2',
        model_backed_enabled: settings.model_backed_calendar_enrichment_enabled,
        default_model: defaultModel,
        recurring_series_refresh_policy: settings.recurring_series_refresh_policy,
        subscription_noise_shallow_enabled: settings.subscription_noise_shallow_enabled,
        last_run_at: latestRun?.started_at ? toIsoDate(latestRun.started_at) : null,
        last_run_status: latestRun?.status ?? null,
      },
      recent_runs: recentRuns.map((run) => ({
        id: run.id,
        scope: run.scope,
        status: run.status,
        processed_events: run.processed_events,
        processed_series: run.processed_series,
        inherited_occurrences: run.inherited_occurrences,
        shallow_noise_rows: run.shallow_noise_rows,
        failed_count: run.failed_count,
        duration_ms: run.duration_ms,
        started_at: toIsoDate(run.started_at),
        finished_at: run.finished_at ? toIsoDate(run.finished_at) : null,
      })),
    }
  }

  async listVocabulary(
    tenantId: string,
    userId: string
  ): Promise<CalendarSemanticVocabularyItem[]> {
    const rows = await this.db
      .selectFrom('user_semantic_vocabulary')
      .select([
        'id',
        'term',
        'normalized_meaning',
        'semantic_type',
        'applies_to',
        'confidence',
        'is_active',
      ])
      .where('tenant_id', '=', tenantId)
      .where((eb) => eb.or([eb('user_id', '=', userId), eb('user_id', 'is', null)]))
      .orderBy('updated_at', 'desc')
      .execute()

    return rows.map((row) => ({
      ...row,
      applies_to: Array.isArray(row.applies_to) ? row.applies_to : [],
      confidence: parseNumber(row.confidence),
    }))
  }

  async createVocabulary(
    tenantId: string,
    userId: string,
    data: {
      term: string
      normalized_meaning: string
      semantic_type: string
      applies_to?: string[]
      confidence?: number
    }
  ): Promise<CalendarSemanticVocabularyItem> {
    const row = await this.db
      .insertInto('user_semantic_vocabulary')
      .values({
        id: crypto.randomUUID(),
        tenant_id: tenantId,
        user_id: userId,
        term: data.term.trim(),
        normalized_meaning: data.normalized_meaning.trim(),
        semantic_type: data.semantic_type.trim(),
        applies_to: data.applies_to?.length ? data.applies_to : ['calendar_event'],
        examples: jsonb([]),
        negative_examples: jsonb([]),
        confidence: data.confidence ?? 0.9,
        is_active: true,
      })
      .returning([
        'id',
        'term',
        'normalized_meaning',
        'semantic_type',
        'applies_to',
        'confidence',
        'is_active',
      ])
      .executeTakeFirstOrThrow()

    return {
      ...row,
      applies_to: Array.isArray(row.applies_to) ? row.applies_to : [],
      confidence: parseNumber(row.confidence),
    }
  }

  async updateVocabulary(
    tenantId: string,
    userId: string,
    id: string,
    data: { is_active?: boolean; confidence?: number }
  ): Promise<CalendarSemanticVocabularyItem | null> {
    const changes: Record<string, unknown> = { updated_at: new Date() }
    if (typeof data.is_active === 'boolean') changes.is_active = data.is_active
    if (typeof data.confidence === 'number') changes.confidence = data.confidence

    const row = await this.db
      .updateTable('user_semantic_vocabulary')
      .set(changes)
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', userId)
      .where('id', '=', id)
      .returning([
        'id',
        'term',
        'normalized_meaning',
        'semantic_type',
        'applies_to',
        'confidence',
        'is_active',
      ])
      .executeTakeFirst()

    if (!row) return null
    return {
      ...row,
      applies_to: Array.isArray(row.applies_to) ? row.applies_to : [],
      confidence: parseNumber(row.confidence),
    }
  }

  private async loadContext(tenantId: string, userId: string): Promise<SemanticContext> {
    const [vocabulary, contacts, companies, topics] = await Promise.all([
      this.listVocabulary(tenantId, userId),
      this.loadContacts(tenantId),
      this.loadCompanies(tenantId),
      this.loadTopics(tenantId),
    ])
    return { vocabulary, contacts, companies, topics }
  }

  private async loadContacts(tenantId: string) {
    const rows = await this.db
      .selectFrom('contact as p')
      .leftJoin('contact_company as cc', (join) =>
        join.onRef('cc.contact_id', '=', 'p.id').onRef('cc.tenant_id', '=', 'p.tenant_id')
      )
      .leftJoin('company as c', (join) =>
        join.onRef('c.id', '=', 'cc.company_id').onRef('c.tenant_id', '=', 'p.tenant_id')
      )
      .select(['p.id', 'p.first_name', 'p.last_name', 'p.contacts', 'c.name as company_name'])
      .where('p.tenant_id', '=', tenantId)
      .orderBy('p.updated_at', 'desc')
      .limit(300)
      .execute()

    return rows.map((row) => {
      const contacts = (row.contacts ?? {}) as Record<string, unknown>
      const emails = Object.values(contacts)
        .flatMap((value) => (Array.isArray(value) ? value : [value]))
        .filter((value): value is string => typeof value === 'string' && value.includes('@'))
      return {
        id: row.id,
        label: [row.first_name, row.last_name].filter(Boolean).join(' ').trim(),
        emails,
        company_name: row.company_name ?? null,
      }
    })
  }

  private async loadCompanies(tenantId: string) {
    return this.db
      .selectFrom('company')
      .select(['id', 'name'])
      .where('tenant_id', '=', tenantId)
      .orderBy('updated_at', 'desc')
      .limit(300)
      .execute()
  }

  private async loadTopics(tenantId: string): Promise<TopicCandidate[]> {
    const rows = await this.db
      .selectFrom('topic_cohort_pack')
      .select(['topic_key', 'label', 'aliases', 'strategic_priority'])
      .where('tenant_id', '=', tenantId)
      .where('active', '=', true)
      .execute()

    return rows.flatMap((row) => {
      const aliases = Array.isArray(row.aliases)
        ? row.aliases.filter((value): value is string => typeof value === 'string')
        : []
      return [row.label, ...aliases].map((label) => ({
        topic_key: row.topic_key,
        topic_label: label,
        confidence: label === row.label ? 0.88 : 0.78,
        match_source: 'topic_cohort_pack',
        strategic_priority: row.strategic_priority,
        evidence: { topic_label: row.label },
      }))
    })
  }

  private async loadAttendeesByEventIds(
    eventIds: string[]
  ): Promise<Map<string, CalendarPreparedAttendeeRow[]>> {
    const grouped = new Map<string, CalendarPreparedAttendeeRow[]>()
    if (eventIds.length === 0) return grouped
    const rows = (await this.db
      .selectFrom('calendar_attendee')
      .select([
        'id',
        'calendar_event_id',
        'name',
        'email',
        'role',
        'response_status',
        'is_organizer',
        'is_self',
      ])
      .where('calendar_event_id', 'in', eventIds)
      .execute()) as CalendarPreparedAttendeeRow[]
    for (const row of rows) {
      const list = grouped.get(row.calendar_event_id) ?? []
      list.push(row)
      grouped.set(row.calendar_event_id, list)
    }
    return grouped
  }

  private async upsertPreparedBrief(
    row: CalendarPreparedEventRow,
    prepared: CalendarPreparedSemantics,
    meta?: PreparedWriteMeta
  ): Promise<void> {
    const start = eventStartDate(row)
    if (!start) {
      await this.removePreparedBriefForEvent(row.tenant_id, row.user_id, row.id)
      return
    }
    const end = eventEndDate(row)
    const semanticSource = meta?.semantic_source ?? prepared.semantic_source
    const displayPolicy = meta?.display_policy ?? prepared.display_policy
    const expiresAt =
      semanticSource === 'series' || semanticSource === 'subscription_noise'
        ? null
        : new Date(Date.now() + 6 * 60 * 60 * 1000)
    const priorityReasons = {
      semantic: true,
      detail_required: prepared.detail_required,
      detail_reason: prepared.detail_reason,
      semantic_source: semanticSource,
      semantic_inherited: meta?.semantic_inherited ?? prepared.semantic_inherited,
      display_policy: displayPolicy,
      ...(meta?.priority_reasons_extra ?? {}),
    }

    await this.db
      .insertInto('prepared_schedule_brief')
      .values({
        tenant_id: row.tenant_id,
        user_id: row.user_id,
        calendar_event_id: row.id,
        title_display:
          row.visibility === 'private' ? 'Private event' : row.title || 'Untitled event',
        start_at: start,
        end_at: end,
        is_all_day: Boolean(row.is_all_day),
        status: row.status ?? 'confirmed',
        priority_score: Math.round(prepared.importance_score),
        priority_reasons: jsonb(priorityReasons),
        source_provider: row.source_provider,
        source_account_id: row.source_account_id,
        attendee_source_state: prepared.attendee_source_state,
        attendee_count_source: prepared.attendee_count_source,
        attendee_count_inferred: prepared.attendee_count_inferred,
        calendar_intent_type: prepared.calendar_intent_type,
        confirmation_state: prepared.confirmation_state,
        availability_semantics: prepared.availability_semantics,
        semantic_matches: jsonb(prepared.semantic_matches),
        inferred_persons: jsonb(prepared.inferred_persons),
        inferred_companies: jsonb(prepared.inferred_companies),
        inferred_topics: jsonb(prepared.inferred_topics),
        inferred_project_refs: jsonb(prepared.inferred_project_refs),
        preparation_signals: jsonb(prepared.preparation_signals),
        preparation_status: prepared.preparation_status,
        importance_score: prepared.importance_score,
        urgency_score: prepared.urgency_score,
        preparation_score: prepared.preparation_score,
        confidence_score: prepared.confidence_score,
        missing_data_flags: jsonb(prepared.missing_data_flags),
        ambiguity_flags: jsonb(prepared.ambiguity_flags),
        evidence: jsonb(prepared.evidence),
        summary_for_agent: prepared.summary_for_agent,
        agentic_summary: prepared.agentic_summary,
        agentic_reasoning_hints: jsonb(prepared.agentic_reasoning_hints),
        agentic_risk_flags: jsonb(prepared.agentic_risk_flags),
        agentic_required_checks: jsonb(prepared.agentic_required_checks),
        detail_required: prepared.detail_required,
        detail_reason: prepared.detail_reason,
        safe_to_answer_from_overview: prepared.safe_to_answer_from_overview,
        recommended_next_tool_calls: jsonb(prepared.recommended_next_tool_calls),
        series_brief_id: meta?.series_brief_id ?? prepared.series_brief_id,
        series_key: meta?.series_key ?? prepared.series_key,
        semantic_source: semanticSource,
        semantic_inherited: meta?.semantic_inherited ?? prepared.semantic_inherited,
        series_refresh_state: meta?.series_refresh_state ?? prepared.series_refresh_state,
        display_policy: displayPolicy,
        prepared_at: new Date(),
        expires_at: expiresAt,
      })
      .onConflict((oc) =>
        oc.columns(['tenant_id', 'user_id', 'calendar_event_id']).doUpdateSet({
          title_display:
            row.visibility === 'private' ? 'Private event' : row.title || 'Untitled event',
          start_at: start,
          end_at: end,
          is_all_day: Boolean(row.is_all_day),
          status: row.status ?? 'confirmed',
          priority_score: Math.round(prepared.importance_score),
          priority_reasons: jsonb(priorityReasons),
          source_provider: row.source_provider,
          source_account_id: row.source_account_id,
          attendee_source_state: prepared.attendee_source_state,
          attendee_count_source: prepared.attendee_count_source,
          attendee_count_inferred: prepared.attendee_count_inferred,
          calendar_intent_type: prepared.calendar_intent_type,
          confirmation_state: prepared.confirmation_state,
          availability_semantics: prepared.availability_semantics,
          semantic_matches: jsonb(prepared.semantic_matches),
          inferred_persons: jsonb(prepared.inferred_persons),
          inferred_companies: jsonb(prepared.inferred_companies),
          inferred_topics: jsonb(prepared.inferred_topics),
          inferred_project_refs: jsonb(prepared.inferred_project_refs),
          preparation_signals: jsonb(prepared.preparation_signals),
          preparation_status: prepared.preparation_status,
          importance_score: prepared.importance_score,
          urgency_score: prepared.urgency_score,
          preparation_score: prepared.preparation_score,
          confidence_score: prepared.confidence_score,
          missing_data_flags: jsonb(prepared.missing_data_flags),
          ambiguity_flags: jsonb(prepared.ambiguity_flags),
          evidence: jsonb(prepared.evidence),
          summary_for_agent: prepared.summary_for_agent,
          agentic_summary: prepared.agentic_summary,
          agentic_reasoning_hints: jsonb(prepared.agentic_reasoning_hints),
          agentic_risk_flags: jsonb(prepared.agentic_risk_flags),
          agentic_required_checks: jsonb(prepared.agentic_required_checks),
          detail_required: prepared.detail_required,
          detail_reason: prepared.detail_reason,
          safe_to_answer_from_overview: prepared.safe_to_answer_from_overview,
          recommended_next_tool_calls: jsonb(prepared.recommended_next_tool_calls),
          series_brief_id: meta?.series_brief_id ?? prepared.series_brief_id,
          series_key: meta?.series_key ?? prepared.series_key,
          semantic_source: semanticSource,
          semantic_inherited: meta?.semantic_inherited ?? prepared.semantic_inherited,
          series_refresh_state: meta?.series_refresh_state ?? prepared.series_refresh_state,
          display_policy: displayPolicy,
          prepared_at: new Date(),
          expires_at: expiresAt,
          updated_at: new Date(),
        })
      )
      .execute()

    await this.replaceSourceLinks(row, prepared)
  }

  private async replaceSourceLinks(
    row: CalendarPreparedEventRow,
    prepared: CalendarPreparedSemantics
  ): Promise<void> {
    await Promise.all([
      this.db
        .deleteFrom('source_entity_link')
        .where('tenant_id', '=', row.tenant_id)
        .where('source_type', '=', 'calendar_event')
        .where('source_id', '=', row.id)
        .execute(),
      this.db
        .deleteFrom('source_topic_link')
        .where('tenant_id', '=', row.tenant_id)
        .where('source_type', '=', 'calendar_event')
        .where('source_id', '=', row.id)
        .execute(),
    ])

    if (prepared.linked_entities.length) {
      await this.db
        .insertInto('source_entity_link')
        .values(
          prepared.linked_entities.map((entity) => ({
            id: crypto.randomUUID(),
            tenant_id: row.tenant_id,
            source_type: 'calendar_event',
            source_id: row.id,
            entity_type: entity.entity_type,
            entity_id: entity.entity_id,
            label: entity.label,
            match_source: entity.match_source,
            confidence: entity.confidence,
            evidence: jsonb(entity.evidence),
          }))
        )
        .execute()
    }

    if (prepared.linked_topics.length) {
      await this.db
        .insertInto('source_topic_link')
        .values(
          prepared.linked_topics.map((topic) => ({
            id: crypto.randomUUID(),
            tenant_id: row.tenant_id,
            source_type: 'calendar_event',
            source_id: row.id,
            topic_key: topic.topic_key,
            topic_label: topic.topic_label,
            confidence: topic.confidence,
            match_source: topic.match_source,
            evidence: jsonb(topic.evidence),
          }))
        )
        .execute()
    }

    if (prepared.semantic_inherited) return

    for (const match of prepared.semantic_matches) {
      await this.db
        .insertInto('semantic_interpretation_log')
        .values({
          id: crypto.randomUUID(),
          tenant_id: row.tenant_id,
          user_id: row.user_id,
          source_type: 'calendar_event',
          source_id: row.id,
          term: String(match.term ?? ''),
          semantic_type: String(match.semantic_type ?? 'unknown'),
          interpreted_as: String(match.interpreted_as ?? ''),
          confidence: Number(match.confidence ?? 0),
          evidence: jsonb((match.evidence as Record<string, unknown>) ?? {}),
          model_or_method: 'calendar_prepared_semantics_v1',
        })
        .execute()
    }
  }
}

export const calendarPreparedSemanticsService = new CalendarPreparedSemanticsService()
