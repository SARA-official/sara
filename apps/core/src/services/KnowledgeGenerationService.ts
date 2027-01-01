import { createHash } from 'crypto'
import OpenAI from 'openai'
import {
  rethrowAIBudgetExceededError,
  unwrapAIBudgetExceededError,
} from '../ai-runtime/usage/budget'
import { type Kysely } from 'kysely'
import { sql } from 'kysely'
import { directCallThinkingParams } from '../ai-runtime/capabilities/thinkingControl'
import { persistentAIWorkloadResolver } from '../ai-runtime/workloads'
import { getDatabase, type Database } from '../config/database'
import { contactService } from './PersonService'
import {
  KnowledgeRecordService,
  type KnowledgeEvidenceInput,
  type KnowledgeLinkInput,
} from './KnowledgeRecordService'
import { getKnowledgeEmbeddingService } from './KnowledgeEmbeddingService'
import {
  CONTACT_MAIL_CONTENT_SCOPE_AGGREGATES_ONLY,
  CONTACT_MAIL_CONTENT_SCOPE_METADATA_KEY,
  knowledgeCalendarEventSql,
  isMailDerivedAsset,
  isMailKnowledgeEntityType,
} from './KnowledgeMailScope'
import { normalizeAIModelCandidate } from './AIModelRuntimeResolver'
import {
  TenantEffectiveAISettingsResolver,
  type EffectiveTenantAIRuntimeSettings,
} from './TenantEffectiveAISettingsResolver'
import { createProtectedProviderFetch } from './TenantProviderTransport'
import { connectorContactAiVisibilityPredicate } from '../connectors/ConnectorSourceAuthorization'
import { ownServerThinkingOff } from './ModelCapabilityService'

export type SupportedKnowledgeEntityType =
  | 'contact'
  | 'external_contact'
  | 'company'
  | 'hat'
  | 'initiative'
  | 'task'
  | 'calendar_event'
  | 'note'
  | 'asset'
  | 'email_message'
  | 'email_thread'
  | 'communication_cohort'
  | 'communication_workstream'
  | 'knowledge_fragment'

export const KNOWLEDGE_GENERATION_PROMPT_VERSION = 'knowledge.v1'
export const KNOWLEDGE_SOURCE_FINGERPRINT_VERSION = 'knowledge-source.v1'
export const KNOWLEDGE_GENERATION_SYSTEM_PROMPT =
  'Generate a structured knowledge artifact from the provided canonical source context. Return strict JSON only with keys: title, summary_short, summary_long, status_text, facts, decisions, action_items, risks, opportunities, confidence_score. Keep it concise, factual, and traceable. Do not invent unavailable facts.'
export const CONTACT_GENERAL_PROMPT_VERSION = 'contact-general.v25'
export const CONTACT_LATEST_STATUS_PROMPT_VERSION = 'contact-status.v20'
export const CONTACT_GENERAL_SYSTEM_PROMPT =
  'Write a general contact rollup from the supplied evidence. Keep the useful structure of a strong operator memory note, but avoid overclaiming. Do not use phrases like key contact, significant contact, central, major, or similar unless directly proven. Use confirmed company links first, then high-confidence inferred organization affiliation only when supported by business-domain email plus repeated named workstreams or threads. Free email providers must not materially strengthen affiliation. Prefer named recurring contexts, active topics, and open loops over counts. The output should read like a calm, practical human memory note. Return strict JSON only with keys: title, summary_short, summary_long, status_text, facts, decisions, action_items, risks, opportunities, confidence_score.'
export const CONTACT_LATEST_STATUS_SYSTEM_PROMPT =
  'Write a latest-status brief from the supplied evidence. Focus on current active topics, open loops, and who is waiting on whom. Use the strongest organization affiliation if well supported, but avoid hype, counts in the prose, and vague filler. Prefer a calm operator handover style: what is active, what needs attention, and what is waiting externally. Return strict JSON only with keys: title, summary_short, summary_long, status_text, facts, decisions, action_items, risks, opportunities, confidence_score.'
export type ContactKnowledgeVariant = 'general' | 'latest_status'
export type ContactSourceGroupKey =
  | 'direct_contact_identity'
  | 'confirmed_company_links'
  | 'inferred_affiliation_hints'
  | 'direct_multi_message_threads'
  | 'one_off_emails'
  | 'direct_workstreams'
  | 'direct_recent_interactions'
  | 'cohorts'
  | 'graph_edges'
  | 'linked_tasks'
  | 'linked_notes'
  | 'linked_calendar_events'
export type ContactSourceGroupTier = 'primary' | 'supporting' | 'weak' | 'off'

export interface KnowledgePromptOverride {
  version: string
  systemPrompt: string
}

export interface ContactRecipeItemOverride {
  include?: boolean
  tier?: ContactSourceGroupTier
}

export interface ContactSourceRuleConfig {
  recencyDays?: number | null
  minSignalStrength?: number | null
  includeIndirect?: boolean
  includeLowSignalOneOffEmails?: boolean
  minConversationMessages?: number | null
  oneOffHighSignalThreshold?: number | null
  workstreamMergeStrictness?: 'strict' | 'balanced' | 'aggressive'
  cohortMinSharedThreads?: number | null
  graphMinStrength?: number | null
}

export interface ContactSourceConfig {
  sourceGroups?: Partial<Record<ContactSourceGroupKey, ContactSourceGroupTier>>
  contextCaps?: Partial<Record<ContactSourceGroupKey, number>>
  itemOverrides?: Record<string, ContactRecipeItemOverride>
  rules?: ContactSourceRuleConfig
  recipeId?: string | null
  recipeName?: string | null
}

export interface ContactRecipeConfig {
  recipeType: ContactKnowledgeVariant
  sourceGroups?: Partial<Record<ContactSourceGroupKey, ContactSourceGroupTier>>
  contextCaps?: Partial<Record<ContactSourceGroupKey, number>>
  itemOverrides?: Record<string, ContactRecipeItemOverride>
  selectedModel?: string | null
  promptOverride?: KnowledgePromptOverride | null
  recipeId?: string | null
  recipeName?: string | null
  sourceConfig?: ContactSourceConfig | null
}

interface EntitySourceContext {
  recordType: string
  generationMode: 'auto' | 'signal_gated' | 'manual' | 'curated'
  title: string | null
  statusText: string | null
  rawText: string
  language: string | null
  importanceScore?: number | null
  signalStrength?: number | null
  confidenceScore?: number | null
  links: KnowledgeLinkInput[]
  evidence: KnowledgeEvidenceInput[]
  metadata?: Record<string, unknown>
  timeRangeStart?: Date | null
  timeRangeEnd?: Date | null
}

interface StructuredArtifact {
  title?: string | null
  summaryShort: string
  summaryLong: string
  statusText?: string | null
  facts: unknown[]
  decisions: unknown[]
  actionItems: unknown[]
  risks: unknown[]
  opportunities: unknown[]
  confidenceScore?: number | null
}

interface ContactKnowledgeInputs {
  contact: Record<string, any>
  companies: Array<{ company_id: string; company_name: string; role_title: string | null }>
  communication: Awaited<ReturnType<typeof contactService.getContactCommunicationIntelligence>>
  tasks: Array<{
    id: string
    title: string
    description: string | null
    status: string
    priority: string
    due_date: Date | null
    initiative_id: string | null
    hat_id: string
    updated_at: Date
  }>
  notes: Array<{
    id: string
    title: string
    preview_text: string | null
    updated_at: Date
  }>
  calendarEvents: Array<{
    id: string
    title: string | null
    description: string | null
    start_time: Date | null
    end_time: Date | null
    status: string | null
    source: 'direct' | 'attendee'
  }>
  displayName: string
  primaryEmail: string | null
  knownEmails: string[]
  topThreads: Array<any>
  oneOffThreads: Array<any>
  topWorkstreams: Array<any>
  topCohorts: Array<any>
  topGraphEdges: Array<any>
  recentInteractions: Array<any>
  communicationStats: Record<string, any> | null
  companyNames: string[]
  inferredCompanyNames: string[]
  highConfidenceAffiliations: string[]
  primaryCompanyName: string | null
  recurringContexts: string[]
  activeTopics: string[]
  openLoopTopics: string[]
}

interface KnowledgeTimeContext {
  currentTimeUtc: string
  currentTimeLocal: string
  timezone: string
  todayDateLocal: string
}

interface SourceTimeContext {
  latestSourceTimestamp: string | null
  timeWindowStart: string | null
  timeWindowEnd: string | null
}

function safeJsonParse<T>(raw: string): T | null {
  try {
    return JSON.parse(raw) as T
  } catch {
    return null
  }
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

export function buildContactLabItemKey(
  groupKey: ContactSourceGroupKey,
  row: Record<string, any>
): string {
  const identity =
    row?.id ||
    row?.company_id ||
    row?.node_id ||
    row?.email ||
    row?.label ||
    row?.title ||
    row?.subject ||
    row?.name ||
    JSON.stringify(row)
  return `${groupKey}:${sha256(JSON.stringify(identity)).slice(0, 16)}`
}

function asObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  return {}
}

function truncate(value: string, max = 240): string {
  const normalized = value.replace(/\s+/g, ' ').trim()
  if (normalized.length <= max) return normalized
  return `${normalized.slice(0, max - 1).trim()}…`
}

function lines(...values: Array<string | null | undefined>): string {
  return values
    .flatMap((value) => (value ? [value] : []))
    .map((value) => value.trim())
    .filter(Boolean)
    .join('\n')
}

function joinList(values: Array<string | null | undefined>, max = 8): string[] {
  return values
    .map((value) => value?.trim() || '')
    .filter(Boolean)
    .slice(0, max)
}

function dedupeNormalized(values: Array<string | null | undefined>, max = 12): string[] {
  const seen = new Set<string>()
  const results: string[] = []
  for (const value of values) {
    const normalized = (value || '').replace(/\s+/g, ' ').trim()
    if (!normalized) continue
    const key = normalized.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    results.push(normalized)
    if (results.length >= max) break
  }
  return results
}

type ContactCommunicationIntelligence = NonNullable<
  Awaited<ReturnType<typeof contactService.getContactCommunicationIntelligence>>
>

/**
 * Contact knowledge is tenant-wide (`ai_knowledge_record` has no owner), while the mail behind a
 * contact's communication intelligence belongs to the mailbox's user (issue 1298). A contact record
 * may therefore carry only what a CRM legitimately shows every member: the last email contact date,
 * message and thread counts, and the direction mix. Subjects, snippets, bodies, thread and
 * workstream titles, cohort topics, AI summaries and the correspondents graph are dropped here, at
 * the source, so nothing downstream (rollup, latest status, lab inputs) can quote them.
 *
 * Follow-up, not built: per-viewer rich rollups computed from the viewer's own mailboxes at read
 * time.
 */
function withMailAggregatesOnly(
  communication: ContactCommunicationIntelligence | null
): ContactCommunicationIntelligence | null {
  if (!communication) return null
  return {
    ...communication,
    stats: contactMailAggregateStats(
      communication.stats,
      lastEmailContactAt(communication)
    ) as ContactCommunicationIntelligence['stats'],
    recent_interactions: [],
    threads: [],
    workstreams: [],
    cohorts: [],
    graph_edges: [],
  }
}

/** The latest email contact among the fetched interactions and threads, before their content goes. */
function lastEmailContactAt(communication: ContactCommunicationIntelligence | null): string | null {
  if (!communication) return null
  return buildSourceTimeContext([
    ...communication.recent_interactions.map((interaction) => interaction.timestamp),
    ...communication.threads.map((thread) => thread.last_message_at),
  ]).latestSourceTimestamp
}

const CONTACT_MAIL_AGGREGATE_STAT_KEYS = [
  'emails_from_contact',
  'emails_to_contact',
  'conversation_threads',
  'one_off_threads',
  'all_threads',
  'workstreams',
  'cohorts',
  'graph_edges',
] as const

/** Only numeric counts and the last-contact timestamp survive into a contact record. */
function contactMailAggregateStats(
  stats: Record<string, unknown> | null | undefined,
  lastContactAt?: string | null
): Record<string, number | string | null> | null {
  if (!stats || typeof stats !== 'object') return null
  const result: Record<string, number | string | null> = {}
  for (const key of CONTACT_MAIL_AGGREGATE_STAT_KEYS) {
    const value = Number(stats[key])
    result[key] = Number.isFinite(value) ? value : 0
  }
  const last = lastContactAt ?? stats.last_email_contact_at
  const parsed = typeof last === 'string' ? new Date(last) : null
  result.last_email_contact_at =
    parsed && !Number.isNaN(parsed.getTime()) ? parsed.toISOString() : null
  return result
}

function describeContactMailAggregates(stats: Record<string, any> | null): string | null {
  if (!stats) return null
  return lines(
    'Email activity (counts only):',
    `- emails from contact: ${stats.emails_from_contact ?? 0}`,
    `- emails to contact: ${stats.emails_to_contact ?? 0}`,
    `- conversation threads: ${stats.conversation_threads ?? 0}`,
    `- one-off threads: ${stats.one_off_threads ?? 0}`,
    `- last email contact: ${stats.last_email_contact_at || 'n/a'}`
  )
}

function calendarEventsFromRows(
  rows: Array<{
    id: string
    title: string | null
    description: string | null
    start_time: Date | null
    end_time: Date | null
    status: string | null
    source: 'direct' | 'attendee'
  }>
): Array<{
  id: string
  title: string | null
  description: string | null
  start_time: Date | null
  end_time: Date | null
  status: string | null
  source: 'direct' | 'attendee'
}> {
  const seen = new Set<string>()
  const results: Array<{
    id: string
    title: string | null
    description: string | null
    start_time: Date | null
    end_time: Date | null
    status: string | null
    source: 'direct' | 'attendee'
  }> = []
  for (const row of rows) {
    if (!row?.id || seen.has(row.id)) continue
    seen.add(row.id)
    results.push(row)
  }
  return results
}

function sanitizeContactContextLabel(value: string | null | undefined): string | undefined {
  if (!value) return undefined
  let next = value
    .replace(/^(aw|wg|re|fw|fwd)\s*:\s*/i, '')
    .replace(/\(\+\s*[\d.,]+\s*(mio\.)?\s*€?\s*ebit[-\s]?potenzial\)/gi, '')
    .replace(/[-–]\s*kd\.?nr\.?-?\d+/gi, '')
    .replace(/kd\.?nr\.?-?\d+/gi, '')
    .replace(/\s+/g, ' ')
    .trim()

  next = next.replace(/\s+[|/-]\s*$/g, '').trim()
  if (!next) return undefined
  return next
}

function normalizeText(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

function resolveLocalTimezone(): string {
  return process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
}

function buildKnowledgeTimeContext(now = new Date()): KnowledgeTimeContext {
  const timezone = resolveLocalTimezone()
  const currentTimeLocal = new Intl.DateTimeFormat('sv-SE', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
    .format(now)
    .replace(' ', 'T')
  const todayDateLocal = new Intl.DateTimeFormat('sv-SE', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now)

  return {
    currentTimeUtc: now.toISOString(),
    currentTimeLocal,
    timezone,
    todayDateLocal,
  }
}

function buildSourceTimeContext(
  values: Array<Date | string | null | undefined>
): SourceTimeContext {
  const timestamps = values
    .map((value) => {
      if (!value) return null
      const parsed = value instanceof Date ? value : new Date(value)
      return Number.isNaN(parsed.getTime()) ? null : parsed
    })
    .filter((value): value is Date => Boolean(value))
    .sort((a, b) => a.getTime() - b.getTime())

  return {
    latestSourceTimestamp: timestamps[timestamps.length - 1]?.toISOString() || null,
    timeWindowStart: timestamps[0]?.toISOString() || null,
    timeWindowEnd: timestamps[timestamps.length - 1]?.toISOString() || null,
  }
}

type KnowledgeRuntimeSettings = EffectiveTenantAIRuntimeSettings

interface KnowledgeGenerationRuntimeAuth {
  apiKey: string
  baseURL?: string
  credentialId: string | null
  providerType: string
  providerName: string
  model: string
}

export class KnowledgeGenerationService {
  private readonly db: Kysely<Database>
  private readonly recordService: KnowledgeRecordService
  private readonly embeddingService = getKnowledgeEmbeddingService()
  private readonly settingsResolver: TenantEffectiveAISettingsResolver

  constructor(db?: Kysely<Database>, settingsResolver?: TenantEffectiveAISettingsResolver) {
    this.db = db ?? getDatabase()
    this.recordService = new KnowledgeRecordService(this.db)
    this.settingsResolver =
      settingsResolver ?? TenantEffectiveAISettingsResolver.forDatabase(this.db)
  }

  async refreshEntity(input: {
    tenantId: string
    entityType: SupportedKnowledgeEntityType
    entityId: string
    userId?: string | null
    generationMode?: 'auto' | 'signal_gated' | 'manual' | 'curated'
    embeddingMode?: 'inline' | 'defer' | 'skip'
  }) {
    if (input.entityType === 'contact') {
      if (!(await this.isContactAiSourceVisible(input.tenantId, input.entityId))) return null
      const results = await this.refreshContactKnowledgeVariants({
        tenantId: input.tenantId,
        contactId: input.entityId,
        userId: input.userId,
        embeddingMode: input.embeddingMode,
      })
      return results.general || results.latest_status || null
    }

    if (await this.isMailKnowledgeSource(input.tenantId, input.entityType, input.entityId)) {
      // Mail stays out of tenant-wide knowledge (issue 1298). A record produced before the fix
      // stops being current; the flip sets is_current=false and invalidated_at, keeps the row, and
      // is reversible by clearing both.
      await this.recordService.invalidateByPrimaryEntity(
        input.tenantId,
        input.entityType,
        input.entityId
      )
      return null
    }

    const context = await this.collectEntityContext(input)
    if (!context) return null

    return this.refreshFromContext({
      tenantId: input.tenantId,
      primaryEntityType: input.entityType,
      primaryEntityId: input.entityId,
      context,
      userId: input.userId,
      generationMode: input.generationMode,
      embeddingMode: input.embeddingMode,
    })
  }

  async previewContactKnowledgeVariant(input: {
    tenantId: string
    contactId: string
    userId?: string | null
    variant: ContactKnowledgeVariant
    promptOverride?: KnowledgePromptOverride
    recipeConfig?: ContactRecipeConfig
  }) {
    if (!(await this.isContactAiSourceVisible(input.tenantId, input.contactId))) return null
    const context = await this.collectContactContextVariant(
      input.tenantId,
      input.contactId,
      input.variant,
      input.recipeConfig,
      input.userId
    )
    if (!context) return null

    const runtimeSettings = await this.resolveKnowledgeRuntimeSettings(input.tenantId)

    // A recipe may name its own model; without one the stored `knowledge.generation` setting decides.
    const recipeModel = normalizeAIModelCandidate(input.recipeConfig?.selectedModel)
    const generationAuth =
      input.userId && runtimeSettings?.knowledgeGenerationEnabled
        ? await this.resolveKnowledgeGenerationAuth(input.userId, input.tenantId, recipeModel)
        : null
    const generationModelName = generationAuth?.model ?? recipeModel

    const sourceHash = sha256(
      JSON.stringify({
        entityType: 'contact',
        entityId: input.contactId,
        rawText: context.rawText,
        metadata: context.metadata || {},
      })
    )
    const effectivePromptOverride =
      input.promptOverride || this.getDefaultPromptOverrideForContext(context, input.variant)
    const artifact = await this.buildArtifact({
      tenantId: input.tenantId,
      userId: input.userId || null,
      sourceHash,
      context,
      selectedModel: generationModelName,
      generationAuth,
      runtimeSettings,
      promptOverride: effectivePromptOverride,
      contactId: input.contactId,
    })
    if (!artifact) return null

    return {
      context,
      artifact,
      sourceHash,
      generationModelProvider: generationAuth?.providerName || null,
      generationModelName,
      generationModelVersion: generationModelName,
      generationPromptVersion:
        effectivePromptOverride?.version || KNOWLEDGE_GENERATION_PROMPT_VERSION,
    }
  }

  async refreshContactKnowledgeVariant(input: {
    tenantId: string
    contactId: string
    userId?: string | null
    variant: ContactKnowledgeVariant
    embeddingMode?: 'inline' | 'defer' | 'skip'
    promptOverride?: KnowledgePromptOverride
    recipeConfig?: ContactRecipeConfig
  }) {
    if (!(await this.isContactAiSourceVisible(input.tenantId, input.contactId))) return null
    const effectiveRecipeConfig =
      input.recipeConfig ||
      (await this.getActiveContactRecipeConfig(input.tenantId, input.variant, input.userId || null))
    const context = await this.collectContactContextVariant(
      input.tenantId,
      input.contactId,
      input.variant,
      effectiveRecipeConfig || undefined,
      input.userId
    )
    if (!context) return null

    return this.refreshFromContext({
      tenantId: input.tenantId,
      primaryEntityType: 'contact',
      primaryEntityId: input.contactId,
      context,
      userId: input.userId,
      embeddingMode: input.embeddingMode,
      promptOverride: input.promptOverride || effectiveRecipeConfig?.promptOverride || undefined,
      selectedModelOverride: effectiveRecipeConfig?.selectedModel || null,
    })
  }

  async refreshContactKnowledgeVariants(input: {
    tenantId: string
    contactId: string
    userId?: string | null
    variants?: ContactKnowledgeVariant[]
    embeddingMode?: 'inline' | 'defer' | 'skip'
  }) {
    const variants = input.variants || ['general', 'latest_status']
    const results: Record<
      string,
      Awaited<ReturnType<KnowledgeGenerationService['refreshContactKnowledgeVariant']>>
    > = {}
    for (const variant of variants) {
      results[variant] = await this.refreshContactKnowledgeVariant({
        tenantId: input.tenantId,
        contactId: input.contactId,
        userId: input.userId,
        variant,
        embeddingMode: input.embeddingMode,
      })
    }
    return results
  }

  getDefaultContactRecipeConfig(variant: ContactKnowledgeVariant): ContactRecipeConfig {
    return {
      recipeType: variant,
      sourceGroups: {
        direct_contact_identity: variant === 'general' ? 'primary' : 'supporting',
        confirmed_company_links: variant === 'general' ? 'primary' : 'supporting',
        inferred_affiliation_hints: variant === 'general' ? 'supporting' : 'weak',
        direct_multi_message_threads: 'primary',
        one_off_emails: variant === 'general' ? 'weak' : 'supporting',
        direct_workstreams: 'primary',
        direct_recent_interactions: variant === 'general' ? 'supporting' : 'primary',
        cohorts: 'weak',
        graph_edges: 'weak',
        linked_tasks: variant === 'general' ? 'supporting' : 'primary',
        linked_notes: 'supporting',
        linked_calendar_events: variant === 'general' ? 'supporting' : 'primary',
      },
      contextCaps: {
        direct_multi_message_threads: 5,
        one_off_emails: 3,
        direct_workstreams: 5,
        direct_recent_interactions: 5,
        cohorts: 3,
        graph_edges: 5,
        linked_tasks: 5,
        linked_notes: 5,
        linked_calendar_events: 5,
      },
      selectedModel: null,
      promptOverride: this.getDefaultPromptOverrideForVariant(variant),
    }
  }

  getDefaultContactSourceConfig(): ContactSourceConfig {
    return {
      sourceGroups: {
        direct_contact_identity: 'primary',
        confirmed_company_links: 'primary',
        inferred_affiliation_hints: 'supporting',
        direct_multi_message_threads: 'primary',
        one_off_emails: 'supporting',
        direct_workstreams: 'primary',
        direct_recent_interactions: 'primary',
        cohorts: 'weak',
        graph_edges: 'weak',
        linked_tasks: 'supporting',
        linked_notes: 'supporting',
        linked_calendar_events: 'supporting',
      },
      contextCaps: {
        direct_multi_message_threads: 5,
        one_off_emails: 5,
        direct_workstreams: 5,
        direct_recent_interactions: 5,
        cohorts: 3,
        graph_edges: 5,
        linked_tasks: 5,
        linked_notes: 5,
        linked_calendar_events: 5,
      },
      itemOverrides: {},
      rules: {
        recencyDays: null,
        minSignalStrength: null,
        includeIndirect: true,
        includeLowSignalOneOffEmails: true,
        minConversationMessages: 2,
        oneOffHighSignalThreshold: 70,
        workstreamMergeStrictness: 'balanced',
        cohortMinSharedThreads: 1,
        graphMinStrength: 25,
      },
    }
  }

  async getContactKnowledgeInputsForLab(tenantId: string, contactId: string) {
    return this.collectContactKnowledgeInputs(tenantId, contactId)
  }

  applyContactSourceConfigForLab(
    inputs: ContactKnowledgeInputs,
    sourceConfig?: ContactSourceConfig | null
  ): ContactKnowledgeInputs {
    return this.applyContactSourceConfigToInputs(
      inputs,
      sourceConfig || this.getDefaultContactSourceConfig()
    )
  }

  private async refreshFromContext(input: {
    tenantId: string
    primaryEntityType: SupportedKnowledgeEntityType
    primaryEntityId: string
    context: EntitySourceContext
    userId?: string | null
    generationMode?: 'auto' | 'signal_gated' | 'manual' | 'curated'
    embeddingMode?: 'inline' | 'defer' | 'skip'
    promptOverride?: KnowledgePromptOverride
    selectedModelOverride?: string | null
  }) {
    if (
      input.primaryEntityType === 'contact' &&
      !(await this.isContactAiSourceVisible(input.tenantId, input.primaryEntityId))
    ) {
      return null
    }

    const runtimeSettings = await this.resolveKnowledgeRuntimeSettings(input.tenantId)

    // A recipe may name its own model; without one the stored `knowledge.generation` setting decides.
    const recipeModel = normalizeAIModelCandidate(input.selectedModelOverride)
    const generationAuth =
      input.userId && runtimeSettings?.knowledgeGenerationEnabled
        ? await this.resolveKnowledgeGenerationAuth(input.userId, input.tenantId, recipeModel)
        : null
    const generationModelName = generationAuth?.model ?? recipeModel

    const generationModelProvider = generationAuth?.providerName || null
    const generationModelVersion = generationModelName
    const effectivePromptOverride =
      input.promptOverride || this.getDefaultPromptOverrideForContext(input.context)
    const generationPromptVersion =
      effectivePromptOverride?.version || KNOWLEDGE_GENERATION_PROMPT_VERSION
    const sourceHash = sha256(
      JSON.stringify({
        entityType: input.primaryEntityType,
        entityId: input.primaryEntityId,
        rawText: input.context.rawText,
        metadata: input.context.metadata || {},
      })
    )
    const linksHash = sha256(JSON.stringify(input.context.links || []))
    const evidenceHash = sha256(JSON.stringify(input.context.evidence || []))

    const currentRecord = await this.recordService.getCurrentPrimaryRecord(
      input.tenantId,
      input.context.recordType,
      input.primaryEntityType,
      input.primaryEntityId
    )
    const currentMetadata = asObject(currentRecord?.metadata_json)
    const currentIsFresh =
      !currentRecord?.stale_after || new Date(currentRecord.stale_after).getTime() >= Date.now()
    const currentMatchesSource =
      Boolean(currentRecord) &&
      currentRecord?.source_hash === sourceHash &&
      currentRecord?.generation_prompt_version === generationPromptVersion &&
      currentMetadata.source_fingerprint_version === KNOWLEDGE_SOURCE_FINGERPRINT_VERSION &&
      currentMetadata.links_hash === linksHash &&
      currentMetadata.evidence_hash === evidenceHash &&
      (currentRecord?.generation_model_provider || null) === generationModelProvider &&
      (currentRecord?.generation_model_name || null) === generationModelName &&
      (currentRecord?.generation_model_version || null) === generationModelVersion

    if (currentRecord && currentMatchesSource && currentIsFresh) {
      const embeddingMode = input.embeddingMode ?? 'inline'
      if (
        embeddingMode === 'inline' &&
        input.userId &&
        (runtimeSettings?.knowledgeEmbeddingsEnabled ?? true) &&
        this.shouldGenerateEmbedding(input.primaryEntityType, input.context)
      ) {
        await this.embeddingService.generateAndStoreForRecord({
          tenantId: input.tenantId,
          userId: input.userId,
          knowledgeRecordId: currentRecord.id,
          textProjection: lines(
            currentRecord.title,
            currentRecord.summary_short,
            currentRecord.summary_long
          ),
          language: input.context.language,
          purpose: 'retrieval',
        })
      }

      return currentRecord
    }

    const artifact = await this.buildArtifact({
      tenantId: input.tenantId,
      userId: input.userId || null,
      sourceHash,
      context: input.context,
      selectedModel: generationModelName,
      generationAuth,
      runtimeSettings,
      promptOverride: effectivePromptOverride,
      contactId: input.primaryEntityType === 'contact' ? input.primaryEntityId : null,
    })
    if (!artifact) return null

    const record = await this.recordService.createOrReplaceCurrent({
      sourceHash,
      record: {
        tenantId: input.tenantId,
        recordType: input.context.recordType,
        generationMode: input.generationMode || input.context.generationMode,
        primaryEntityType: input.primaryEntityType,
        primaryEntityId: input.primaryEntityId,
        title: artifact.title || input.context.title,
        summaryShort: artifact.summaryShort,
        summaryLong: artifact.summaryLong,
        statusText: artifact.statusText ?? input.context.statusText,
        facts: artifact.facts,
        decisions: artifact.decisions,
        actionItems: artifact.actionItems,
        risks: artifact.risks,
        opportunities: artifact.opportunities,
        metadata: {
          ...(input.context.metadata || {}),
          source_entity_type: input.primaryEntityType,
          source_entity_id: input.primaryEntityId,
          generation_strategy: input.userId ? 'ai_or_deterministic' : 'deterministic_only',
          source_fingerprint_version: KNOWLEDGE_SOURCE_FINGERPRINT_VERSION,
          links_hash: linksHash,
          evidence_hash: evidenceHash,
        },
        timeRangeStart: input.context.timeRangeStart,
        timeRangeEnd: input.context.timeRangeEnd,
        language: input.context.language,
        signalStrength: input.context.signalStrength ?? null,
        confidenceScore: artifact.confidenceScore ?? input.context.confidenceScore ?? null,
        freshnessScore: 0.75,
        importanceScore: input.context.importanceScore ?? null,
        sourceCount: input.context.evidence.length,
        generationModelProvider,
        generationModelName,
        generationModelVersion,
        generationPromptVersion,
      },
      links: input.context.links,
      evidence: input.context.evidence,
    })

    const embeddingMode = input.embeddingMode ?? 'inline'
    if (
      embeddingMode === 'inline' &&
      input.userId &&
      (runtimeSettings?.knowledgeEmbeddingsEnabled ?? true) &&
      this.shouldGenerateEmbedding(input.primaryEntityType, input.context)
    ) {
      await this.embeddingService.generateAndStoreForRecord({
        tenantId: input.tenantId,
        userId: input.userId,
        knowledgeRecordId: record.id,
        textProjection: lines(record.title, record.summary_short, record.summary_long),
        language: input.context.language,
        purpose: 'retrieval',
      })
    }

    return record
  }

  private async isContactAiSourceVisible(tenantId: string, contactId: string): Promise<boolean> {
    const row = await this.db
      .selectFrom('contact as contact_source')
      .select(
        connectorContactAiVisibilityPredicate({
          tenantIdColumn: 'contact_source.tenant_id',
          contactIdColumn: 'contact_source.id',
        }).as('connector_source_ai_visible')
      )
      .where('contact_source.tenant_id', '=', tenantId)
      .where('contact_source.id', '=', contactId)
      .where(sql<boolean>`${sql.ref('contact_source.deleted_at')} IS NULL`)
      .executeTakeFirst()

    return row?.connector_source_ai_visible === true
  }

  private contactIdForContext(context: EntitySourceContext): string | null {
    if (!context.recordType.startsWith('contact_')) return null
    const primaryLink = context.links.find(
      (link) =>
        link.entityType === 'contact' &&
        (link.isPrimary === true || link.relationType === 'primary_scope')
    )
    if (primaryLink?.entityId) return primaryLink.entityId
    return (
      context.evidence.find(
        (evidence) => evidence.sourceEntityType === 'contact' && evidence.evidenceRole === 'primary'
      )?.sourceEntityId ?? null
    )
  }

  private async buildArtifact(input: {
    tenantId: string
    userId: string | null
    sourceHash: string
    context: EntitySourceContext
    selectedModel: string | null
    generationAuth: KnowledgeGenerationRuntimeAuth | null
    runtimeSettings: KnowledgeRuntimeSettings
    promptOverride?: KnowledgePromptOverride | null
    contactId?: string | null
  }): Promise<StructuredArtifact | null> {
    const contactId = input.contactId || this.contactIdForContext(input.context)
    if (input.context.recordType.startsWith('contact_') && !contactId) return null
    if (contactId && !(await this.isContactAiSourceVisible(input.tenantId, contactId))) return null

    const deterministic = this.buildDeterministicArtifact(input.context)
    if (!input.userId) return deterministic

    const runtimeSettings = input.runtimeSettings
    if (!runtimeSettings.knowledgeGenerationEnabled) return deterministic

    if (!input.selectedModel) {
      throw new Error(
        'Knowledge generation has no usable model. Choose one under Automations (/automations?process=knowledge.generation).'
      )
    }
    if (!input.generationAuth) {
      throw new Error(
        `Knowledge generation cannot use model "${input.selectedModel}". Add or activate a matching API key for that provider in Settings > Integrations.`
      )
    }
    if (input.generationAuth.providerType !== 'openai') {
      throw new Error(
        `Knowledge generation model "${input.selectedModel}" resolves to provider "${input.generationAuth.providerName}", which is not supported by the current knowledge-generation runtime yet.`
      )
    }

    try {
      const client = new OpenAI({
        apiKey: input.generationAuth.apiKey,
        baseURL: input.generationAuth.baseURL,
        maxRetries: 0,
        fetch: createProtectedProviderFetch({
          tenantId: input.tenantId,
          timeoutMs: 120_000,
          ...(contactId ? { recheckSource: async () => {
            if (!(await this.isContactAiSourceVisible(input.tenantId, contactId))) throw new Error('KNOWLEDGE_SOURCE_WITHDRAWN')
          } } : {}),
          accounting: {
            actorUserId: input.userId,
            servicePrincipal: 'knowledge-generation',
            workload: 'knowledge.generation',
            runtimeKey: 'knowledge.generation',
            lane: 'knowledge-generation',
            provider: input.generationAuth.providerName,
            model: input.selectedModel,
            credentialId: input.generationAuth.credentialId,
          },
        }),
      })
      const ownServer = await ownServerThinkingOff(input.tenantId, input.generationAuth.credentialId,
        input.generationAuth.model, this.db)
      // The source may be withdrawn while runtime settings and credentials are being
      // resolved. Recheck immediately before the only provider request in this path.
      if (contactId && !(await this.isContactAiSourceVisible(input.tenantId, contactId))) return null
      const response = await unwrapAIBudgetExceededError(
        client.chat.completions.create({
          // The resolver's own model, not the pre-resolution candidate in `input.selectedModel`:
          // the two differ whenever a stale id was dropped, and the credential below belongs to
          // the resolved one.
          model: input.generationAuth.model,
          temperature: runtimeSettings.knowledgeGenerationTemperature,
          max_tokens: runtimeSettings.knowledgeGenerationMaxTokens,
          response_format: { type: 'json_object' },
          // This call bypasses the adapter layer, so the thinking switch has to be put on the
          // wire here. Knowledge generation is a deterministic JSON producer running inside a
          // background job deadline, and the resolved auth carries no thinking flag, so thinking
          // stays off rather than spending the output budget above on reasoning nobody reads.
          ...directCallThinkingParams({
            provider: input.generationAuth.providerName,
            model: input.generationAuth.model,
          }),
          ...ownServer,
          messages: [
            {
              role: 'system',
              content: input.promptOverride?.systemPrompt || KNOWLEDGE_GENERATION_SYSTEM_PROMPT,
            },
            {
              role: 'user',
              content: JSON.stringify({
                record_type: input.context.recordType,
                title_hint: input.context.title,
                status_hint: input.context.statusText,
                language: input.context.language,
                raw_text: input.context.rawText,
                metadata: input.context.metadata || {},
                source_hash: input.sourceHash,
              }),
            },
          ],
        })
      )

      const content = response.choices[0]?.message?.content?.trim() || ''
      const parsed = safeJsonParse<Record<string, unknown>>(content)
      if (!parsed) return deterministic

      return {
        title:
          typeof parsed.title === 'string'
            ? parsed.title.trim() || deterministic.title
            : deterministic.title,
        summaryShort:
          typeof parsed.summary_short === 'string' && parsed.summary_short.trim()
            ? truncate(parsed.summary_short, 280)
            : deterministic.summaryShort,
        summaryLong:
          typeof parsed.summary_long === 'string' && parsed.summary_long.trim()
            ? parsed.summary_long.trim()
            : deterministic.summaryLong,
        statusText:
          typeof parsed.status_text === 'string' && parsed.status_text.trim()
            ? parsed.status_text.trim()
            : deterministic.statusText,
        facts: Array.isArray(parsed.facts) ? parsed.facts.slice(0, 12) : deterministic.facts,
        decisions: Array.isArray(parsed.decisions)
          ? parsed.decisions.slice(0, 12)
          : deterministic.decisions,
        actionItems: Array.isArray(parsed.action_items)
          ? parsed.action_items.slice(0, 12)
          : deterministic.actionItems,
        risks: Array.isArray(parsed.risks) ? parsed.risks.slice(0, 12) : deterministic.risks,
        opportunities: Array.isArray(parsed.opportunities)
          ? parsed.opportunities.slice(0, 12)
          : deterministic.opportunities,
        confidenceScore:
          typeof parsed.confidence_score === 'number'
            ? Math.max(0, Math.min(1, parsed.confidence_score))
            : deterministic.confidenceScore,
      }
    } catch (error) {
      rethrowAIBudgetExceededError(error)
      const message = error instanceof Error ? error.message : 'Unknown knowledge generation error'
      if (message === 'KNOWLEDGE_SOURCE_WITHDRAWN') return null // As when the first check refuses.
      throw new Error(`Knowledge generation failed for model "${input.selectedModel}": ${message}`)
    }
  }

  private async resolveKnowledgeGenerationAuth(
    userId: string,
    tenantId: string,
    model: string | null
  ): Promise<KnowledgeGenerationRuntimeAuth | null> {
    try {
      const { execution: runtime } = await persistentAIWorkloadResolver.resolve({
        workload: 'knowledge.generation',
        userId,
        tenantId,
        overrideModel: model,
        overrideSource: 'operation_override',
      })
      return {
        apiKey: runtime.apiKey,
        baseURL: runtime.baseURL || undefined,
        credentialId: runtime.credentialId,
        providerType: runtime.provider,
        providerName: runtime.provider_name,
        model: runtime.model,
      }
    } catch {
      return null
    }
  }

  private getDefaultPromptOverrideForContext(
    context: EntitySourceContext,
    variant?: ContactKnowledgeVariant
  ): KnowledgePromptOverride | null {
    if (variant === 'latest_status' || context.recordType === 'contact_latest_status') {
      return this.getDefaultPromptOverrideForVariant('latest_status')
    }
    if (variant === 'general' || context.recordType === 'contact_rollup') {
      return this.getDefaultPromptOverrideForVariant('general')
    }
    return null
  }

  private buildDeterministicArtifact(context: EntitySourceContext): StructuredArtifact {
    const summaryLong = context.rawText.trim()
    const summaryShort = truncate(summaryLong.split('\n').slice(0, 3).join(' '), 280)
    const facts =
      context.metadata?.facts && Array.isArray(context.metadata.facts)
        ? (context.metadata.facts as unknown[]).slice(0, 12)
        : []

    return {
      title: context.title,
      summaryShort,
      summaryLong,
      statusText: context.statusText,
      facts,
      decisions: [],
      actionItems: [],
      risks: [],
      opportunities: [],
      confidenceScore: context.confidenceScore ?? 0.55,
    }
  }

  async resolveKnowledgeRuntimeSettings(tenantId: string): Promise<KnowledgeRuntimeSettings> {
    return this.settingsResolver.resolveAIRuntimeSettings(tenantId)
  }

  private getDefaultPromptOverrideForVariant(
    variant: ContactKnowledgeVariant
  ): KnowledgePromptOverride {
    return variant === 'latest_status'
      ? {
          version: CONTACT_LATEST_STATUS_PROMPT_VERSION,
          systemPrompt: CONTACT_LATEST_STATUS_SYSTEM_PROMPT,
        }
      : {
          version: CONTACT_GENERAL_PROMPT_VERSION,
          systemPrompt: CONTACT_GENERAL_SYSTEM_PROMPT,
        }
  }

  private async getActiveContactRecipeConfig(
    tenantId: string,
    variant: ContactKnowledgeVariant,
    _userId: string | null
  ): Promise<ContactRecipeConfig | null> {
    const row = await this.db
      .selectFrom('knowledge_recipe')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('entity_type', '=', 'contact')
      .where('recipe_type', '=', variant)
      .where('is_active_default', '=', true)
      .where('archived_at', 'is', null)
      .executeTakeFirst()

    if (!row) return null

    const sourceGroups =
      row.source_groups_json && typeof row.source_groups_json === 'object'
        ? (row.source_groups_json as ContactRecipeConfig['sourceGroups'])
        : undefined
    const contextCaps =
      row.context_caps_json && typeof row.context_caps_json === 'object'
        ? (row.context_caps_json as ContactRecipeConfig['contextCaps'])
        : undefined
    const itemOverrides =
      row.item_overrides_json && typeof row.item_overrides_json === 'object'
        ? (row.item_overrides_json as ContactRecipeConfig['itemOverrides'])
        : undefined

    let promptOverride: KnowledgePromptOverride | null = null
    if (row.custom_prompt && row.custom_prompt.trim().length > 0) {
      promptOverride = {
        version: row.base_prompt_version,
        systemPrompt: row.custom_prompt.trim(),
      }
    } else if (row.base_prompt_version === CONTACT_GENERAL_PROMPT_VERSION) {
      promptOverride = this.getDefaultPromptOverrideForVariant('general')
    } else if (row.base_prompt_version === CONTACT_LATEST_STATUS_PROMPT_VERSION) {
      promptOverride = this.getDefaultPromptOverrideForVariant('latest_status')
    }

    return {
      recipeType: variant,
      sourceGroups,
      contextCaps,
      itemOverrides,
      selectedModel: row.selected_model,
      promptOverride,
      recipeId: row.id,
      recipeName: row.name,
    }
  }

  private shouldGenerateEmbedding(
    entityType: SupportedKnowledgeEntityType,
    _context: EntitySourceContext
  ): boolean {
    switch (entityType) {
      case 'contact':
      case 'external_contact':
      case 'company':
      case 'hat':
      case 'initiative':
      case 'task':
      case 'calendar_event':
      case 'note':
      case 'asset':
      case 'knowledge_fragment':
        return true
      case 'email_thread':
      case 'email_message':
      case 'communication_cohort':
      case 'communication_workstream':
      default:
        return false
    }
  }

  private async isMailKnowledgeSource(
    tenantId: string,
    entityType: SupportedKnowledgeEntityType,
    entityId: string
  ): Promise<boolean> {
    if (isMailKnowledgeEntityType(entityType)) return true
    if (entityType === 'asset') return isMailDerivedAsset(this.db, tenantId, entityId)
    return false
  }

  private async collectEntityContext(input: {
    userId?: string | null
    tenantId: string
    entityType: SupportedKnowledgeEntityType
    entityId: string
    generationMode?: 'auto' | 'signal_gated' | 'manual' | 'curated'
  }): Promise<EntitySourceContext | null> {
    switch (input.entityType) {
      case 'contact':
        return this.collectContactContext(input.tenantId, input.entityId)
      case 'company':
        return this.collectCompanyContext(input.tenantId, input.entityId)
      case 'external_contact':
        return this.collectExternalContactContext(input.tenantId, input.entityId)
      case 'hat':
        return this.collectHatContext(input.tenantId, input.entityId)
      case 'initiative':
        return this.collectInitiativeContext(input.tenantId, input.entityId)
      case 'task':
        return this.collectTaskContext(input.tenantId, input.entityId)
      case 'calendar_event':
        return this.collectCalendarEventContext(input.tenantId, input.entityId, input.userId)
      case 'note':
        return this.collectNoteContext(input.tenantId, input.entityId)
      case 'asset':
        return this.collectAssetContext(input.tenantId, input.entityId)
      case 'email_message':
      case 'email_thread':
      case 'communication_cohort':
      case 'communication_workstream':
        // Mail is owned by its mailbox's user; a tenant-wide record would publish it (issue 1298).
        return null
      case 'knowledge_fragment':
        return this.collectKnowledgeFragmentContext(input.tenantId, input.entityId)
      default:
        return null
    }
  }

  private async collectContactContext(
    tenantId: string,
    contactId: string
  ): Promise<EntitySourceContext | null> {
    return this.collectContactContextVariant(tenantId, contactId, 'general')
  }

  private async collectContactContextVariant(
    tenantId: string,
    contactId: string,
    variant: ContactKnowledgeVariant,
    recipeConfig?: ContactRecipeConfig,
    userId?: string | null
  ): Promise<EntitySourceContext | null> {
    const baseInputs = await this.collectContactKnowledgeInputs(tenantId, contactId, userId)
    const sourceAdjustedInputs = baseInputs
      ? this.applyContactSourceConfigToInputs(
          baseInputs,
          recipeConfig?.sourceConfig || this.getDefaultContactSourceConfig()
        )
      : null
    const inputs = sourceAdjustedInputs
      ? this.applyContactRecipeToInputs(
          sourceAdjustedInputs,
          recipeConfig || this.getDefaultContactRecipeConfig(variant)
        )
      : null
    if (!inputs) return null

    return variant === 'latest_status'
      ? this.buildContactLatestStatusContext(tenantId, contactId, inputs)
      : this.buildContactGeneralContext(tenantId, contactId, inputs)
  }

  private async collectContactKnowledgeInputs(
    tenantId: string,
    contactId: string,
    userId?: string | null
  ): Promise<ContactKnowledgeInputs | null> {
    const [contact, companies, fullCommunication] = await Promise.all([
      this.db
        .selectFrom('contact')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('id', '=', contactId)
        .executeTakeFirst(),
      this.db
        .selectFrom('contact_company as cc')
        .innerJoin('company as c', 'c.id', 'cc.company_id')
        .select(['c.id as company_id', 'c.name as company_name', 'cc.role_title'])
        .where('cc.tenant_id', '=', tenantId)
        .where('cc.contact_id', '=', contactId)
        .where('cc.is_current', '=', true)
        .orderBy('cc.is_primary', 'desc')
        .execute(),
      contactService.getContactCommunicationIntelligence(contactId, tenantId, {
        recentMessagesLimit: 5,
        threadLimit: 5,
        workstreamLimit: 5,
        cohortLimit: 3,
        graphEdgeLimit: 5,
      }),
    ])
    if (!contact) return null

    // Aggregates only: no mail content reaches a tenant-wide contact record (issue 1298).
    const communication = withMailAggregatesOnly(fullCommunication)
    const companyNames = companies.map((row) => row.company_name)
    const displayName = [
      contact.title_before,
      contact.first_name,
      contact.last_name,
      contact.title_after,
    ]
      .filter(Boolean)
      .join(' ')
      .trim()
    const primaryEmail = contact.contacts?.email || null
    const communicationStats = contactMailAggregateStats(
      communication?.stats,
      lastEmailContactAt(fullCommunication)
    )
    const knownEmails =
      communication?.contact.emails ||
      joinList(
        [
          primaryEmail || undefined,
          ...(Array.isArray(contact.contacts?.emails)
            ? contact.contacts.emails.map((entry: unknown) => {
                if (typeof entry === 'string') return entry
                if (
                  entry &&
                  typeof entry === 'object' &&
                  typeof (entry as Record<string, unknown>).value === 'string'
                ) {
                  return String((entry as Record<string, unknown>).value)
                }
                if (
                  entry &&
                  typeof entry === 'object' &&
                  typeof (entry as Record<string, unknown>).email === 'string'
                ) {
                  return String((entry as Record<string, unknown>).email)
                }
                return null
              })
            : []),
        ],
        12
      )
    const normalizedKnownEmails = knownEmails.map((email) => email.toLowerCase())
    const [tasks, notes, attendeeCalendarEvents] = await Promise.all([
      this.db
        .selectFrom('task')
        .select([
          'id',
          'title',
          'description',
          'status',
          'priority',
          'due_date',
          'initiative_id',
          'hat_id',
          'updated_at',
        ])
        .where('tenant_id', '=', tenantId)
        .where('deleted_at', 'is', null)
        .where('person_id', '=', contactId)
        .orderBy('updated_at', 'desc')
        .limit(5)
        .execute(),
      this.db
        .selectFrom('notes as n')
        .innerJoin('note_links as nl', 'nl.note_id', 'n.id')
        .select(['n.id', 'n.title', 'n.preview_text', 'n.updated_at'])
        .where('n.tenant_id', '=', tenantId)
        .where('n.deleted_at', 'is', null)
        .where('n.status', '!=', 'deleted')
        .where('nl.entity_type', '=', 'contact')
        .where('nl.entity_id', '=', contactId)
        .orderBy('n.updated_at', 'desc')
        .limit(5)
        .execute(),
      normalizedKnownEmails.length > 0
        ? this.db
            .selectFrom('calendar_event as ce')
            .where(knowledgeCalendarEventSql('ce', tenantId, userId))
            .innerJoin('calendar_attendee as ca', 'ca.calendar_event_id', 'ce.id')
            .select([
              'ce.id',
              'ce.title',
              'ce.description',
              'ce.start_time',
              'ce.end_time',
              'ce.status',
              sql<'attendee'>`'attendee'`.as('source'),
            ] as any)
            .where('ca.email', 'is not', null)
            .where((eb) => eb.fn('lower', ['ca.email']), 'in', normalizedKnownEmails as any)
            .orderBy('ce.start_time', 'desc')
            .limit(8)
            .execute()
        : Promise.resolve([] as any[]),
    ])
    const allThreads = communication?.threads || []
    const topThreads = allThreads.filter((thread) => thread.thread_kind === 'multi_message') || []
    const oneOffThreads =
      allThreads.filter((thread) => thread.thread_kind === 'single_message') || []
    const topWorkstreams = communication?.workstreams || []
    const topCohorts = communication?.cohorts || []
    const topGraphEdges = communication?.graph_edges || []
    const recentInteractions = communication?.recent_interactions || []
    const inferredCompanyNames = dedupeNormalized(
      topGraphEdges.map((edge) => {
        if (edge.related_company_name) return edge.related_company_name
        return undefined
      }),
      6
    )
    const knownCompanyEmails = normalizedKnownEmails.filter(
      (email) => !/(gmail|outlook|hotmail|yahoo|icloud|me)\./i.test(email.split('@')[1] || '')
    )
    const repeatedOrgCandidates = dedupeNormalized(
      [
        ...topWorkstreams.map((row) =>
          sanitizeContactContextLabel(row.title || row.purpose_label || undefined)
        ),
        ...topThreads.map((row) => sanitizeContactContextLabel(row.subject_canonical || undefined)),
        ...inferredCompanyNames,
      ],
      20
    )
    const highConfidenceAffiliations = dedupeNormalized(
      inferredCompanyNames.filter((name) => {
        const normalized = normalizeText(name)
        if (!normalized) return false
        const repeatedHits = repeatedOrgCandidates.filter((candidate) =>
          normalizeText(candidate).includes(normalized)
        ).length
        const emailDomainHits = knownCompanyEmails.filter((email) =>
          normalizeText(email.split('@')[1] || '').includes(normalized)
        ).length
        return repeatedHits >= 2 || emailDomainHits >= 1
      }),
      6
    )
    const primaryCompanyName =
      companyNames[0] || highConfidenceAffiliations[0] || inferredCompanyNames[0] || null
    const recurringContexts = dedupeNormalized(
      [
        ...topWorkstreams.map((row) =>
          sanitizeContactContextLabel(row.title || row.purpose_label || undefined)
        ),
        ...topThreads.map((row) => sanitizeContactContextLabel(row.subject_canonical || undefined)),
        ...topCohorts.flatMap((row) =>
          Array.isArray(row.dominant_topics)
            ? row.dominant_topics
                .slice(0, 3)
                .map((topic) => sanitizeContactContextLabel(topic))
                .filter(Boolean)
            : []
        ),
      ],
      10
    )
    const activeTopics = dedupeNormalized(
      [
        ...topWorkstreams
          .filter((row) => row.active_state === 'active')
          .map((row) => sanitizeContactContextLabel(row.title || row.purpose_label || undefined)),
        ...recentInteractions
          .slice(0, 5)
          .map((row) => sanitizeContactContextLabel(row.subject || undefined)),
        ...tasks
          .filter((task) => task.status !== 'done' && task.status !== 'cancelled')
          .map((task) => sanitizeContactContextLabel(task.title || undefined)),
        ...calendarEventsFromRows(attendeeCalendarEvents).map((row) =>
          sanitizeContactContextLabel(row.title || undefined)
        ),
      ],
      10
    )
    const openLoopTopics = dedupeNormalized(
      [
        ...topThreads
          .filter((row) => row.waiting_on === 'us' || row.waiting_on === 'them')
          .map((row) => sanitizeContactContextLabel(row.subject_canonical || undefined)),
        ...topWorkstreams
          .filter((row) => row.waiting_on === 'us' || row.waiting_on === 'them')
          .map((row) => sanitizeContactContextLabel(row.title || row.purpose_label || undefined)),
        ...tasks
          .filter((task) => task.status !== 'done' && task.status !== 'cancelled')
          .map((task) => sanitizeContactContextLabel(task.title || undefined)),
      ],
      10
    )

    return {
      contact,
      companies,
      communication,
      tasks,
      notes,
      calendarEvents: calendarEventsFromRows(attendeeCalendarEvents),
      displayName,
      primaryEmail,
      knownEmails,
      topThreads,
      oneOffThreads,
      topWorkstreams,
      topCohorts,
      topGraphEdges,
      recentInteractions,
      communicationStats,
      companyNames,
      inferredCompanyNames,
      highConfidenceAffiliations,
      primaryCompanyName,
      recurringContexts,
      activeTopics,
      openLoopTopics,
    }
  }

  private applyContactSourceConfigToInputs(
    inputs: ContactKnowledgeInputs,
    sourceConfig: ContactSourceConfig
  ): ContactKnowledgeInputs {
    const defaults = this.getDefaultContactSourceConfig()
    const sourceGroups = { ...(defaults.sourceGroups || {}), ...(sourceConfig.sourceGroups || {}) }
    const contextCaps = { ...(defaults.contextCaps || {}), ...(sourceConfig.contextCaps || {}) }
    const itemOverrides = sourceConfig.itemOverrides || {}
    const rules = { ...(defaults.rules || {}), ...(sourceConfig.rules || {}) }

    const tierOn = (key: ContactSourceGroupKey) => (sourceGroups[key] || 'off') !== 'off'
    const capList = <T>(key: ContactSourceGroupKey, rows: T[]): T[] => {
      const limit = Math.max(0, Number(contextCaps[key] || rows.length))
      return rows.slice(0, limit)
    }
    const withinRecency = (value: Date | string | null | undefined) => {
      if (!rules.recencyDays || rules.recencyDays <= 0) return true
      if (!value) return true
      const parsed = value instanceof Date ? value : new Date(value)
      if (Number.isNaN(parsed.getTime())) return false
      const cutoff = Date.now() - rules.recencyDays * 24 * 60 * 60 * 1000
      return parsed.getTime() >= cutoff
    }
    const applyOverrides = <T extends Record<string, any>>(
      key: ContactSourceGroupKey,
      rows: T[],
      timeExtractor?: (row: T) => Date | string | null | undefined
    ): T[] => {
      const groupTier = (sourceGroups[key] ||
        defaults.sourceGroups?.[key] ||
        'off') as ContactSourceGroupTier
      if (groupTier === 'off') return []
      const filtered = rows.filter((row) => {
        const override = itemOverrides[buildContactLabItemKey(key, row)]
        if (override?.include === false) return false
        if (timeExtractor && !withinRecency(timeExtractor(row))) return false
        return true
      })
      return capList(key, filtered)
    }

    const companies = tierOn('confirmed_company_links')
      ? applyOverrides('confirmed_company_links', inputs.companies)
      : []
    const topThreads = tierOn('direct_multi_message_threads')
      ? applyOverrides(
          'direct_multi_message_threads',
          inputs.topThreads,
          (row) => row.last_message_at || row.first_message_at
        )
      : []
    const oneOffThreads = tierOn('one_off_emails')
      ? applyOverrides(
          'one_off_emails',
          inputs.oneOffThreads,
          (row) => row.last_message_at || row.first_message_at
        ).filter((row) => {
          if (rules.includeLowSignalOneOffEmails !== false) return true
          return row.waiting_on === 'us' || row.waiting_on === 'them'
        })
      : []
    const topWorkstreams = tierOn('direct_workstreams')
      ? applyOverrides(
          'direct_workstreams',
          inputs.topWorkstreams,
          (row) => row.last_thread_at || row.first_thread_at
        )
      : []
    const recentInteractions = tierOn('direct_recent_interactions')
      ? applyOverrides(
          'direct_recent_interactions',
          inputs.recentInteractions,
          (row) => row.timestamp
        )
      : []
    const topCohorts =
      tierOn('cohorts') && rules.includeIndirect !== false
        ? applyOverrides('cohorts', inputs.topCohorts)
        : []
    const topGraphEdges =
      tierOn('graph_edges') && rules.includeIndirect !== false
        ? applyOverrides('graph_edges', inputs.topGraphEdges)
        : []
    const tasks = tierOn('linked_tasks')
      ? applyOverrides('linked_tasks', inputs.tasks, (row) => row.updated_at)
      : []
    const notes = tierOn('linked_notes')
      ? applyOverrides('linked_notes', inputs.notes, (row) => row.updated_at)
      : []
    const calendarEvents = tierOn('linked_calendar_events')
      ? applyOverrides(
          'linked_calendar_events',
          inputs.calendarEvents,
          (row) => row.start_time || row.end_time
        )
      : []

    const companyNames = companies.map((company) => company.company_name).filter(Boolean)
    const highConfidenceAffiliations = tierOn('inferred_affiliation_hints')
      ? capList(
          'inferred_affiliation_hints',
          inputs.highConfidenceAffiliations.map((name) => ({ name }))
        )
          .map((row) => String(row.name || '').trim())
          .filter(Boolean)
      : []
    const inferredCompanyNames = tierOn('inferred_affiliation_hints')
      ? capList(
          'inferred_affiliation_hints',
          inputs.inferredCompanyNames
            .filter((name) => !highConfidenceAffiliations.includes(name))
            .map((name) => ({ name }))
        )
          .map((row) => String(row.name || '').trim())
          .filter(Boolean)
      : []
    const primaryCompanyName =
      companyNames[0] || highConfidenceAffiliations[0] || inferredCompanyNames[0] || null

    const recurringContexts = dedupeNormalized(
      [
        ...topWorkstreams.map((row) =>
          sanitizeContactContextLabel(row.title || row.purpose_label || undefined)
        ),
        ...topThreads.map((row) => sanitizeContactContextLabel(row.subject_canonical || undefined)),
        ...(rules.includeIndirect !== false
          ? topCohorts.flatMap((row) =>
              Array.isArray(row.dominant_topics)
                ? row.dominant_topics
                    .filter((topic: unknown): topic is string => typeof topic === 'string')
                    .slice(0, 2)
                    .map((topic: string) => sanitizeContactContextLabel(topic))
                    .filter(Boolean)
                : []
            )
          : []),
      ],
      10
    )
    const activeTopics = dedupeNormalized(
      [
        ...topWorkstreams
          .filter((row) => row.active_state === 'active')
          .map((row) => sanitizeContactContextLabel(row.title || row.purpose_label || undefined)),
        ...recentInteractions.map((row) => sanitizeContactContextLabel(row.subject || undefined)),
        ...tasks
          .filter((task) => task.status !== 'done' && task.status !== 'cancelled')
          .map((task) => sanitizeContactContextLabel(task.title || undefined)),
        ...calendarEvents.map((row) => sanitizeContactContextLabel(row.title || undefined)),
        ...oneOffThreads
          .filter((row) => row.waiting_on === 'us' || row.waiting_on === 'them')
          .map((row) => sanitizeContactContextLabel(row.subject_canonical || undefined)),
      ],
      10
    )
    const openLoopTopics = dedupeNormalized(
      [
        ...topThreads
          .filter((row) => row.waiting_on === 'us' || row.waiting_on === 'them')
          .map((row) => sanitizeContactContextLabel(row.subject_canonical || undefined)),
        ...oneOffThreads
          .filter((row) => row.waiting_on === 'us' || row.waiting_on === 'them')
          .map((row) => sanitizeContactContextLabel(row.subject_canonical || undefined)),
        ...topWorkstreams
          .filter((row) => row.waiting_on === 'us' || row.waiting_on === 'them')
          .map((row) => sanitizeContactContextLabel(row.title || row.purpose_label || undefined)),
        ...tasks
          .filter((task) => task.status !== 'done' && task.status !== 'cancelled')
          .map((task) => sanitizeContactContextLabel(task.title || undefined)),
      ],
      10
    )

    return {
      ...inputs,
      companies,
      tasks,
      notes,
      calendarEvents,
      topThreads,
      oneOffThreads,
      topWorkstreams,
      topCohorts,
      topGraphEdges,
      recentInteractions,
      companyNames,
      inferredCompanyNames,
      highConfidenceAffiliations,
      primaryCompanyName,
      recurringContexts,
      activeTopics,
      openLoopTopics,
    }
  }

  private applyContactRecipeToInputs(
    inputs: ContactKnowledgeInputs,
    recipeConfig: ContactRecipeConfig
  ): ContactKnowledgeInputs {
    const defaults = this.getDefaultContactRecipeConfig(recipeConfig.recipeType)
    const sourceGroups = { ...(defaults.sourceGroups || {}), ...(recipeConfig.sourceGroups || {}) }
    const contextCaps = { ...(defaults.contextCaps || {}), ...(recipeConfig.contextCaps || {}) }
    const itemOverrides = recipeConfig.itemOverrides || {}
    const tierOn = (key: ContactSourceGroupKey) => (sourceGroups[key] || 'off') !== 'off'
    const capList = <T>(key: ContactSourceGroupKey, rows: T[]): T[] => {
      const limit = Math.max(0, Number(contextCaps[key] || rows.length))
      return rows.slice(0, limit)
    }
    const applyOverrides = <T extends Record<string, any>>(
      key: ContactSourceGroupKey,
      rows: T[]
    ): T[] => {
      const groupTier = (sourceGroups[key] ||
        defaults.sourceGroups?.[key] ||
        'off') as ContactSourceGroupTier
      if (groupTier === 'off') return []
      const filtered = rows.filter((row) => {
        const override = itemOverrides[buildContactLabItemKey(key, row)]
        return override?.include !== false
      })
      return capList(key, filtered)
    }

    const topThreads = tierOn('direct_multi_message_threads')
      ? applyOverrides('direct_multi_message_threads', inputs.topThreads)
      : []
    const oneOffThreads = tierOn('one_off_emails')
      ? applyOverrides('one_off_emails', inputs.oneOffThreads)
      : []
    const topWorkstreams = tierOn('direct_workstreams')
      ? applyOverrides('direct_workstreams', inputs.topWorkstreams)
      : []
    const topCohorts = tierOn('cohorts') ? applyOverrides('cohorts', inputs.topCohorts) : []
    const topGraphEdges = tierOn('graph_edges')
      ? applyOverrides('graph_edges', inputs.topGraphEdges)
      : []
    const recentInteractions = tierOn('direct_recent_interactions')
      ? applyOverrides('direct_recent_interactions', inputs.recentInteractions)
      : []
    const tasks = tierOn('linked_tasks') ? applyOverrides('linked_tasks', inputs.tasks) : []
    const notes = tierOn('linked_notes') ? applyOverrides('linked_notes', inputs.notes) : []
    const calendarEvents = tierOn('linked_calendar_events')
      ? applyOverrides('linked_calendar_events', inputs.calendarEvents)
      : []
    const companies = tierOn('confirmed_company_links')
      ? applyOverrides('confirmed_company_links', inputs.companies)
      : []
    const companyNames = companies.map((company) => company.company_name).filter(Boolean)
    const highConfidenceAffiliations = tierOn('inferred_affiliation_hints')
      ? applyOverrides(
          'inferred_affiliation_hints',
          inputs.highConfidenceAffiliations.map((name) => ({
            id: `high:${name}`,
            name,
            strength: 'high',
          }))
        )
          .map((row) => String(row.name || '').trim())
          .filter(Boolean)
      : []
    const inferredCompanyNames = tierOn('inferred_affiliation_hints')
      ? applyOverrides(
          'inferred_affiliation_hints',
          inputs.inferredCompanyNames.map((name) => ({
            id: `inferred:${name}`,
            name,
            strength: 'inferred',
          }))
        )
          .map((row) => String(row.name || '').trim())
          .filter(Boolean)
      : []
    const primaryCompanyName =
      companyNames[0] || highConfidenceAffiliations[0] || inferredCompanyNames[0] || null

    const recurringContexts = dedupeNormalized(
      [
        ...topWorkstreams.map((row) =>
          sanitizeContactContextLabel(row.title || row.purpose_label || undefined)
        ),
        ...topThreads.map((row) => sanitizeContactContextLabel(row.subject_canonical || undefined)),
        ...(tierOn('cohorts')
          ? topCohorts.flatMap((row) =>
              Array.isArray(row.dominant_topics)
                ? row.dominant_topics
                    .filter((topic: unknown): topic is string => typeof topic === 'string')
                    .slice(0, 2)
                    .map((topic: string) => sanitizeContactContextLabel(topic))
                    .filter(Boolean)
                : []
            )
          : []),
      ],
      10
    )

    const activeTopics = dedupeNormalized(
      [
        ...topWorkstreams
          .filter((row) => row.active_state === 'active')
          .map((row) => sanitizeContactContextLabel(row.title || row.purpose_label || undefined)),
        ...recentInteractions.map((row) => sanitizeContactContextLabel(row.subject || undefined)),
        ...tasks
          .filter((task) => task.status !== 'done' && task.status !== 'cancelled')
          .map((task) => sanitizeContactContextLabel(task.title || undefined)),
        ...calendarEvents.map((row) => sanitizeContactContextLabel(row.title || undefined)),
      ],
      10
    )

    const openLoopTopics = dedupeNormalized(
      [
        ...topThreads
          .filter((row) => row.waiting_on === 'us' || row.waiting_on === 'them')
          .map((row) => sanitizeContactContextLabel(row.subject_canonical || undefined)),
        ...topWorkstreams
          .filter((row) => row.waiting_on === 'us' || row.waiting_on === 'them')
          .map((row) => sanitizeContactContextLabel(row.title || row.purpose_label || undefined)),
        ...tasks
          .filter((task) => task.status !== 'done' && task.status !== 'cancelled')
          .map((task) => sanitizeContactContextLabel(task.title || undefined)),
      ],
      10
    )

    return {
      ...inputs,
      companies,
      tasks,
      notes,
      calendarEvents,
      topThreads,
      oneOffThreads,
      topWorkstreams,
      topCohorts,
      topGraphEdges,
      recentInteractions,
      companyNames,
      inferredCompanyNames,
      highConfidenceAffiliations,
      primaryCompanyName,
      recurringContexts,
      activeTopics,
      openLoopTopics,
    }
  }

  private buildContactGeneralContext(
    tenantId: string,
    contactId: string,
    inputs: ContactKnowledgeInputs
  ): EntitySourceContext {
    const {
      contact,
      companies,
      displayName,
      primaryEmail,
      knownEmails,
      topThreads,
      topWorkstreams,
      topCohorts,
      topGraphEdges,
      recentInteractions,
      communicationStats,
      companyNames,
      inferredCompanyNames,
      highConfidenceAffiliations,
      primaryCompanyName,
      tasks,
      notes,
      calendarEvents,
      recurringContexts,
      activeTopics,
      openLoopTopics,
    } = inputs

    const links: KnowledgeLinkInput[] = [
      {
        entityType: 'contact',
        entityId: contactId,
        relationType: 'primary_scope',
        isPrimary: true,
      },
      ...companies.slice(0, 5).map((row) => ({
        entityType: 'company',
        entityId: row.company_id,
        relationType: 'related_entity' as const,
        confidenceScore: 0.9,
      })),
      ...topThreads.slice(0, 5).map((thread) => ({
        entityType: 'email_thread',
        entityId: thread.id,
        relationType: 'supporting_scope' as const,
        confidenceScore: 0.85,
        metadata: {
          thread_kind: thread.thread_kind,
          waiting_on: thread.waiting_on,
        },
      })),
      ...topWorkstreams.slice(0, 5).map((workstream) => ({
        entityType: 'communication_workstream',
        entityId: workstream.id,
        relationType: 'related_entity' as const,
        confidenceScore: 0.8,
        metadata: {
          business_stage: workstream.business_stage,
          active_state: workstream.active_state,
        },
      })),
      ...topCohorts.slice(0, 3).map((cohort) => ({
        entityType: 'communication_cohort',
        entityId: cohort.id,
        relationType: 'supporting_scope' as const,
        confidenceScore: 0.7,
        metadata: {
          cohort_type: cohort.cohort_type,
          dominant_business_stage: cohort.dominant_business_stage,
        },
      })),
      ...topGraphEdges
        .filter((edge) => edge.related_contact_id)
        .slice(0, 5)
        .map((edge) => ({
          entityType: 'contact',
          entityId: String(edge.related_contact_id),
          relationType: 'related_entity' as const,
          confidenceScore: edge.relationship_strength_score || 0.6,
          metadata: {
            via: 'participant_graph_edge',
          },
        })),
      ...topGraphEdges
        .filter((edge) => edge.related_company_id)
        .slice(0, 5)
        .map((edge) => ({
          entityType: 'company',
          entityId: String(edge.related_company_id),
          relationType: 'inferred_association' as const,
          confidenceScore: edge.relationship_strength_score || 0.6,
          metadata: {
            via: 'participant_graph_edge',
          },
        })),
      ...tasks.slice(0, 5).map((task) => ({
        entityType: 'task',
        entityId: task.id,
        relationType: 'related_entity' as const,
        confidenceScore: 0.8,
        metadata: {
          status: task.status,
          priority: task.priority,
          initiative_id: task.initiative_id,
          hat_id: task.hat_id,
        },
      })),
      ...notes.slice(0, 5).map((note) => ({
        entityType: 'note',
        entityId: note.id,
        relationType: 'related_entity' as const,
        confidenceScore: 0.65,
      })),
      ...calendarEvents.slice(0, 5).map((event) => ({
        entityType: 'calendar_event',
        entityId: event.id,
        relationType: 'related_entity' as const,
        confidenceScore: 0.7,
        metadata: {
          source: event.source,
          status: event.status,
        },
      })),
    ]

    const evidence: KnowledgeEvidenceInput[] = [
      {
        sourceEntityType: 'contact',
        sourceEntityId: contactId,
        evidenceRole: 'primary',
        signalScore: 1,
        snippetPreview: truncate(
          contact.notes || displayName || primaryEmail || 'Contact record',
          180
        ),
      },
      ...topThreads.slice(0, 5).map((thread) => ({
        sourceEntityType: 'email_thread',
        sourceEntityId: thread.id,
        evidenceRole: 'supporting' as const,
        signalScore: Math.min(1, Math.max(0.4, (thread.message_count || 0) / 12)),
        snippetPreview: truncate(
          [thread.subject_canonical, thread.ai_summary].filter(Boolean).join(' | ') ||
            `Thread ${thread.id}`,
          180
        ),
      })),
      ...topWorkstreams.slice(0, 5).map((workstream) => ({
        sourceEntityType: 'communication_workstream',
        sourceEntityId: workstream.id,
        evidenceRole: 'supporting' as const,
        signalScore: 0.75,
        snippetPreview: truncate(
          [
            workstream.title,
            workstream.purpose_label,
            workstream.business_stage,
            `${workstream.thread_count} threads`,
          ]
            .filter(Boolean)
            .join(' | '),
          180
        ),
      })),
      ...topCohorts.slice(0, 3).map((cohort) => ({
        sourceEntityType: 'communication_cohort',
        sourceEntityId: cohort.id,
        evidenceRole: 'contextual' as const,
        signalScore: 0.65,
        snippetPreview: truncate(
          [
            cohort.cohort_type,
            Array.isArray(cohort.dominant_topics)
              ? cohort.dominant_topics.slice(0, 3).join(', ')
              : null,
            cohort.dominant_business_stage,
          ]
            .filter(Boolean)
            .join(' | '),
          180
        ),
      })),
      ...tasks.slice(0, 5).map((task) => ({
        sourceEntityType: 'task',
        sourceEntityId: task.id,
        evidenceRole: 'supporting' as const,
        signalScore: 0.7,
        snippetPreview: truncate(
          [task.title, task.status, task.priority, task.description].filter(Boolean).join(' | '),
          180
        ),
      })),
      ...notes.slice(0, 5).map((note) => ({
        sourceEntityType: 'note',
        sourceEntityId: note.id,
        evidenceRole: 'contextual' as const,
        signalScore: 0.6,
        snippetPreview: truncate([note.title, note.preview_text].filter(Boolean).join(' | '), 180),
      })),
      ...calendarEvents.slice(0, 5).map((event) => ({
        sourceEntityType: 'calendar_event',
        sourceEntityId: event.id,
        evidenceRole: 'supporting' as const,
        signalScore: 0.65,
        snippetPreview: truncate(
          [
            event.title,
            event.status,
            event.start_time ? `start ${event.start_time.toISOString()}` : null,
            event.description,
          ]
            .filter(Boolean)
            .join(' | '),
          180
        ),
      })),
    ]

    const dedupedLinks = Array.from(
      new Map(
        links.map((link) => [`${link.entityType}:${link.entityId}:${link.relationType}`, link])
      ).values()
    )
    const dedupedEvidence = Array.from(
      new Map(
        evidence.map((row) => [
          `${row.sourceEntityType}:${row.sourceEntityId}:${row.evidenceRole}`,
          row,
        ])
      ).values()
    )

    const facts = joinList(
      [
        displayName || undefined,
        ...companyNames,
        ...highConfidenceAffiliations,
        ...inferredCompanyNames.filter((name) => !highConfidenceAffiliations.includes(name)),
        ...recurringContexts,
        ...activeTopics,
      ],
      14
    )
    const statusBits = joinList(
      [
        primaryCompanyName ? `Context: ${primaryCompanyName}` : undefined,
        communicationStats
          ? `${communicationStats.conversation_threads} conversation threads`
          : undefined,
        topWorkstreams[0]?.business_stage
          ? `Top workstream stage: ${topWorkstreams[0].business_stage}`
          : undefined,
        topThreads[0]?.waiting_on
          ? `Top thread waiting on: ${topThreads[0].waiting_on}`
          : undefined,
      ],
      4
    )
    const runtimeTimeContext = buildKnowledgeTimeContext()
    const sourceTimeContext = buildSourceTimeContext([
      communicationStats?.last_email_contact_at,
      ...recentInteractions.map((interaction) => interaction.timestamp),
      ...topThreads.flatMap((thread) => [thread.first_message_at, thread.last_message_at]),
      ...topWorkstreams.flatMap((workstream) => [
        workstream.first_thread_at,
        workstream.last_thread_at,
      ]),
      ...tasks.map((task) => task.updated_at),
      ...notes.map((note) => note.updated_at),
      ...calendarEvents.flatMap((event) => [event.start_time, event.end_time]),
    ])

    return {
      recordType: 'contact_rollup',
      generationMode: 'auto',
      title: displayName || primaryEmail,
      statusText: statusBits[0] || null,
      rawText: lines(
        `Contact summary for: ${displayName || 'Unnamed contact'}`,
        lines(
          'Runtime time context:',
          `- current_time_utc: ${runtimeTimeContext.currentTimeUtc}`,
          `- current_time_local: ${runtimeTimeContext.currentTimeLocal}`,
          `- timezone: ${runtimeTimeContext.timezone}`,
          `- today_date_local: ${runtimeTimeContext.todayDateLocal}`
        ),
        lines(
          'Source time context:',
          `- latest_source_timestamp: ${sourceTimeContext.latestSourceTimestamp || 'n/a'}`,
          `- time_window_start: ${sourceTimeContext.timeWindowStart || 'n/a'}`,
          `- time_window_end: ${sourceTimeContext.timeWindowEnd || 'n/a'}`
        ),
        lines(
          'Confirmed identity:',
          `- Primary email: ${primaryEmail || 'n/a'}`,
          knownEmails.length > 1
            ? `- Additional known emails: ${knownEmails.slice(1).join(', ')}`
            : null,
          contact.contacts?.phone ? `- Phone: ${contact.contacts?.phone}` : null,
          contact.contacts?.role ? `- CRM role: ${contact.contacts?.role}` : null
        ),
        companyNames.length
          ? `Confirmed company links:\n${companies
              .slice(0, 5)
              .map(
                (row, index) =>
                  `${index + 1}. ${row.company_name}${row.role_title ? ` (${row.role_title})` : ''}`
              )
              .join('\n')}`
          : null,
        highConfidenceAffiliations.length && companyNames.length === 0
          ? `High-confidence inferred organization affiliations: ${highConfidenceAffiliations.join(', ')}`
          : null,
        inferredCompanyNames.length && companyNames.length === 0
          ? `Repeated organization context (weaker signal): ${inferredCompanyNames
              .filter((name) => !highConfidenceAffiliations.includes(name))
              .join(', ')}`
          : null,
        recurringContexts.length
          ? `Repeated business contexts:\n${recurringContexts
              .map((value, index) => `${index + 1}. ${value}`)
              .join('\n')}`
          : null,
        activeTopics.length
          ? `Current active topics:\n${activeTopics
              .map((value, index) => `${index + 1}. ${value}`)
              .join('\n')}`
          : null,
        openLoopTopics.length
          ? `Open loops / waiting topics:\n${openLoopTopics
              .map((value, index) => `${index + 1}. ${value}`)
              .join('\n')}`
          : null,
        topThreads.length
          ? `Representative multi-message threads:\n${topThreads
              .map(
                (thread, index) =>
                  `${index + 1}. ${sanitizeContactContextLabel(thread.subject_canonical || undefined) || 'Untitled thread'} (${thread.message_count} messages, waiting on ${thread.waiting_on || 'n/a'})${thread.ai_summary ? ` — ${truncate(thread.ai_summary, 140)}` : ''}`
              )
              .join('\n')}`
          : null,
        topWorkstreams.length
          ? `Representative workstreams:\n${topWorkstreams
              .map(
                (workstream, index) =>
                  `${index + 1}. ${sanitizeContactContextLabel(workstream.title || workstream.purpose_label || undefined) || 'Untitled workstream'} (${workstream.thread_count} threads, ${workstream.business_stage || 'stage n/a'}, ${workstream.active_state || 'state n/a'})`
              )
              .join('\n')}`
          : null,
        topCohorts.length
          ? `Representative cohorts:\n${topCohorts
              .map(
                (cohort, index) =>
                  `${index + 1}. ${cohort.cohort_type} (${cohort.thread_count} threads, ${cohort.message_count} messages)${Array.isArray(cohort.dominant_topics) && cohort.dominant_topics.length ? ` — ${cohort.dominant_topics.slice(0, 3).join(', ')}` : ''}`
              )
              .join('\n')}`
          : null,
        tasks.length
          ? `Linked tasks:\n${tasks
              .map(
                (task, index) =>
                  `${index + 1}. ${task.title} (${task.status}, ${task.priority}${task.due_date ? `, due ${task.due_date.toISOString().slice(0, 10)}` : ''})`
              )
              .join('\n')}`
          : null,
        notes.length
          ? `Linked notes:\n${notes
              .map(
                (note, index) =>
                  `${index + 1}. ${note.title}${note.preview_text ? ` — ${truncate(note.preview_text, 120)}` : ''}`
              )
              .join('\n')}`
          : null,
        calendarEvents.length
          ? `Calendar context:\n${calendarEvents
              .map(
                (event, index) =>
                  `${index + 1}. ${event.title || 'Untitled event'}${event.start_time ? ` (${event.start_time.toISOString()})` : ''}${event.status ? ` — ${event.status}` : ''}`
              )
              .join('\n')}`
          : null,
        topGraphEdges.filter((edge) => edge.related_contact_name || edge.related_company_name)
          .length
          ? `Strongest named graph connections:\n${topGraphEdges
              .filter((edge) => edge.related_contact_name || edge.related_company_name)
              .map(
                (edge, index) =>
                  `${index + 1}. ${edge.related_contact_name || edge.related_company_name || edge.label || edge.node_id} (${edge.node_type}, strength ${edge.relationship_strength_score || 0}, ${edge.thread_count} threads, ${edge.message_count} messages)`
              )
              .join('\n')}`
          : null,
        recentInteractions.length
          ? `Recent interactions:\n${recentInteractions
              .map(
                (interaction, index) =>
                  `${index + 1}. ${sanitizeContactContextLabel(interaction.subject || undefined) || 'No subject'} (${interaction.direction}, ${interaction.timestamp || 'time n/a'})${interaction.snippet ? ` — ${truncate(interaction.snippet, 140)}` : ''}`
              )
              .join('\n')}`
          : null,
        describeContactMailAggregates(communicationStats),
        contact.linkedin_url ? `LinkedIn: ${contact.linkedin_url}` : null,
        contact.notes ? `CRM note: ${contact.notes}` : null
      ),
      language: contact.preferred_language || null,
      importanceScore: 0.9,
      signalStrength: communicationStats
        ? Math.min(
            1,
            0.35 +
              Math.min(0.25, communicationStats.conversation_threads / 200) +
              Math.min(0.2, communicationStats.workstreams / 250) +
              Math.min(0.1, communicationStats.cohorts / 50) +
              Math.min(0.1, communicationStats.graph_edges / 250)
          )
        : 0.75,
      links: dedupedLinks,
      evidence: dedupedEvidence,
      metadata: {
        facts: facts.map((value) => ({
          label: 'fact',
          value,
        })),
        communication_stats: communicationStats,
        top_thread_ids: topThreads.map((thread) => thread.id),
        top_workstream_ids: topWorkstreams.map((workstream) => workstream.id),
        top_cohort_ids: topCohorts.map((cohort) => cohort.id),
        graph_connection_labels: topGraphEdges.map((edge) => edge.label || edge.node_id),
        top_task_ids: tasks.map((task) => task.id),
        top_note_ids: notes.map((note) => note.id),
        top_calendar_event_ids: calendarEvents.map((event) => event.id),
        recurring_contexts: recurringContexts,
        active_topics: activeTopics,
        open_loop_topics: openLoopTopics,
        high_confidence_affiliations: highConfidenceAffiliations,
        source_scope: 'contact+communication-intelligence.v2',
        [CONTACT_MAIL_CONTENT_SCOPE_METADATA_KEY]: CONTACT_MAIL_CONTENT_SCOPE_AGGREGATES_ONLY,
        runtime_time_context: runtimeTimeContext,
        source_time_context: sourceTimeContext,
      },
      timeRangeStart: sourceTimeContext.timeWindowStart
        ? new Date(sourceTimeContext.timeWindowStart)
        : null,
      timeRangeEnd: sourceTimeContext.timeWindowEnd
        ? new Date(sourceTimeContext.timeWindowEnd)
        : null,
    }
  }

  private buildContactLatestStatusContext(
    tenantId: string,
    contactId: string,
    inputs: ContactKnowledgeInputs
  ): EntitySourceContext {
    const {
      contact,
      companies,
      displayName,
      primaryEmail,
      topThreads,
      topWorkstreams,
      topCohorts,
      topGraphEdges,
      recentInteractions,
      communicationStats,
      companyNames,
      inferredCompanyNames,
      highConfidenceAffiliations,
      primaryCompanyName,
      tasks,
      notes,
      calendarEvents,
      activeTopics,
      openLoopTopics,
    } = inputs

    const activeWorkstreams = topWorkstreams.filter(
      (row) =>
        row.active_state === 'active' ||
        row.business_stage === 'needs_response' ||
        row.business_stage === 'awaiting_reply'
    )
    const openThreads = topThreads.filter(
      (thread) => thread.waiting_on === 'us' || thread.waiting_on === 'them'
    )
    const latestInteractionTimestamp =
      recentInteractions[0]?.timestamp || communicationStats?.last_email_contact_at || null

    const links: KnowledgeLinkInput[] = [
      {
        entityType: 'contact',
        entityId: contactId,
        relationType: 'primary_scope',
        isPrimary: true,
      },
      ...companies.slice(0, 3).map((row) => ({
        entityType: 'company',
        entityId: row.company_id,
        relationType: 'related_entity' as const,
        confidenceScore: 0.9,
      })),
      ...openThreads.slice(0, 5).map((thread) => ({
        entityType: 'email_thread',
        entityId: thread.id,
        relationType: 'supporting_scope' as const,
        confidenceScore: 0.9,
        metadata: {
          waiting_on: thread.waiting_on,
          thread_state: thread.thread_state,
          thread_kind: thread.thread_kind,
        },
      })),
      ...activeWorkstreams.slice(0, 5).map((workstream) => ({
        entityType: 'communication_workstream',
        entityId: workstream.id,
        relationType: 'supporting_scope' as const,
        confidenceScore: 0.85,
        metadata: {
          business_stage: workstream.business_stage,
          active_state: workstream.active_state,
          waiting_on: workstream.waiting_on,
        },
      })),
      ...topCohorts.slice(0, 3).map((cohort) => ({
        entityType: 'communication_cohort',
        entityId: cohort.id,
        relationType: 'supporting_scope' as const,
        confidenceScore: 0.65,
        metadata: {
          cohort_type: cohort.cohort_type,
          dominant_business_stage: cohort.dominant_business_stage,
        },
      })),
      ...tasks
        .filter((task) => task.status !== 'done' && task.status !== 'cancelled')
        .slice(0, 5)
        .map((task) => ({
          entityType: 'task',
          entityId: task.id,
          relationType: 'related_entity' as const,
          confidenceScore: 0.8,
          metadata: {
            status: task.status,
            priority: task.priority,
          },
        })),
      ...notes.slice(0, 3).map((note) => ({
        entityType: 'note',
        entityId: note.id,
        relationType: 'related_entity' as const,
        confidenceScore: 0.6,
      })),
      ...calendarEvents.slice(0, 3).map((event) => ({
        entityType: 'calendar_event',
        entityId: event.id,
        relationType: 'related_entity' as const,
        confidenceScore: 0.65,
      })),
    ]

    const evidence: KnowledgeEvidenceInput[] = [
      {
        sourceEntityType: 'contact',
        sourceEntityId: contactId,
        evidenceRole: 'primary',
        signalScore: 1,
        snippetPreview: truncate(displayName || primaryEmail || 'Contact record', 180),
      },
      ...recentInteractions.slice(0, 5).map((interaction) => ({
        sourceEntityType: 'email_message',
        sourceEntityId: interaction.id,
        evidenceRole: 'supporting' as const,
        signalScore: 0.8,
        snippetPreview: truncate(
          [interaction.subject, interaction.snippet].filter(Boolean).join(' | ') ||
            `Interaction ${interaction.id}`,
          180
        ),
      })),
      ...activeWorkstreams.slice(0, 5).map((workstream) => ({
        sourceEntityType: 'communication_workstream',
        sourceEntityId: workstream.id,
        evidenceRole: 'supporting' as const,
        signalScore: 0.85,
        snippetPreview: truncate(
          [
            workstream.title || workstream.purpose_label,
            workstream.business_stage,
            workstream.active_state,
            workstream.waiting_on,
          ]
            .filter(Boolean)
            .join(' | '),
          180
        ),
      })),
      ...openThreads.slice(0, 5).map((thread) => ({
        sourceEntityType: 'email_thread',
        sourceEntityId: thread.id,
        evidenceRole: 'supporting' as const,
        signalScore: 0.85,
        snippetPreview: truncate(
          [
            thread.subject_canonical,
            thread.ai_summary,
            thread.waiting_on ? `waiting on ${thread.waiting_on}` : null,
          ]
            .filter(Boolean)
            .join(' | '),
          180
        ),
      })),
      ...tasks
        .filter((task) => task.status !== 'done' && task.status !== 'cancelled')
        .slice(0, 5)
        .map((task) => ({
          sourceEntityType: 'task',
          sourceEntityId: task.id,
          evidenceRole: 'supporting' as const,
          signalScore: 0.75,
          snippetPreview: truncate(
            [task.title, task.status, task.priority, task.description].filter(Boolean).join(' | '),
            180
          ),
        })),
      ...notes.slice(0, 3).map((note) => ({
        sourceEntityType: 'note',
        sourceEntityId: note.id,
        evidenceRole: 'contextual' as const,
        signalScore: 0.6,
        snippetPreview: truncate([note.title, note.preview_text].filter(Boolean).join(' | '), 180),
      })),
      ...calendarEvents.slice(0, 3).map((event) => ({
        sourceEntityType: 'calendar_event',
        sourceEntityId: event.id,
        evidenceRole: 'supporting' as const,
        signalScore: 0.65,
        snippetPreview: truncate(
          [
            event.title,
            event.status,
            event.start_time ? `start ${event.start_time.toISOString()}` : null,
            event.description,
          ]
            .filter(Boolean)
            .join(' | '),
          180
        ),
      })),
    ]

    const facts = joinList(
      [
        displayName || undefined,
        primaryCompanyName || undefined,
        ...highConfidenceAffiliations,
        latestInteractionTimestamp
          ? `Latest interaction: ${latestInteractionTimestamp}`
          : undefined,
        ...activeTopics,
        ...openLoopTopics,
      ],
      8
    )
    const statusLines = joinList(
      [
        primaryCompanyName ? `Current context: ${primaryCompanyName}` : undefined,
        openThreads.length ? `${openThreads.length} open conversation threads` : undefined,
        activeWorkstreams.length ? `${activeWorkstreams.length} active workstreams` : undefined,
        latestInteractionTimestamp
          ? `Latest interaction: ${latestInteractionTimestamp}`
          : undefined,
      ],
      4
    )
    const runtimeTimeContext = buildKnowledgeTimeContext()
    const sourceTimeContext = buildSourceTimeContext([
      communicationStats?.last_email_contact_at,
      ...recentInteractions.map((interaction) => interaction.timestamp),
      ...openThreads.flatMap((thread) => [thread.first_message_at, thread.last_message_at]),
      ...activeWorkstreams.flatMap((workstream) => [
        workstream.first_thread_at,
        workstream.last_thread_at,
      ]),
      ...tasks.map((task) => task.updated_at),
      ...notes.map((note) => note.updated_at),
      ...calendarEvents.flatMap((event) => [event.start_time, event.end_time]),
    ])

    return {
      recordType: 'contact_latest_status',
      generationMode: 'auto',
      title: `${displayName || primaryEmail || 'Contact'} — Latest Status`,
      statusText: statusLines[0] || null,
      rawText: lines(
        `Contact latest status for: ${displayName || 'Unnamed contact'}`,
        lines(
          'Runtime time context:',
          `- current_time_utc: ${runtimeTimeContext.currentTimeUtc}`,
          `- current_time_local: ${runtimeTimeContext.currentTimeLocal}`,
          `- timezone: ${runtimeTimeContext.timezone}`,
          `- today_date_local: ${runtimeTimeContext.todayDateLocal}`
        ),
        lines(
          'Source time context:',
          `- latest_source_timestamp: ${sourceTimeContext.latestSourceTimestamp || 'n/a'}`,
          `- time_window_start: ${sourceTimeContext.timeWindowStart || 'n/a'}`,
          `- time_window_end: ${sourceTimeContext.timeWindowEnd || 'n/a'}`
        ),
        companyNames.length ? `Companies: ${companyNames.join(', ')}` : null,
        highConfidenceAffiliations.length && companyNames.length === 0
          ? `High-confidence inferred organization affiliations: ${highConfidenceAffiliations.join(', ')}`
          : null,
        inferredCompanyNames.length && companyNames.length === 0
          ? `Repeated organization context: ${inferredCompanyNames
              .filter((name) => !highConfidenceAffiliations.includes(name))
              .join(', ')}`
          : null,
        activeTopics.length
          ? `Current active topics:\n${activeTopics
              .map((value, index) => `${index + 1}. ${value}`)
              .join('\n')}`
          : null,
        openLoopTopics.length
          ? `Current open loops:\n${openLoopTopics
              .map((value, index) => `${index + 1}. ${value}`)
              .join('\n')}`
          : null,
        activeWorkstreams.length
          ? `Active workstreams:\n${activeWorkstreams
              .map(
                (workstream, index) =>
                  `${index + 1}. ${sanitizeContactContextLabel(workstream.title || workstream.purpose_label || undefined) || 'Untitled workstream'} (${workstream.business_stage || 'stage n/a'}, ${workstream.active_state || 'state n/a'}${workstream.waiting_on ? `, waiting on ${workstream.waiting_on}` : ''})`
              )
              .join('\n')}`
          : null,
        openThreads.length
          ? `Open threads:\n${openThreads
              .map(
                (thread, index) =>
                  `${index + 1}. ${sanitizeContactContextLabel(thread.subject_canonical || undefined) || 'Untitled thread'} (${thread.message_count} messages, waiting on ${thread.waiting_on || 'n/a'})${thread.ai_summary ? ` — ${truncate(thread.ai_summary, 140)}` : ''}`
              )
              .join('\n')}`
          : null,
        tasks.filter((task) => task.status !== 'done' && task.status !== 'cancelled').length
          ? `Open linked tasks:\n${tasks
              .filter((task) => task.status !== 'done' && task.status !== 'cancelled')
              .map(
                (task, index) =>
                  `${index + 1}. ${task.title} (${task.status}, ${task.priority}${task.due_date ? `, due ${task.due_date.toISOString().slice(0, 10)}` : ''})`
              )
              .join('\n')}`
          : null,
        notes.length
          ? `Recent linked notes:\n${notes
              .map(
                (note, index) =>
                  `${index + 1}. ${note.title}${note.preview_text ? ` — ${truncate(note.preview_text, 120)}` : ''}`
              )
              .join('\n')}`
          : null,
        calendarEvents.length
          ? `Calendar context:\n${calendarEvents
              .map(
                (event, index) =>
                  `${index + 1}. ${event.title || 'Untitled event'}${event.start_time ? ` (${event.start_time.toISOString()})` : ''}${event.status ? ` — ${event.status}` : ''}`
              )
              .join('\n')}`
          : null,
        recentInteractions.length
          ? `Recent interactions:\n${recentInteractions
              .map(
                (interaction, index) =>
                  `${index + 1}. ${sanitizeContactContextLabel(interaction.subject || undefined) || 'No subject'} (${interaction.direction}, ${interaction.timestamp || 'time n/a'})${interaction.snippet ? ` — ${truncate(interaction.snippet, 140)}` : ''}`
              )
              .join('\n')}`
          : null,
        topGraphEdges.filter((edge) => edge.related_contact_name || edge.related_company_name)
          .length
          ? `Current strongest named graph connections:\n${topGraphEdges
              .filter((edge) => edge.related_contact_name || edge.related_company_name)
              .map(
                (edge, index) =>
                  `${index + 1}. ${edge.related_contact_name || edge.related_company_name || edge.label || edge.node_id} (${edge.node_type}, strength ${edge.relationship_strength_score || 0}, ${edge.thread_count} threads)`
              )
              .join('\n')}`
          : null,
        describeContactMailAggregates(communicationStats)
      ),
      language: contact.preferred_language || null,
      importanceScore: 0.95,
      signalStrength: communicationStats
        ? Math.min(
            1,
            0.4 +
              Math.min(0.2, openThreads.length / 10) +
              Math.min(0.2, activeWorkstreams.length / 10) +
              Math.min(0.1, recentInteractions.length / 10) +
              Math.min(0.1, (communicationStats.graph_edges || 0) / 250)
          )
        : 0.8,
      links,
      evidence,
      metadata: {
        facts: facts.map((value) => ({ label: 'fact', value })),
        communication_stats: communicationStats,
        open_thread_ids: openThreads.map((thread) => thread.id),
        active_workstream_ids: activeWorkstreams.map((workstream) => workstream.id),
        top_cohort_ids: topCohorts.map((cohort) => cohort.id),
        latest_interaction_ids: recentInteractions.map((interaction) => interaction.id),
        graph_connection_labels: topGraphEdges.map((edge) => edge.label || edge.node_id),
        top_task_ids: tasks.map((task) => task.id),
        top_note_ids: notes.map((note) => note.id),
        top_calendar_event_ids: calendarEvents.map((event) => event.id),
        active_topics: activeTopics,
        open_loop_topics: openLoopTopics,
        source_scope: 'contact+communication-status.v1',
        [CONTACT_MAIL_CONTENT_SCOPE_METADATA_KEY]: CONTACT_MAIL_CONTENT_SCOPE_AGGREGATES_ONLY,
        summary_variant: 'latest_status',
        runtime_time_context: runtimeTimeContext,
        source_time_context: sourceTimeContext,
      },
      timeRangeStart: sourceTimeContext.timeWindowStart
        ? new Date(sourceTimeContext.timeWindowStart)
        : null,
      timeRangeEnd: sourceTimeContext.timeWindowEnd
        ? new Date(sourceTimeContext.timeWindowEnd)
        : null,
    }
  }

  private async collectCompanyContext(
    tenantId: string,
    companyId: string
  ): Promise<EntitySourceContext | null> {
    const [company, contacts] = await Promise.all([
      this.db
        .selectFrom('company')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('id', '=', companyId)
        .executeTakeFirst(),
      this.db
        .selectFrom('contact_company as cc')
        .innerJoin('contact as p', 'p.id', 'cc.contact_id')
        .select(['p.id as contact_id', 'p.first_name', 'p.last_name', 'cc.role_title'])
        .where('cc.tenant_id', '=', tenantId)
        .where('cc.company_id', '=', companyId)
        .where('cc.is_current', '=', true)
        .limit(8)
        .execute(),
    ])
    if (!company) return null

    const relatedPeople = contacts.map((row) => `${row.first_name} ${row.last_name}`.trim())
    return {
      recordType: 'company_rollup',
      generationMode: 'auto',
      title: company.name,
      statusText: company.industry ? `Industry: ${company.industry}` : null,
      rawText: lines(
        `Company: ${company.name}`,
        company.industry ? `Industry: ${company.industry}` : null,
        company.website ? `Website: ${company.website}` : null,
        company.size ? `Size: ${company.size}` : null,
        relatedPeople.length ? `Current contacts: ${relatedPeople.join(', ')}` : null,
        company.metadata ? `Metadata: ${JSON.stringify(company.metadata)}` : null
      ),
      language: null,
      importanceScore: 0.8,
      links: [
        {
          entityType: 'company',
          entityId: companyId,
          relationType: 'primary_scope',
          isPrimary: true,
        },
        ...contacts.slice(0, 5).map((row) => ({
          entityType: 'contact',
          entityId: row.contact_id,
          relationType: 'related_entity' as const,
        })),
      ],
      evidence: [
        {
          sourceEntityType: 'company',
          sourceEntityId: companyId,
          evidenceRole: 'primary',
          snippetPreview: truncate(company.website || company.name, 180),
        },
      ],
      metadata: {
        facts: joinList([
          company.name,
          company.industry || undefined,
          company.website || undefined,
        ]).map((value) => ({ label: 'fact', value })),
      },
    }
  }

  private async collectExternalContactContext(
    tenantId: string,
    externalContactId: string
  ): Promise<EntitySourceContext | null> {
    const externalContact = await this.db
      .selectFrom('external_contact')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', externalContactId)
      .executeTakeFirst()

    if (!externalContact) return null

    const emailList = Array.isArray(externalContact.emails)
      ? externalContact.emails
          .map((entry) => {
            if (typeof entry === 'string') return entry
            if (
              entry &&
              typeof entry === 'object' &&
              typeof (entry as Record<string, unknown>).email === 'string'
            ) {
              return String((entry as Record<string, unknown>).email)
            }
            return null
          })
          .filter((value): value is string => Boolean(value))
      : []

    const displayName =
      externalContact.display_name ||
      [externalContact.given_name, externalContact.family_name].filter(Boolean).join(' ').trim() ||
      emailList[0] ||
      externalContact.org_name ||
      'External contact'

    return {
      recordType: 'contact_rollup',
      generationMode: 'auto',
      title: displayName,
      statusText: externalContact.org_name ? `Organization: ${externalContact.org_name}` : null,
      rawText: lines(
        `External contact: ${displayName}`,
        externalContact.org_name ? `Organization: ${externalContact.org_name}` : null,
        externalContact.job_title ? `Role: ${externalContact.job_title}` : null,
        emailList.length ? `Emails: ${emailList.join(', ')}` : null,
        externalContact.ai_summary ? `Existing AI summary: ${externalContact.ai_summary}` : null,
        externalContact.ai_action_items
          ? `Existing AI action items: ${JSON.stringify(externalContact.ai_action_items)}`
          : null
      ),
      language: null,
      importanceScore: 0.64,
      signalStrength: externalContact.ai_summary ? 0.78 : 0.52,
      confidenceScore: 0.58,
      links: [
        {
          entityType: 'external_contact',
          entityId: externalContactId,
          relationType: 'primary_scope',
          isPrimary: true,
        },
      ],
      evidence: [
        {
          sourceEntityType: 'external_contact',
          sourceEntityId: externalContactId,
          evidenceRole: 'primary',
          snippetPreview: truncate(externalContact.ai_summary || displayName, 180),
        },
      ],
      metadata: {
        facts: joinList([displayName, externalContact.org_name || undefined, ...emailList]).map(
          (value) => ({ label: 'fact', value })
        ),
        legacy_external_contact: true,
      },
    }
  }

  private async collectHatContext(
    tenantId: string,
    hatId: string
  ): Promise<EntitySourceContext | null> {
    const [hat, initiatives] = await Promise.all([
      this.db
        .selectFrom('hats')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('id', '=', hatId)
        .executeTakeFirst(),
      this.db
        .selectFrom('initiative')
        .select(['id', 'name'])
        .where('tenant_id', '=', tenantId)
        .where('hat_id', '=', hatId)
        .where('archived_at', 'is', null)
        .limit(8)
        .execute(),
    ])
    if (!hat) return null
    return {
      recordType: 'hat_rollup',
      generationMode: 'auto',
      title: hat.name,
      statusText: hat.is_default ? 'Default hat' : null,
      rawText: lines(
        `Hat: ${hat.name}`,
        hat.description ? `Description: ${hat.description}` : null,
        hat.prompt_fragment ? `Prompt fragment: ${hat.prompt_fragment}` : null,
        initiatives.length ? `Initiatives: ${initiatives.map((row) => row.name).join(', ')}` : null
      ),
      language: null,
      importanceScore: 0.85,
      links: [
        { entityType: 'hat', entityId: hatId, relationType: 'primary_scope', isPrimary: true },
        ...initiatives.slice(0, 5).map((row) => ({
          entityType: 'initiative',
          entityId: row.id,
          relationType: 'related_entity' as const,
        })),
      ],
      evidence: [
        {
          sourceEntityType: 'hat',
          sourceEntityId: hatId,
          evidenceRole: 'primary',
          snippetPreview: truncate(hat.description || hat.name, 180),
        },
      ],
    }
  }

  private async collectInitiativeContext(
    tenantId: string,
    initiativeId: string
  ): Promise<EntitySourceContext | null> {
    const [initiative, goals, deliverables] = await Promise.all([
      this.db
        .selectFrom('initiative')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('id', '=', initiativeId)
        .executeTakeFirst(),
      this.db
        .selectFrom('initiative_goal')
        .select(['title', 'status'])
        .where('initiative_id', '=', initiativeId)
        .limit(8)
        .execute(),
      this.db
        .selectFrom('initiative_deliverable')
        .select(['title', 'status'])
        .where('initiative_id', '=', initiativeId)
        .limit(8)
        .execute(),
    ])
    if (!initiative) return null
    return {
      recordType: 'initiative_rollup',
      generationMode: 'auto',
      title: initiative.name,
      statusText: `Status: ${initiative.status}`,
      rawText: lines(
        `Initiative: ${initiative.name}`,
        initiative.definition ? `Definition: ${initiative.definition}` : null,
        initiative.notes ? `Notes: ${initiative.notes}` : null,
        `Status: ${initiative.status}`,
        initiative.type ? `Type: ${initiative.type}` : null,
        goals.length
          ? `Goals: ${goals.map((row) => `${row.title} (${row.status || 'n/a'})`).join(', ')}`
          : null,
        deliverables.length
          ? `Deliverables: ${deliverables.map((row) => `${row.title} (${row.status || 'n/a'})`).join(', ')}`
          : null
      ),
      language: null,
      importanceScore: 0.8,
      links: [
        {
          entityType: 'initiative',
          entityId: initiativeId,
          relationType: 'primary_scope',
          isPrimary: true,
        },
        { entityType: 'hat', entityId: initiative.hat_id, relationType: 'related_entity' },
      ],
      evidence: [
        {
          sourceEntityType: 'initiative',
          sourceEntityId: initiativeId,
          evidenceRole: 'primary',
          snippetPreview: truncate(initiative.definition || initiative.name, 180),
        },
      ],
      metadata: {
        facts: goals.slice(0, 5).map((goal) => ({ goal: goal.title, status: goal.status })),
      },
    }
  }

  private async collectTaskContext(
    tenantId: string,
    taskId: string
  ): Promise<EntitySourceContext | null> {
    const task = await this.db
      .selectFrom('task')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', taskId)
      .executeTakeFirst()
    if (!task) return null
    return {
      recordType: 'task_rollup',
      generationMode: 'auto',
      title: task.title,
      statusText: `Status: ${task.status}`,
      rawText: lines(
        `Task: ${task.title}`,
        task.description ? `Description: ${task.description}` : null,
        `Status: ${task.status}`,
        task.priority ? `Priority: ${task.priority}` : null,
        task.due_date ? `Due date: ${task.due_date.toISOString()}` : null
      ),
      language: null,
      importanceScore: 0.72,
      links: [
        { entityType: 'task', entityId: taskId, relationType: 'primary_scope', isPrimary: true },
        ...(task.initiative_id
          ? [
              {
                entityType: 'initiative',
                entityId: task.initiative_id,
                relationType: 'related_entity' as const,
              },
            ]
          : []),
        ...(task.hat_id
          ? [{ entityType: 'hat', entityId: task.hat_id, relationType: 'related_entity' as const }]
          : []),
      ],
      evidence: [
        {
          sourceEntityType: 'task',
          sourceEntityId: taskId,
          evidenceRole: 'primary',
          snippetPreview: truncate(task.description || task.title, 180),
        },
      ],
    }
  }

  private async collectCalendarEventContext(
    tenantId: string,
    eventId: string,
    userId?: string | null
  ): Promise<EntitySourceContext | null> {
    const event = await this.db
      .selectFrom('calendar_event')
      .selectAll()
      .where('id', '=', eventId)
      .where(knowledgeCalendarEventSql('calendar_event', tenantId, userId))
      .executeTakeFirst()
    if (!event) return null
    const attendees = await this.db
      .selectFrom('calendar_attendee')
      .select(['name', 'email'])
      .where('calendar_event_id', '=', event.id)
      .limit(12)
      .execute()
    return {
      recordType: 'calendar_event_summary',
      generationMode: 'auto',
      title: event.title || 'Calendar event',
      statusText: event.status ? `Status: ${event.status}` : null,
      rawText: lines(
        `Calendar event: ${event.title || 'Untitled event'}`,
        event.description ? `Description: ${event.description}` : null,
        event.location ? `Location: ${event.location}` : null,
        event.start_time ? `Starts: ${event.start_time.toISOString()}` : null,
        event.end_time ? `Ends: ${event.end_time.toISOString()}` : null,
        attendees.length
          ? `Attendees: ${attendees.map((row) => row.name || row.email || 'Unknown').join(', ')}`
          : null
      ),
      language: null,
      importanceScore: 0.7,
      links: [
        {
          entityType: 'calendar_event',
          entityId: eventId,
          relationType: 'primary_scope',
          isPrimary: true,
        },
      ],
      evidence: [
        {
          sourceEntityType: 'calendar_event',
          sourceEntityId: eventId,
          evidenceRole: 'primary',
          snippetPreview: truncate(event.description || event.title || 'Calendar event', 180),
        },
      ],
      timeRangeStart: event.start_time,
      timeRangeEnd: event.end_time,
    }
  }

  private async collectNoteContext(
    tenantId: string,
    noteId: string
  ): Promise<EntitySourceContext | null> {
    const note = await this.db
      .selectFrom('notes')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', noteId)
      .executeTakeFirst()
    if (!note) return null
    return {
      recordType: 'note_digest',
      generationMode: 'auto',
      title: note.title,
      statusText: `Status: ${note.status}`,
      rawText: lines(
        `Note: ${note.title}`,
        note.preview_text ? `Preview: ${note.preview_text}` : null
      ),
      language: null,
      importanceScore: note.pinned ? 0.75 : 0.55,
      links: [
        { entityType: 'note', entityId: noteId, relationType: 'primary_scope', isPrimary: true },
      ],
      evidence: [
        {
          sourceEntityType: 'note',
          sourceEntityId: noteId,
          evidenceRole: 'primary',
          snippetPreview: truncate(note.preview_text || note.title, 180),
        },
      ],
    }
  }

  private async collectAssetContext(
    tenantId: string,
    assetId: string
  ): Promise<EntitySourceContext | null> {
    const asset = await this.db
      .selectFrom('assets')
      .where('work_capture_id', 'is', null)
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', assetId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!asset) return null
    // A mail attachment's extracted text is mail content (issue 1298).
    if (await isMailDerivedAsset(this.db, tenantId, assetId)) return null
    const currentVersion = await this.db
      .selectFrom('asset_versions')
      .select(['id'])
      .where('asset_id', '=', assetId)
      .where('version_number', '=', asset.current_version)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    const assetText = currentVersion
      ? await this.db
          .selectFrom('asset_text')
          .selectAll()
          .where('asset_version_id', '=', currentVersion.id)
          .executeTakeFirst()
      : null

    if (asset.no_ai_usage) return null

    return {
      recordType: 'asset_digest',
      generationMode: 'auto',
      title: asset.title || asset.original_filename,
      statusText: `Status: ${asset.status}`,
      rawText: lines(
        `Asset: ${asset.title || asset.original_filename}`,
        asset.description ? `Description: ${asset.description}` : null,
        `MIME: ${asset.mime}`,
        assetText?.text_plain ? `Extracted text: ${assetText.text_plain}` : null
      ),
      language: null,
      importanceScore: 0.65,
      links: [
        { entityType: 'asset', entityId: assetId, relationType: 'primary_scope', isPrimary: true },
      ],
      evidence: [
        {
          sourceEntityType: 'asset',
          sourceEntityId: assetId,
          evidenceRole: 'primary',
          snippetPreview: truncate(
            assetText?.text_plain || asset.description || asset.original_filename,
            180
          ),
        },
      ],
    }
  }

  private async collectKnowledgeFragmentContext(
    tenantId: string,
    fragmentId: string
  ): Promise<EntitySourceContext | null> {
    const fragment = await this.db
      .selectFrom('knowledge_fragment')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fragmentId)
      .executeTakeFirst()
    if (!fragment) return null

    const title = truncate(fragment.content.split(/\n+/)[0] || 'Manual fragment', 120)
    return {
      recordType: 'manual_fragment',
      generationMode: 'manual',
      title,
      statusText: fragment.scope ? `Scope: ${fragment.scope}` : null,
      rawText: fragment.content,
      language: null,
      importanceScore: fragment.importance_score,
      signalStrength: 0.95,
      confidenceScore: 0.92,
      links: [
        {
          entityType: 'knowledge_fragment',
          entityId: fragmentId,
          relationType: 'primary_scope',
          isPrimary: true,
        },
        ...(fragment.reference_id
          ? [
              {
                entityType:
                  fragment.scope === 'contact'
                    ? 'contact'
                    : fragment.scope === 'project'
                      ? 'project'
                      : 'interaction',
                entityId: fragment.reference_id,
                relationType: 'related_entity' as const,
              },
            ]
          : []),
      ],
      evidence: [
        {
          sourceEntityType: 'knowledge_fragment',
          sourceEntityId: fragmentId,
          evidenceRole: 'primary',
          snippetPreview: truncate(fragment.content, 180),
        },
      ],
      metadata: { legacy_scope: fragment.scope, legacy_source: fragment.source },
    }
  }
}

let knowledgeGenerationServiceInstance: KnowledgeGenerationService | null = null

export function getKnowledgeGenerationService(): KnowledgeGenerationService {
  if (!knowledgeGenerationServiceInstance) {
    knowledgeGenerationServiceInstance = new KnowledgeGenerationService()
  }
  return knowledgeGenerationServiceInstance
}
