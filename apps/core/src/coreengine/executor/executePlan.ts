import { listSentEmailOnboardingPage } from '../../db/repositories/emailMessage'
import { getEmailThreadSubjectDetails } from '../../db/repositories/emailMessage'
import { getLatestEmailThreadExcerpt } from '../../db/repositories/emailMessage'
import crypto from 'crypto'
import { getDatabase } from '../../config/database'
import { decodeHtmlEntities } from '../../utils/decodeHtmlEntities'
import { proposalService } from '../../services/ProposalService'
import { taskService } from '../../services/TaskService'
import { assertQuestionTagKept } from '../../services/work/ownerDecides'
import { assertOwnDecisionAction, guestOfChatTurn } from '../../services/GuestAccessService'
import { acceptFlorenceEmailFollowup } from './FlorenceEmailFollowupAcceptance'
import { TaskResponsibilityMandateReadAdapter } from '../../coordination/shared-work/responsibilityReadAdapter'
import { projectTaskSessionEvidence } from '../../coordination/read-model/taskResponsibilityReadModel'
import { loadTaskArtifactRefPresentation } from '../../services/taskArtifactBridge'
import { noteService } from '../../services/NoteService'
import { executeCalendarProviderWrite } from './calendarProviderWrites'
import { executeEmailDraftCreate } from './emailDraftAction'
import { getKnowledgeJobService } from '../../services/KnowledgeJobService'
import { boardScopeInputFromWire, boardService } from '../../services/BoardService'
import { boardMembershipService } from '../../services/BoardMembershipService'
import { boardTaskStatusService } from '../../services/BoardTaskStatusService'
import { boardTaxonomyService } from '../../services/BoardTaxonomyService'
import { boardItemMoveService } from '../../services/BoardItemMoveService'
import { boardManifestApplyService } from '../../services/BoardManifestApplyService'
import type { BoardViewPrincipalContext } from '../../services/BoardViewConfigService'
import { type EntitySchemaActor, entitySchemaService } from '../../services/EntitySchemaService'
import { entityValueService } from '../../services/EntityValueService'
import { assetService } from '../../services/AssetService'
import { taskContextService } from '../../services/TaskContextService'
import { initiativeService } from '../../services/InitiativeService'
import { initiativeDeliverableService } from '../../services/InitiativeDeliverableService'
import { automationService } from '../../services/AutomationService'
import { agentService } from '../../services/AgentService'
import { workItemService } from '../../services/WorkItemService'
import { approvalService } from '../../services/ApprovalService'
import { chatService } from '../../services/ChatService'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { chatTurnLifecycleService } from '../../services/chat/ChatTurnLifecycleService'
import { hatContextHubService } from '../../services/HatContextHubService'
import { hatInjectionService } from '../../services/HatInjectionService'
import { agentRuntimeService } from '../../services/AgentRuntimeService'
import { preparedWorkspaceService } from '../../services/PreparedWorkspaceService'
import { preparedObjectRegistrationService } from '../../services/prepared-metadata'
import { searchService } from '../../services/SearchService'
import { sentContactIntelligenceService } from '../../services/SentContactIntelligenceService'
import { contactService } from '../../services/ContactService'
import { companyService } from '../../services/CompanyService'
import { executeCompanyWriteAction } from './companyWriteActions'
import { integrationAccountService, isMailEnabled } from '../../services/IntegrationAccountService'
import { externalSyncService } from '../../services/ExternalSyncService'
import { projectService } from '../../services/ProjectService'
import type { RequestActorContext } from '../../services/logging/types'
import {
  boardManifestApplyExecutionAllowed,
  boardSchemaAuthoringExecutionAllowed,
  type BoardSchemaChatRequestContext,
} from '../policy/boardSchemaApproval'
import { OperationError } from '../../utils/errors'
import { sql } from 'kysely'
import { env } from '../../config/env'
import { isTenantAllowedByCanary } from '../../heartbeat/rollout'
import { emitTeamRewired } from '../registry/teamRegistry'
import { incrementCoreRuntimeMetric } from '../metrics/runtimeMetrics'
import { browserRunnerSupervisor } from '../../services/browser/BrowserRunnerSupervisor'
import type {
  CoreEngineCommand,
  CoreEngineLink,
  CoreEngineExecution,
  CoreGate,
  CoreSystemAction,
  CompanySetupTaskContext,
  PreloadedChatThread,
  CanonicalChatRunCommitAuthority,
  CoreEngineRequestContext,
  ResolvedCoreContext,
} from '../types'
import type { CoreActionPlan } from '../planner/actionSchemas'
import type { ToolBrokerControlledWriteActionResult } from './ToolBrokerControlledWriteAction'

interface ExtractedPageSnapshot {
  url: string
  domain: string
  title: string | null
  snippet: string
  content_excerpt: string
  fetched_at: string
  status: 'ok' | 'error'
  error?: string
}

export interface ExecutePlanResult {
  execution: CoreEngineExecution
  system_actions: CoreSystemAction[]
  links: CoreEngineLink[]
  data: unknown[]
  assistant_text?: string
  runtime_authority?: { step_id: string; step_settled: true }
}

let chatThreadColumnsPromise: Promise<Set<string>> | null = null

async function loadChatThreadColumns(): Promise<Set<string>> {
  if (!chatThreadColumnsPromise) {
    chatThreadColumnsPromise = sql<{ column_name: string }>`
      SELECT column_name
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'chat_threads'
    `
      .execute(getDatabase())
      .then((result) => new Set(result.rows.map((row) => row.column_name)))
      .catch(() => new Set<string>())
  }
  return chatThreadColumnsPromise
}

async function buildSafeChatThreadUpdate(
  updateData: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const columns = await loadChatThreadColumns()
  const safeUpdate: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(updateData)) {
    if (key === 'updated_at' || columns.has(key)) {
      safeUpdate[key] = value
    }
  }
  return safeUpdate
}

function toActorContext(
  context: ResolvedCoreContext,
  traceId: string,
  source: string
): RequestActorContext {
  return {
    traceId,
    actorType: context.actor.type === 'agent' ? 'ai_employee' : context.actor.type,
    actorId: context.actor.id,
    principalUserId: resolveCalendarOwnerId(context),
    source,
    tenantId: context.tenant_id,
    ip: null,
    userAgent: null,
  }
}

function objectRefSourceKindForCoreActor(context: ResolvedCoreContext) {
  if (context.actor.type === 'user') return 'user_created'
  if (context.actor.type === 'agent') return 'agent_created'
  return 'system_created'
}

interface CalendarEntrySnapshot {
  id: string
  title: string | null
  location: string | null
  start_time: Date | null
  start_date: string | null
  status: string
  created_at: Date
}

interface TaskSummarySnapshot {
  id: string
  title: string
  status: string
  created_at: Date
}

interface EmailThreadSummarySnapshot {
  id: string
  subject_display?: string | null
  subject_norm: string | null
  last_message_at: Date
  message_count: number
  ai_summary: string | null
  ai_action_items: unknown
}

type WorkspaceBriefDomain = 'tasks' | 'mails' | 'schedules'

function resolveCalendarOwnerId(context: ResolvedCoreContext): string | null {
  if (context.principal.type === 'human') {
    return context.principal.id
  }
  if (context.actor.type === 'user') {
    return context.actor.id
  }
  return null
}

function formatCalendarEntryLabel(entry: CalendarEntrySnapshot): string {
  const title = entry.title?.trim() || '(Untitled event)'
  const when =
    entry.start_time?.toISOString() ||
    (entry.start_date ? `${entry.start_date}T00:00:00.000Z` : entry.created_at.toISOString())
  return `${title} (${when})`
}

function formatCalendarEntriesAssistantText(
  entries: CalendarEntrySnapshot[],
  limit: number
): string {
  if (entries.length === 0) {
    return `No new calendar entries found in your last ${limit} items.`
  }

  const lines = entries
    .map((entry, index) => `${index + 1}. ${formatCalendarEntryLabel(entry)}`)
    .join('\n')
  return `Last ${entries.length} new calendar entries:\n${lines}`
}

function formatBriefTime(value: Date | string | null | undefined): string {
  if (!value) {
    return 'time unknown'
  }
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) {
    return 'time unknown'
  }
  const now = new Date()
  const showYear = date.getUTCFullYear() !== now.getUTCFullYear()
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: '2-digit',
    ...(showYear ? { year: 'numeric' } : {}),
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'UTC',
  }).format(date)
}

function normalizeBriefTitle(value: string | null | undefined): string {
  const text = value?.trim()
  if (!text) return '(No subject)'
  return text.length > 120 ? `${text.slice(0, 117)}...` : text
}

function formatWorkspaceBriefAssistantText(params: {
  domains: WorkspaceBriefDomain[]
  tasks: TaskSummarySnapshot[]
  mailThreads: EmailThreadSummarySnapshot[]
  calendarEntries: CalendarEntrySnapshot[]
  limit: number
}): string {
  const sections: string[] = []
  const glanceParts: string[] = []

  if (params.domains.includes('mails')) {
    glanceParts.push(`${params.mailThreads.length} emails`)
  }
  if (params.domains.includes('schedules')) {
    glanceParts.push(`${params.calendarEntries.length} schedules`)
  }
  if (params.domains.includes('tasks')) {
    glanceParts.push(`${params.tasks.length} tasks`)
  }
  sections.push(`At a glance: ${glanceParts.join(', ') || 'no recent workspace items found'}.`)

  if (params.domains.includes('tasks')) {
    const taskSection =
      params.tasks.length === 0
        ? '- No recent tasks found.'
        : params.tasks
            .map(
              (task, index) =>
                `${index + 1}. ${task.title} [${humanizeTaskStatus(task.status)}] (${formatBriefTime(task.created_at)})`
            )
            .join('\n')
    sections.push(`Latest tasks (max ${params.limit}):\n${taskSection}`)
  }

  if (params.domains.includes('mails')) {
    const now = Date.now()
    const importantMails = params.mailThreads
      .map((thread) => {
        const subject = (thread.subject_norm || '').toLowerCase()
        const reasons: string[] = []
        let score = 0
        if (
          /\b(urgent|asap|important|action required|deadline|invoice|payment|follow up)\b/i.test(
            subject
          )
        ) {
          score += 3
          reasons.push('urgent/action keyword')
        }
        const ageMs = Math.max(0, now - thread.last_message_at.getTime())
        if (ageMs <= 1000 * 60 * 60 * 48) {
          score += 2
          reasons.push('very recent')
        } else if (ageMs <= 1000 * 60 * 60 * 24 * 7) {
          score += 1
          reasons.push('recent')
        }
        const actionItemsCount = Array.isArray(thread.ai_action_items)
          ? thread.ai_action_items.length
          : 0
        if (actionItemsCount > 0) {
          score += Math.min(2, actionItemsCount)
          reasons.push(`action items: ${actionItemsCount}`)
        }
        if (thread.ai_summary && thread.ai_summary.trim().length > 0) {
          score += 1
          reasons.push('ai summary available')
        }
        return { thread, score, reasons }
      })
      .sort(
        (a, b) =>
          b.score - a.score ||
          b.thread.last_message_at.getTime() - a.thread.last_message_at.getTime()
      )
      .filter((row) => row.score > 0)
      .slice(0, 3)
    const importantSection =
      importantMails.length === 0
        ? 'Priority signal: no high-signal mail stood out.'
        : `Important now:\n${importantMails
            .map((row, index) => {
              const subject = normalizeBriefTitle(row.thread.subject_norm)
              const reasons = row.reasons.join(', ')
              return `${index + 1}. ${subject} (${formatBriefTime(row.thread.last_message_at)}) - ${reasons}`
            })
            .join('\n')}`
    const mailSection =
      params.mailThreads.length === 0
        ? '- No recent emails found.'
        : params.mailThreads
            .map((thread, index) => {
              const subject = normalizeBriefTitle(thread.subject_norm)
              return `${index + 1}. ${subject} (${formatBriefTime(thread.last_message_at)})`
            })
            .join('\n')

    sections.push(`${importantSection}\n\nLatest emails (max ${params.limit}):\n${mailSection}`)
  }

  if (params.domains.includes('schedules')) {
    const scheduleSection =
      params.calendarEntries.length === 0
        ? '- No recent schedules found.'
        : params.calendarEntries
            .map((entry, index) => {
              const title = normalizeBriefTitle(entry.title)
              const when = formatBriefTime(entry.start_time ?? entry.created_at)
              return `${index + 1}. ${title} (${when})`
            })
            .join('\n')
    sections.push(`Latest schedules (max ${params.limit}):\n${scheduleSection}`)
  }

  return sections.join('\n\n')
}

function formatEmailQuickInfoAssistantText(input: {
  subjectQuery: string
  thread: EmailThreadSummarySnapshot | null
}): string {
  if (!input.thread) {
    return `I could not find a recent mail thread matching "${input.subjectQuery}".`
  }

  const subject = input.thread.subject_norm?.trim() || '(No subject)'
  const summary =
    input.thread.ai_summary?.trim() || 'No AI summary is available yet for this thread.'
  const actionItems = Array.isArray(input.thread.ai_action_items)
    ? (input.thread.ai_action_items as unknown[])
    : []
  const actionItemsText =
    actionItems.length === 0
      ? 'No extracted action items.'
      : `Action items: ${actionItems
          .slice(0, 3)
          .map((item) => String(item))
          .join(' | ')}`

  return `Quick info:\n- Subject: ${subject}\n- Last message: ${input.thread.last_message_at.toISOString()}\n- Messages: ${input.thread.message_count}\n- Summary: ${summary}\n- ${actionItemsText}`
}

function formatEmailBodyExcerptAssistantText(input: {
  subjectQuery?: string
  latest?: boolean
  thread: EmailThreadSummarySnapshot | null
  message: {
    subject: string
    sent_at: Date | null
    received_at: Date | null
    snippet: string | null
    body_text: string | null
  } | null
  candidates?: Array<{ subject_norm: string | null }>
}): string {
  if (!input.thread || !input.message) {
    if (input.subjectQuery) {
      if (Array.isArray(input.candidates) && input.candidates.length > 0) {
        const previews = input.candidates
          .slice(0, 3)
          .map((row) => row.subject_norm || '(No subject)')
          .join(' | ')
        return `I could not find mail content for "${input.subjectQuery}". Possible matches: ${previews}`
      }
      return `I could not find mail content for "${input.subjectQuery}".`
    }
    if (input.latest) {
      return 'I could not resolve "latest email" from this chat context. Please provide a subject or thread id.'
    }
    return 'I could not find recent mail content to show.'
  }

  const subject =
    input.message.subject?.trim() || input.thread.subject_norm?.trim() || '(No subject)'
  const at = input.message.received_at || input.message.sent_at || input.thread.last_message_at
  const raw = (input.message.body_text || input.message.snippet || '').trim()
  const excerpt = raw.length > 1200 ? `${raw.slice(0, 1200).trim()}...` : raw
  const safeExcerpt = excerpt || '(No readable body text available for this message.)'

  return `Email content excerpt:\n- Subject: ${subject}\n- Time: ${at.toISOString()}\n\n${safeExcerpt}`
}

function normalizeTaskTitleForChat(title: string): string {
  const trimmed = title.trim()
  const withoutInfinitivePrefix = trimmed.replace(/^to\s+/i, '')
  const withoutTerminalPunctuation = withoutInfinitivePrefix.replace(/[.!?]\s*$/, '')
  const cleaned = withoutTerminalPunctuation.trim()
  return cleaned || trimmed
}

function humanizeTaskStatus(status: string): string {
  switch (status) {
    case 'todo':
      return 'To Do'
    case 'in_progress':
      return 'In Progress'
    case 'review':
      return 'Review'
    case 'done':
      return 'Done'
    case 'cancelled':
      return 'Cancelled'
    case 'backlog':
    default:
      return 'Backlog'
  }
}

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

function stripHtml(value: string): string {
  return normalizeWhitespace(
    value
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
  )
}

function extractTitleFromHtml(html: string): string | null {
  const match = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
  if (!match) return null
  const title = stripHtml(match[1] || '')
  return title.length > 0 ? title.slice(0, 300) : null
}

function extractSnippet(text: string, maxLength: number): string {
  const normalized = normalizeWhitespace(text)
  if (!normalized) return ''
  return normalized.length > maxLength ? `${normalized.slice(0, maxLength - 3)}...` : normalized
}

function buildOnboardingSeedQueries(input: {
  contactName: string
  legalName: string
  industry: string
  website: string
  roleTitle: string
  limit: number
}): string[] {
  const { contactName, legalName, industry, website, roleTitle, limit } = input
  return Array.from(
    new Set(
      [
        contactName ? `${contactName} ${legalName}` : null,
        contactName && roleTitle ? `${contactName} ${roleTitle}` : null,
        contactName ? `${contactName} LinkedIn` : null,
        legalName ? `${legalName} company profile` : null,
        legalName ? `${legalName} services` : null,
        legalName ? `${legalName} products` : null,
        legalName ? `${legalName} offerings` : null,
        legalName ? `${legalName} case studies` : null,
        legalName ? `${legalName} customers` : null,
        legalName ? `${legalName} references` : null,
        legalName ? `${legalName} reviews` : null,
        legalName ? `${legalName} competitors` : null,
        legalName ? `${legalName} alternatives` : null,
        legalName ? `${legalName} pricing` : null,
        legalName && industry ? `${legalName} ${industry}` : null,
        legalName && industry ? `${legalName} ${industry} competitors` : null,
        industry ? `${industry} market leaders` : null,
        industry ? `${industry} trends 2026` : null,
        website ? `${website} about` : null,
        website ? `${website} team` : null,
        website ? `${website} imprint` : null,
      ].filter((item): item is string => Boolean(item && item.trim().length > 0))
    )
  ).slice(0, Math.max(1, limit))
}

function safeUrlDomain(rawUrl: string): string | null {
  try {
    return new URL(rawUrl).hostname.toLowerCase()
  } catch {
    return null
  }
}

async function fetchAndExtractPage(url: string, maxChars: number): Promise<ExtractedPageSnapshot> {
  const domain = safeUrlDomain(url) || 'unknown'
  try {
    const response = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      headers: {
        'User-Agent': 'SARA-HatResearchBot/1.0 (+https://getsara.pro)',
      },
    })
    if (!response.ok) {
      return {
        url,
        domain,
        title: null,
        snippet: '',
        content_excerpt: '',
        fetched_at: new Date().toISOString(),
        status: 'error',
        error: `HTTP ${response.status}`,
      }
    }
    const html = await response.text()
    const title = extractTitleFromHtml(html)
    const text = stripHtml(html)
    const contentExcerpt = extractSnippet(text, maxChars)
    return {
      url,
      domain,
      title,
      snippet: extractSnippet(text, 240),
      content_excerpt: contentExcerpt,
      fetched_at: new Date().toISOString(),
      status: 'ok',
    }
  } catch (error) {
    return {
      url,
      domain,
      title: null,
      snippet: '',
      content_excerpt: '',
      fetched_at: new Date().toISOString(),
      status: 'error',
      error: error instanceof Error ? error.message : 'fetch_failed',
    }
  }
}

function scoreEvidenceItem(
  item: Record<string, unknown>,
  options?: { firstPartyDomains?: Set<string>; firstPartyUrls?: Set<string> }
): number {
  const url = typeof item.url === 'string' ? item.url : ''
  const domain = safeUrlDomain(url) || (typeof item.domain === 'string' ? item.domain : '')
  const sourceType = typeof item.source_type === 'string' ? item.source_type : ''
  const sourceOrigin = typeof item.source_origin === 'string' ? item.source_origin : ''
  const snippet = typeof item.snippet === 'string' ? item.snippet : ''
  const contentExcerpt = typeof item.content_excerpt === 'string' ? item.content_excerpt : ''
  const title = typeof item.title === 'string' ? item.title : ''
  const corpus = `${title} ${snippet} ${contentExcerpt}`.toLowerCase()

  const isLinkedInAuthNoise =
    domain.includes('linkedin.com') &&
    (corpus.includes('sign up') ||
      corpus.includes('join linkedin') ||
      corpus.includes('skip to main content') ||
      corpus.includes('cookie policy') ||
      corpus.includes('user agreement') ||
      corpus.includes('already on linkedin') ||
      corpus.includes('agree & join') ||
      corpus.includes('http 999') ||
      corpus.includes(' 999'))

  const isLinkedInDirectoryPage =
    domain.includes('linkedin.com') && (url.includes('/pub/dir/') || url.includes('/pub/'))

  const hasStructuredCompanySignals =
    corpus.includes('company size') ||
    corpus.includes('industry') ||
    corpus.includes('headquarters') ||
    corpus.includes('employees') ||
    corpus.includes('website')

  // Source-aware baseline so first-party websites are not treated like generic SERP rows.
  let score =
    sourceType === 'website'
      ? 65
      : sourceType === 'linkedin'
        ? 60
        : sourceType === 'email_sent'
          ? 52
          : sourceType === 'search_result'
            ? 40
            : 45

  if (url.includes('linkedin.com')) score += 10
  if (sourceOrigin === 'hat_primary_website') score += 20
  if (sourceOrigin === 'hat_link') score += 12
  if (sourceOrigin === 'hat_linkedin') score += 8

  if (options?.firstPartyDomains?.has(domain)) score += 12
  if (url && options?.firstPartyUrls?.has(url)) score += 10

  if (snippet.length > 80) score += 10
  if (contentExcerpt.length > 300) score += 20
  if (contentExcerpt.length > 1200) score += 10
  if (hasStructuredCompanySignals) score += 8

  if (isLinkedInDirectoryPage) score -= 25
  if (isLinkedInAuthNoise) score -= 55

  return Math.max(0, Math.min(100, score))
}

type HatOnboardingStageKey =
  | 'context'
  | 'seed_queries'
  | 'web_search'
  | 'extract_pages'
  | 'extract_linkedin'
  | 'extract_linkedin_playwright'
  | 'sent_incoming_map'
  | 'language_keyword_extract'
  | 'hat_initiative_task_hints'
  | 'contact_candidate_generate'
  | 'association_upsert'
  | 'normalize_evidence'
  | 'summarize'

type SentMailOnboardingWindow = '6m' | '1y' | '2y' | '3y' | 'all'
const HAT_SENT_MAIL_ONBOARDING_V1_TRIGGER = 'page.hat.button:run-hat-sent-mail-onboarding-v1'
const HAT_SENT_CONTACT_INTELLIGENCE_V1_TRIGGER =
  'page.hat.button:run-hat-sent-contact-intelligence-v1'

type SentEmailOnboardingRow = {
  id: string
  subject: string
  snippet: string | null
  body_text: string | null
  sent_at: Date | null
  received_at: Date | null
  from_addr: unknown
  to_addrs: unknown
  cc_addrs: unknown
  bcc_addrs: unknown
}

type SentEmailOnboardingItem = {
  message_id: string
  sent_at: string | null
  from_email: string | null
  to_recipients: unknown
  cc_recipients: unknown
  bcc_recipients: unknown
  recipient_email: string | null
  recipient_domain: string | null
  subject: string
  snippet: string
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function normalizeEmailAddress(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase()
  return normalized.length > 0 ? normalized : null
}

function extractEmailAddress(value: unknown): string | null {
  if (!value) return null
  if (typeof value === 'string') return normalizeEmailAddress(value)
  if (Array.isArray(value)) {
    for (const item of value) {
      const fromArray = extractEmailAddress(item)
      if (fromArray) return fromArray
    }
    return null
  }
  if (typeof value === 'object') {
    const row = value as Record<string, unknown>
    const direct = normalizeEmailAddress(row.email)
    if (direct) return direct
    const alternate =
      normalizeEmailAddress(row.address) ||
      normalizeEmailAddress(row.value) ||
      normalizeEmailAddress(row.raw)
    if (alternate) return alternate
  }
  return null
}

function extractEmailAddressList(value: unknown): string[] {
  if (!value) return []
  if (Array.isArray(value)) {
    const values = value
      .map((entry) => extractEmailAddress(entry))
      .filter((entry): entry is string => Boolean(entry))
    return Array.from(new Set(values))
  }
  const single = extractEmailAddress(value)
  return single ? [single] : []
}

function resolveEmailFilterList(value: unknown): string[] {
  if (Array.isArray(value)) {
    const normalized = value
      .flatMap((item) => resolveEmailFilterList(item))
      .filter((item): item is string => item.length > 0)
    return Array.from(new Set(normalized))
  }
  if (typeof value !== 'string') return []
  const tokens = value
    .split(/[,\n;]+/g)
    .map((item) => normalizeEmailAddress(item))
    .filter((item): item is string => Boolean(item))
  return Array.from(new Set(tokens))
}

function resolveTextFilterList(value: unknown): string[] {
  if (Array.isArray(value)) {
    const normalized = value
      .flatMap((item) => resolveTextFilterList(item))
      .filter((item): item is string => item.length > 0)
    return Array.from(new Set(normalized))
  }
  if (typeof value !== 'string') return []
  const tokens = value
    .split(/[,\n;]+/g)
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
  return Array.from(new Set(tokens))
}

function resolveSentMailWindow(value: unknown): SentMailOnboardingWindow {
  if (value === '6m' || value === '1y' || value === '2y' || value === '3y' || value === 'all') {
    return value
  }
  return '6m'
}

function resolveSentMailSinceDate(window: SentMailOnboardingWindow): Date | null {
  if (window === 'all') return null
  const now = new Date()
  const next = new Date(now)
  if (window === '6m') next.setMonth(next.getMonth() - 6)
  if (window === '1y') next.setFullYear(next.getFullYear() - 1)
  if (window === '2y') next.setFullYear(next.getFullYear() - 2)
  if (window === '3y') next.setFullYear(next.getFullYear() - 3)
  return next
}

function resolveSentMailSyncMaxResults(window: SentMailOnboardingWindow): number {
  if (window === 'all') return 5000
  if (window === '3y') return 3000
  if (window === '2y') return 2000
  if (window === '1y') return 1200
  return 800
}

function extractEmailDomain(email: string | null): string | null {
  if (!email) return null
  const at = email.lastIndexOf('@')
  if (at <= 0 || at >= email.length - 1) return null
  return email.slice(at + 1).toLowerCase()
}

function isLikelyLinkedInBlocked(input: {
  title?: string | null
  snippet?: string
  content_excerpt?: string
  error?: string
  status?: string
}): boolean {
  const corpus = [
    input.title || '',
    input.snippet || '',
    input.content_excerpt || '',
    input.error || '',
    input.status || '',
  ]
    .join(' ')
    .toLowerCase()
  if (!corpus) return true
  return (
    corpus.includes('linkedin') &&
    (corpus.includes('sign in') ||
      corpus.includes('login') ||
      corpus.includes('challenge') ||
      corpus.includes('captcha') ||
      corpus.includes('unusual activity') ||
      corpus.includes('restricted') ||
      corpus.includes('http 999') ||
      corpus.includes(' 999'))
  )
}

/**
 * LinkedIn reads go through SARA's browser runner (sara.web.browse@1): Chromium runs out of Core,
 * behind the runner's egress proxy (no private network, pinned dialing, redirect re-check). This
 * path previously launched Chromium inside Core with no network policy at all.
 */
async function fetchLinkedInWithPlaywright(
  url: string,
  maxChars: number
): Promise<ExtractedPageSnapshot> {
  const domain = safeUrlDomain(url) || 'unknown'
  const response = await browserRunnerSupervisor.browse({
    url,
    operation: 'render',
    navigation_timeout_ms: 20_000,
    settle_ms: 1_200,
    user_agent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  })
  if (response.status === 'error') {
    return {
      url,
      domain,
      title: null,
      snippet: '',
      content_excerpt: '',
      fetched_at: new Date().toISOString(),
      status: 'error',
      error: response.message || 'playwright_fetch_failed',
    }
  }
  const title = response.title ?? ''
  const bodyText = response.text
  const snippet = extractSnippet(bodyText || '', 240)
  const contentExcerpt = extractSnippet(bodyText || '', maxChars)
  const blocked = isLikelyLinkedInBlocked({
    title,
    snippet,
    content_excerpt: contentExcerpt,
    status: response.http_status === null ? '' : String(response.http_status),
  })
  return {
    url,
    domain,
    title: title || null,
    snippet,
    content_excerpt: contentExcerpt,
    fetched_at: response.fetched_at,
    status: blocked ? 'error' : 'ok',
    error: blocked ? 'linkedin_playwright_blocked_or_login_wall' : undefined,
  }
}

async function resolveWorkflowRunByTrace(tenantId: string, traceId: string) {
  return getDatabase()
    .selectFrom('automation_run')
    .select(['id', 'automation_id', 'trace_id', 'user_id', 'inputs_snapshot'])
    .where('tenant_id', '=', tenantId)
    .where('trace_id', '=', traceId)
    .orderBy('created_at', 'desc')
    .executeTakeFirst()
}

async function upsertHatResearchStage(input: {
  tenantId: string
  hatId: string
  runId: string
  traceId: string
  stage: HatOnboardingStageKey
  content: Record<string, unknown>
}) {
  const now = new Date()
  await getDatabase()
    .insertInto('hat_research_stage')
    .values({
      id: crypto.randomUUID(),
      tenant_id: input.tenantId,
      hat_id: input.hatId,
      automation_run_id: input.runId,
      trace_id: input.traceId,
      stage_key: input.stage,
      content_json: input.content as any,
      created_at: now,
      updated_at: now,
    })
    .onConflict((oc) =>
      oc.columns(['tenant_id', 'automation_run_id', 'stage_key']).doUpdateSet({
        content_json: input.content as any,
        updated_at: now,
      })
    )
    .execute()
}

async function readHatResearchStage(input: {
  tenantId: string
  runId: string
  stage: HatOnboardingStageKey
}): Promise<Record<string, unknown> | null> {
  const row = await getDatabase()
    .selectFrom('hat_research_stage')
    .select(['content_json'])
    .where('tenant_id', '=', input.tenantId)
    .where('automation_run_id', '=', input.runId)
    .where('stage_key', '=', input.stage)
    .executeTakeFirst()
  if (!row || !row.content_json || typeof row.content_json !== 'object') return null
  return row.content_json as Record<string, unknown>
}

function suggestSnippetType(input: {
  title: string
  summary: string
  sourceUrl: string | null
}): string {
  const corpus = `${input.title} ${input.summary}`.toLowerCase()
  const url = (input.sourceUrl || '').toLowerCase()
  if (url.includes('linkedin.com/in/')) return 'person_profile'
  if (url.includes('linkedin.com/company/')) return 'company_profile'
  if (
    corpus.includes('industry') ||
    corpus.includes('headquarters') ||
    corpus.includes('employees') ||
    corpus.includes('company size')
  ) {
    return 'company_profile'
  }
  if (
    corpus.includes('service') ||
    corpus.includes('offering') ||
    corpus.includes('specialties') ||
    corpus.includes('consulting')
  ) {
    return 'offering'
  }
  if (corpus.includes('competitor') || corpus.includes('alternative')) return 'competitor'
  if (corpus.includes('risk') || corpus.includes('unclear') || corpus.includes('unknown')) {
    return 'risk_unknown'
  }
  return 'signal'
}

function mappingSuggestionsForType(type: string): Array<{ field_key: string; weight: number }> {
  if (type === 'company_profile') {
    return [
      { field_key: 'mandate.identity.company.industry', weight: 90 },
      { field_key: 'mandate.identity.company.legal_name', weight: 80 },
      { field_key: 'mandate.identity.company.website', weight: 95 },
    ]
  }
  if (type === 'person_profile') {
    return [
      { field_key: 'mandate.identity.user_first_name', weight: 80 },
      { field_key: 'mandate.identity.user_last_name', weight: 80 },
      { field_key: 'mandate.identity.person_linkedin', weight: 95 },
    ]
  }
  if (type === 'offering') {
    return [{ field_key: 'mandate.operating_model.initiatives', weight: 90 }]
  }
  if (type === 'competitor') {
    return [{ field_key: 'mandate.sources.urls', weight: 85 }]
  }
  if (type === 'risk_unknown') {
    return [{ field_key: 'mandate.constraints.constraints', weight: 85 }]
  }
  return [{ field_key: 'mandate.sources.urls', weight: 70 }]
}

async function persistSnippetCandidatesFromFindings(input: {
  tenantId: string
  hatId: string
  runId: string
  nodeId: string | null
  findings: Array<{ title: string; summary: string; confidence: number; source_url: string | null }>
  actorUserId: string | null
}) {
  if (!input.findings.length) return
  const db = getDatabase()
  const now = new Date()
  const jsonb = (value: unknown) => sql`CAST(${JSON.stringify(value)} AS jsonb)`
  const rows = input.findings.map((finding) => {
    const snippetType = suggestSnippetType({
      title: finding.title,
      summary: finding.summary,
      sourceUrl: finding.source_url,
    })
    const confidence = Math.max(0, Math.min(100, Math.round(Number(finding.confidence || 0))))
    const mappingSuggestions = mappingSuggestionsForType(snippetType)
    const scoreBreakdown = [
      {
        rule: 'summary_confidence',
        delta: confidence,
        reason: 'derived from summarize finding confidence',
      },
    ]
    const sourceRefs = finding.source_url ? [{ url: finding.source_url }] : []
    return {
      id: crypto.randomUUID(),
      tenant_id: input.tenantId,
      hat_id: input.hatId,
      automation_run_id: input.runId,
      stage_key: 'summarize',
      snippet_type: snippetType,
      title: decodeHtmlEntities(finding.title || 'Snippet'),
      content_text: decodeHtmlEntities(finding.summary || ''),
      value_json: jsonb({
        title: finding.title,
        summary: finding.summary,
        source_url: finding.source_url,
        snippet_type: snippetType,
      }) as any,
      confidence,
      score_breakdown_json: jsonb(scoreBreakdown) as any,
      source_refs_json: jsonb(sourceRefs) as any,
      mapping_suggestions_json: jsonb(mappingSuggestions) as any,
      status: 'proposed' as const,
      created_by_run_node_id: input.nodeId,
      created_at: now,
      updated_at: now,
    }
  })
  await db
    .insertInto('hat_snippet_candidate')
    .values(rows as any)
    .execute()
}

async function assertInitiativeBelongsToTenant(
  tenantId: string,
  initiativeId: string
): Promise<{ id: string; hat_id: string; name: string }> {
  const db = getDatabase()
  const initiative = await db
    .selectFrom('initiative')
    .select(['id', 'hat_id', 'name'])
    .where('tenant_id', '=', tenantId)
    .where('id', '=', initiativeId)
    .executeTakeFirst()
  if (!initiative) {
    throw new OperationError('Initiative not found', 'NOT_FOUND', 404)
  }
  return initiative
}

async function dependencyPathExists(params: {
  tenantId: string
  fromInitiativeId: string
  toInitiativeId: string
}): Promise<boolean> {
  const db = getDatabase()
  const result = await sql<{ has_path: boolean }>`
    WITH RECURSIVE dep_walk AS (
      SELECT d.depends_on_initiative_id AS node
      FROM initiative_dependency d
      WHERE d.tenant_id = ${params.tenantId}
        AND d.initiative_id = ${params.fromInitiativeId}
      UNION
      SELECT d.depends_on_initiative_id AS node
      FROM initiative_dependency d
      INNER JOIN dep_walk w
        ON d.initiative_id = w.node
      WHERE d.tenant_id = ${params.tenantId}
    )
    SELECT EXISTS (
      SELECT 1 FROM dep_walk WHERE node = ${params.toInitiativeId}
    ) AS has_path
  `.execute(db)
  return Boolean(result.rows[0]?.has_path)
}

/**
 * Narrows a claimed set of reply targets to the ids that really are user messages of this thread.
 *
 * Returns them in the caller's order, because the caller's rule is "the LAST id wins" and a
 * `where id = any(...)` read gives no order guarantee. Ids that do not survive are dropped
 * silently: the reply itself has already been written by the time this runs, and refusing the
 * whole action would cost the user a visible answer to punish a routing hint.
 */
async function filterExistingUserMessageIds(params: {
  tenantId: string
  threadId: string
  messageIds: string[]
}): Promise<string[]> {
  const rows = await getDatabase()
    .selectFrom('chat_messages')
    .innerJoin('chat_threads', 'chat_threads.id', 'chat_messages.thread_id')
    .select('chat_messages.id as id')
    .where('chat_threads.tenant_id', '=', params.tenantId)
    .where('chat_messages.thread_id', '=', params.threadId)
    .where('chat_messages.role', '=', 'user')
    .where(sql<boolean>`chat_messages.deleted_at IS NULL`)
    .where('chat_messages.id', 'in', params.messageIds)
    .execute()
  const existing = new Set(rows.map((row) => String(row.id)))
  return params.messageIds.filter((messageId) => existing.has(messageId))
}

/**
 * The actor a BRD3 record, value or relation write is attributed to.
 *
 * Deliberately **not** a fence. Schema authoring has a separate owner decision below; refusing an
 * agent here would bypass that policy boundary.
 *
 * What still holds for every one of these writes is the rollout mode: `EntityValueService` refuses
 * any mutation unless `SARA_BOARD_ENTITY_SCHEMA_MODE` is `schema`.
 */
function boardValueActor(params: { context: ResolvedCoreContext }): EntitySchemaActor {
  return { type: params.context.actor.type, id: params.context.actor.id }
}

/**
 * Owner decision: an explicit owner-requested canonical Chat tool may author Board field schema.
 * The human requester remains the principal and actor, SARA attribution is carried separately in
 * trusted request context, and the exact schema version is mandatory. Agent principals, entity
 * type authoring from Chat, and all other Chat sources remain denied. Direct-human UI behavior is
 * unchanged; `EntitySchemaService` remains the second fence against agent actors.
 */
function assertBoardSchemaAuthoringAllowed(
  params: {
    source: string
    lane?: CoreEngineCommand['lane']
    context: ResolvedCoreContext
    boardSchemaChatRequestContext?: BoardSchemaChatRequestContext
  },
  operation: string,
  // `boards.cells.write` is never a Chat field intent, so it stays direct-human-UI only.
  intent: BoardSchemaIntentAction['type'] | 'boards.cells.write',
  expectedSchemaVersion?: unknown
): EntitySchemaActor {
  const authorized = boardSchemaAuthoringExecutionAllowed({
    source: params.source,
    lane: params.lane ?? '',
    intent,
    tenantId: params.context.tenant_id,
    principalType: params.context.principal.type,
    principalId: params.context.principal.id,
    actorType: params.context.actor.type,
    actorId: params.context.actor.id,
    expectedSchemaVersion,
    requestContext: params.boardSchemaChatRequestContext,
  })
  if (!authorized) {
    throw new OperationError(
      `Only a direct human UI request or an authenticated owner Chat field request may ${operation}`,
      'POLICY_VIOLATION',
      403
    )
  }
  return { type: params.context.actor.type, id: params.context.actor.id }
}

type BoardSchemaIntentAction = Extract<
  CoreActionPlan['actions'][number],
  {
    type:
      | 'boards.entity_types.create'
      | 'boards.entity_types.update'
      | 'boards.entity_types.archive'
      | 'boards.fields.create'
      | 'boards.fields.update'
      | 'boards.fields.archive'
      | 'boards.field_options.replace'
  }
>

function isBoardSchemaIntentAction(
  action: CoreActionPlan['actions'][number] | undefined
): action is BoardSchemaIntentAction {
  return (
    action?.type === 'boards.entity_types.create' ||
    action?.type === 'boards.entity_types.update' ||
    action?.type === 'boards.entity_types.archive' ||
    action?.type === 'boards.fields.create' ||
    action?.type === 'boards.fields.update' ||
    action?.type === 'boards.fields.archive' ||
    action?.type === 'boards.field_options.replace'
  )
}

function isBoardSchemaConfirmExecutableAction(
  action: CoreActionPlan['actions'][number] | undefined
): boolean {
  return (
    action?.type === 'boards.import_manifest' ||
    action?.type === 'boards.entity_types.create' ||
    action?.type === 'boards.entity_types.update' ||
    action?.type === 'boards.entity_types.archive' ||
    action?.type === 'boards.fields.create' ||
    action?.type === 'boards.fields.update' ||
    action?.type === 'boards.fields.archive'
  )
}

/**
 * SARA writes some things in the name of the person whose chat she answers. When a guest wrote the
 * message, they get the guest's name: the turn runs later, so it is read from the message itself.
 */
export async function executePlan(params: Parameters<typeof executePlanAs>[0]): Promise<ExecutePlanResult> {
  const context = getDatabaseTenantContext()
  const { actor, tenant_id: tenantId } = params.context
  const turnId = context?.canonicalAgentOperation?.turnId
  if (actor.type !== 'user' || !turnId || context.login?.guest) return executePlanAs(params)
  const guest = await guestOfChatTurn(getDatabase(), tenantId, turnId)
  if (!guest) return executePlanAs(params)
  return runWithDatabaseTenantContext({ ...context, login: { userId: actor.id, guest, ended: true } }, () => executePlanAs(params))
}

async function executePlanAs(params: {
  context: ResolvedCoreContext
  plan: CoreActionPlan
  gate: CoreGate
  traceId: string
  source: string
  lane?: CoreEngineCommand['lane']
  /** Trusted server context carried from CoreEngine, never supplied in a model tool payload. */
  boardSchemaChatRequestContext?: BoardSchemaChatRequestContext
  approvedCalendarDecision?: CoreEngineRequestContext['approvedCalendarDecision']
  approvedCalendarCleanup?: CoreEngineRequestContext['approvedCalendarCleanup']
  /** Authenticated request identity used by Board manifest Apply's direct-human fence. */
  boardManifestRequestContext?: BoardSchemaChatRequestContext
  /** Fresh tenant authority resolved by CoreEngine before any Apply replay lookup. */
  boardManifestPrincipalContext?: BoardViewPrincipalContext
  idempotencyKey?: string
  /** Trusted owner-runtime identity for the canonical assistant-turn commit only. */
  canonicalChatRunCommitAuthority?: CanonicalChatRunCommitAuthority
  /** The already-resolved trusted turn id that accompanied the runtime authority. */
  authenticatedChatTurnId?: string
  /** Authenticated human requester from a trusted in-process agent write tool. */
  companyMasterPlanPrincipalUserId?: string
  /** Server-resolved Company Setup Task identity for this canonical agent action only. */
  companySetupTaskContext?: CompanySetupTaskContext
  /** Reserved CoreEngine journal row bound to this exact idempotency key. */
  actionLogId?: string | null
  /** Only ever an optimization; `createMessage` re-checks it and queries when it does not match. */
  preloadedChatThread?: PreloadedChatThread | null
  onCommittedChatUserMessage?: CoreEngineRequestContext['onCommittedChatUserMessage']
  chatUserSenderClass?: CoreEngineRequestContext['chatUserSenderClass']
  chatRunOrigin?: CoreEngineRequestContext['chatRunOrigin']
  chatAiSettings?: CoreEngineRequestContext['chatAiSettings']
  chatAnswerRetrySource?: CoreEngineRequestContext['chatAnswerRetrySource']
  chatOwnerFeedback?: CoreEngineRequestContext['chatOwnerFeedback']
  selectedAnswerId?: string
  companionContext?: CoreEngineRequestContext['companionContext']
  controlledWriteAction?: {
    execute(input: {
      tenantId: string
      proposalId: string
      expectedProposalHash: string
      expectedCommandId: string
      executionActor: { type: 'human'; id: string }
      hatId: string
    }): Promise<ToolBrokerControlledWriteActionResult>
  }
}): Promise<ExecutePlanResult> {
  for (const action of params.plan.actions) {
    if (
      action.type === 'calendar.event.create' ||
      action.type === 'calendar.event.update' ||
      action.type === 'calendar.event.cancel'
    ) {
      const series = action.type === 'calendar.event.cancel' && action.payload.whole_series
      const approved = params.approvedCalendarCleanup?.target
      const grant = params.approvedCalendarDecision
      const authorizedSource = action.type === 'calendar.event.update' && action.payload.prepared_effect
        ? params.source === 'ui' && grant && grant.tenantId === params.context.tenant_id &&
          grant.userId === params.context.principal.id && action.payload.event_id === grant.target.request.eventId &&
          action.payload.prepared_effect.revision === grant.revision &&
          action.payload.prepared_effect.action === grant.target.request.action &&
          action.payload.prepared_effect.scope === grant.target.request.scope && Object.keys(action.payload).length === 2
        : action.type === 'calendar.event.cancel' && series
        ? params.source === 'ui' && approved &&
          action.payload.event_id === approved.eventId &&
          series.master_id === approved.seriesId && series.revision === approved.revision
        : params.source === 'chat'
      if (
        !authorizedSource ||
        params.lane !== 'execution' ||
        params.context.principal.type !== 'human' ||
        params.context.actor.type !== 'user' ||
        params.context.actor.id !== params.context.principal.id
      ) {
        throw new OperationError(
          'Connected calendar changes require an authenticated owner execution.',
          'POLICY_VIOLATION',
          403
        )
      }
      if (!params.idempotencyKey || params.idempotencyKey.trim().length < 8) {
        throw new OperationError(
          'Connected calendar changes require durable CoreEngine step identity.',
          'VALIDATION_ERROR',
          400
        )
      }
    }
    if (action.type === 'boards.import_manifest') {
      if (
        params.gate !== 'confirm' ||
        action.payload.confirmed !== true ||
        !boardManifestApplyExecutionAllowed({
          source: params.source,
          lane: params.lane ?? '',
          intent: action.type,
          tenantId: params.context.tenant_id,
          principalType: params.context.principal.type,
          principalId: params.context.principal.id,
          actorType: params.context.actor.type,
          actorId: params.context.actor.id,
          requestContext: params.boardManifestRequestContext,
        })
      ) {
        throw new OperationError(
          'Manifest Apply requires an explicit confirmed direct human UI execution.',
          'POLICY_VIOLATION',
          403
        )
      }
      continue
    }
    if (!isBoardSchemaIntentAction(action)) continue
    if (
      action.payload.confirmed !== true ||
      !boardSchemaAuthoringExecutionAllowed({
        source: params.source,
        lane: params.lane ?? '',
        intent: action.type,
        tenantId: params.context.tenant_id,
        principalType: params.context.principal.type,
        principalId: params.context.principal.id,
        actorType: params.context.actor.type,
        actorId: params.context.actor.id,
        expectedSchemaVersion: action.payload.expected_schema_version,
        requestContext: params.boardSchemaChatRequestContext,
      })
    ) {
      throw new OperationError(
        'Confirmed Board schema write requires a direct human UI execution or an authenticated owner Chat field request.',
        'POLICY_VIOLATION',
        403
      )
    }
  }
  const onlyBoardSchemaAction =
    params.plan.actions.length === 1 ? params.plan.actions[0] : undefined
  const confirmedBoardSchemaAuthoring =
    params.gate === 'confirm' &&
    (isBoardSchemaConfirmExecutableAction(onlyBoardSchemaAction) ||
      onlyBoardSchemaAction?.type === 'boards.field_options.replace' ||
      onlyBoardSchemaAction?.type === 'boards.import_manifest')
  if (params.gate !== 'instant' && !confirmedBoardSchemaAuthoring) {
    return {
      execution: {
        status: params.gate === 'proposal_required' ? 'queued' : 'noop',
        mutation_count: 0,
      },
      system_actions: [],
      links: [],
      data: [],
    }
  }

  const actorContext = toActorContext(params.context, params.traceId, params.source)
  const outputs: unknown[] = []
  const links: CoreEngineLink[] = []
  const systemActions: CoreSystemAction[] = []
  let mutationCount = 0
  let executionFailed = false
  let assistantTextOverride: string | undefined
  let runtimeAuthority: ExecutePlanResult['runtime_authority']
  const chatAccessUserId =
    params.context.principal.type === 'human' &&
    params.context.actor.type === 'user' &&
    params.context.actor.id === params.context.principal.id
      ? params.context.principal.id
      : undefined

  for (const action of params.plan.actions) {
    await assertOwnDecisionAction(action.type, params.context.actor)
    switch (action.type) {
      case 'email.draft.create': {
        const result = await executeEmailDraftCreate({
          context: params.context,
          action,
          source: params.source,
          lane: params.lane,
          idempotencyKey: params.idempotencyKey,
        })
        outputs.push(result)
        if (result.state !== 'refused') {
          mutationCount += 1
          systemActions.push({
            type: 'email.draft.created',
            entity_type: 'outbound_draft',
            entity_id: result.draft_id,
            summary: 'Created an unsent mailbox draft',
            details: { provider: result.provider_draft.provider, sent: false },
          })
        }
        break
      }
      case 'chat.message.create': {
        const usesCanonicalTurnFinalizer =
          action.payload.role === 'assistant' && Boolean(action.payload.chat_turn_id)
        const nullTurnAuthority = params.canonicalChatRunCommitAuthority
        // This only forwards Details; ChatService checks the pending knowledge grant in its transaction.
        const usesCanonicalNullTurnAuthority =
          params.source === 'chat' &&
          action.payload.role === 'assistant' &&
          !action.payload.chat_turn_id &&
          Boolean(params.actionLogId && params.idempotencyKey) &&
          nullTurnAuthority?.turnId === '' &&
          nullTurnAuthority.tenantId === params.context.tenant_id &&
          nullTurnAuthority.sessionId === action.payload.agent_session_id &&
          nullTurnAuthority.runId === action.payload.agent_session_run_id &&
          Boolean(nullTurnAuthority.toolCallId.trim() && nullTurnAuthority.leaseOwner.trim()) &&
          Number.isSafeInteger(nullTurnAuthority.leaseGeneration) &&
          nullTurnAuthority.leaseGeneration >= 0
        if (action.payload.response_choices !== undefined && !usesCanonicalTurnFinalizer) {
          throw new OperationError(
            'Response choices require a canonical assistant chat turn.',
            'CHAT_RESPONSE_CHOICES_REQUIRE_TURN',
            400
          )
        }
        if (
          action.payload.details !== undefined &&
          !usesCanonicalTurnFinalizer &&
          !usesCanonicalNullTurnAuthority
        ) {
          throw new OperationError(
            'Response details require a canonical assistant chat turn.',
            'CHAT_RESPONSE_DETAILS_REQUIRE_TURN',
            400
          )
        }
        if (!usesCanonicalTurnFinalizer && !chatAccessUserId && !usesCanonicalNullTurnAuthority) {
          throw new OperationError(
            'Chat messages require a human requester or a bound runtime reply.',
            'FORBIDDEN',
            403
          )
        }
        const created = usesCanonicalTurnFinalizer
          ? await (async () => {
              if (
                !action.payload.chat_turn_id ||
                !action.payload.agent_session_id ||
                !action.payload.agent_session_run_id
              ) {
                throw new OperationError(
                  'A chat turn reply requires turn, session, and run attribution.',
                  'CHAT_TURN_ATTRIBUTION_REQUIRED',
                  400
                )
              }
              const authority = params.canonicalChatRunCommitAuthority
              if (
                params.source !== 'chat' ||
                !authority ||
                !params.actionLogId ||
                !params.idempotencyKey ||
                authority.tenantId !== params.context.tenant_id ||
                params.authenticatedChatTurnId !== authority.turnId ||
                authority.turnId !== action.payload.chat_turn_id ||
                authority.sessionId !== action.payload.agent_session_id ||
                authority.runId !== action.payload.agent_session_run_id ||
                !authority.toolCallId.trim() ||
                !authority.leaseOwner.trim() ||
                !Number.isSafeInteger(authority.leaseGeneration) ||
                authority.leaseGeneration < 0
              ) {
                throw new OperationError(
                  'A canonical chat reply requires matching trusted run commit authority.',
                  'CHAT_RUN_COMMIT_AUTHORITY_REQUIRED',
                  409
                )
              }
              const assistantReplyInput = {
                tenantId: params.context.tenant_id,
                turnId: action.payload.chat_turn_id,
                sessionId: action.payload.agent_session_id,
                runId: action.payload.agent_session_run_id,
                content: action.payload.content ?? '',
                reasoningContent: action.payload.reasoning_content ?? null,
                usedSnippets: action.payload.used_snippets ?? null,
                sources: action.payload.sources ?? null,
                focus: action.payload.focus,
                responseChoices: action.payload.response_choices,
                ...(action.payload.details === undefined ? {} : { details: action.payload.details }),
                commitAuthority: authority,
                actionLogId: params.actionLogId,
                idempotencyKey: params.idempotencyKey,
              }
              const finalized = await chatTurnLifecycleService.finalizeAssistantReply(
                assistantReplyInput
              )
              if (!finalized.message) {
                throw new OperationError(
                  `The chat turn cannot accept this reply (${finalized.kind}).`,
                  'CHAT_TURN_NOT_ACTIVE',
                  409
                )
              }
              if (!finalized.runtimeAuthority?.step_settled) {
                throw new OperationError(
                  'The canonical chat reply was not committed with its exact run step.',
                  'CHAT_REPLY_STEP_NOT_ATOMICALLY_SETTLED',
                  409
                )
              }
              return {
                // The journal result is a receipt. Thinking stays on the reply row alone.
                message: { ...finalized.message, reasoning_content: null },
                runtimeAuthority: finalized.runtimeAuthority,
              }
            })()
          : await chatService.createMessage(
              action.payload.thread_id,
              params.context.tenant_id,
              {
                role: action.payload.role,
                content: action.payload.content,
                reasoning_content: action.payload.reasoning_content ?? null,
                used_snippets: action.payload.used_snippets ?? null,
                sources: action.payload.sources ?? null,
                // The spans travel as one JSON string, the same form `answered_by` uses.
                message_params: {
                  pasted_blocks: JSON.stringify(action.payload.pasted_blocks ?? []),
                  ...(params.source === 'chat' && action.payload.role === 'user' && params.selectedAnswerId
                    ? { selected_answer_id: params.selectedAnswerId } : {}),
                  ...(params.source === 'chat' && action.payload.role === 'user' && params.companionContext ? {
                    companion_page_id: params.companionContext.pageId,
                    ...(params.companionContext.todayCard ? {
                      companion_today_card_id: params.companionContext.todayCard.id,
                      companion_today_card_text: params.companionContext.todayCard.text,
                    } : {}),
                  } : {}),
                },
                upload_draft_ids: action.payload.upload_draft_ids ?? [],
                asset_ids: action.payload.asset_ids ?? [],
                agent_session_id: action.payload.agent_session_id ?? null,
                agent_session_run_id: action.payload.agent_session_run_id ?? null,
              },
              chatAccessUserId,
              { preloadedThread: params.preloadedChatThread ?? null,
                ...(action.payload.role === 'user' && chatAccessUserId
                  ? { chatUserSenderClass: params.chatUserSenderClass } : {}),
                ...(params.source === 'chat' && action.payload.role === 'user' && chatAccessUserId
                  ? { onCommittedUserMessage: params.onCommittedChatUserMessage,
                      chatRunOrigin: params.chatRunOrigin, chatAiSettings: params.chatAiSettings,
                      chatAnswerRetrySource: params.chatAnswerRetrySource,
                      chatOwnerFeedback: params.chatOwnerFeedback } : {}),
                ...(usesCanonicalNullTurnAuthority
                  ? { presentationCompletionAuthority: nullTurnAuthority } : {}),
                ...(usesCanonicalNullTurnAuthority && action.payload.details !== undefined
                  ? { knowledgeContinuationDetails: action.payload.details } : {}) }
            )
        /*
         * Defence in depth for the thread's own routing state.
         *
         * The two writes below name a user message as "the last one I processed" and mark pending
         * events processed by matching ids. Both are durable, and getting them wrong does not
         * corrupt data visibly — it silently drops a genuine unanswered user message. Whatever
         * reaches this action, only ids that really are user messages of THIS thread in THIS
         * tenant may be used. `chat_messages` carries no `tenant_id` of its own (measured against
         * the shipped schema), so the tenant is asserted through the thread it belongs to.
         *
         * `enrichChatMessageCreatePayload` already makes the canonical runtime's copy server-owned;
         * this is the half that holds regardless of which caller built the payload.
         */
        const claimedReplyToUserMessageIds = action.payload.reply_to_user_message_ids
        const replyToUserMessageIds =
          !usesCanonicalTurnFinalizer &&
          Array.isArray(claimedReplyToUserMessageIds) &&
          claimedReplyToUserMessageIds.length > 0
            ? await filterExistingUserMessageIds({
                tenantId: params.context.tenant_id,
                threadId: action.payload.thread_id,
                messageIds: claimedReplyToUserMessageIds,
              })
            : []
        if (replyToUserMessageIds.length > 0) {
          const lastUserMessageId = replyToUserMessageIds[replyToUserMessageIds.length - 1]
          const updateData = await buildSafeChatThreadUpdate({
            last_processed_user_message_id: lastUserMessageId,
            agent_status: 'idle',
            agent_status_updated_at: new Date(),
            last_agent_session_id: action.payload.agent_session_id ?? null,
            last_agent_run_id: action.payload.agent_session_run_id ?? null,
            updated_at: new Date(),
          })
          await getDatabase()
            .updateTable('chat_threads')
            .set(updateData)
            .where('tenant_id', '=', params.context.tenant_id)
            .where('id', '=', action.payload.thread_id)
            .execute()
          if (action.payload.agent_session_id) {
            await getDatabase()
              .updateTable('agent_session_pending_event')
              .set({ processed_at: new Date(), disposition: 'consumed' })
              .where('tenant_id', '=', params.context.tenant_id)
              .where('session_id', '=', action.payload.agent_session_id)
              .where('processed_at', 'is', null)
              .where('event_type', '=', 'chat.message.created')
              .where((eb) =>
                eb.or(
                  replyToUserMessageIds.map((messageId) =>
                    eb('event_payload', '@>', JSON.stringify({ message_id: messageId }))
                  )
                )
              )
              .execute()
          }
        }
        mutationCount += 1
        const createdMessage = 'message' in created ? created.message : created
        if ('runtimeAuthority' in created && created.runtimeAuthority) {
          runtimeAuthority = created.runtimeAuthority
        }
        outputs.push({
          type: 'chat.message.create.result',
          message: createdMessage,
          ...(runtimeAuthority && params.actionLogId
            ? {
                runtime_wait: {
                  stepSettled: true,
                  stepId: runtimeAuthority.step_id,
                  actionLogId: params.actionLogId,
                },
              }
            : {}),
        })
        links.push({
          type: 'chat_thread',
          id: action.payload.thread_id,
          url: `/chat?thread_id=${action.payload.thread_id}`,
        })
        systemActions.push({
          type: 'chat.message_created',
          entity_type: 'chat_message',
          entity_id: createdMessage.id,
          summary: `Created ${action.payload.role} chat message`,
          details: {
            thread_id: action.payload.thread_id,
            role: action.payload.role,
          },
        })
        assistantTextOverride =
          action.payload.role === 'assistant' && action.payload.content
            ? action.payload.content
            : `Created ${action.payload.role} chat message.`
        break
      }
      case 'chat.message.attach_run': {
        const requester = getDatabaseTenantContext()
        if (!chatAccessUserId || requester?.tenantId !== params.context.tenant_id ||
            requester.userId !== chatAccessUserId) {
          throw new OperationError('An authenticated requester is required.', 'FORBIDDEN', 403)
        }
        const attachment = await chatService.addMessageAttachment(
          action.payload.message_id,
          params.context.tenant_id,
          {
            type: 'run',
            ref_id: action.payload.run_id,
          },
          chatAccessUserId
        )
        mutationCount += 1
        outputs.push({
          type: 'chat.message.attach_run.result',
          attachment,
        })
        links.push({
          type: 'agent_run',
          id: action.payload.run_id,
          url: `/settings/task-runtime?run_id=${action.payload.run_id}`,
        })
        systemActions.push({
          type: 'chat.message_run_attached',
          entity_type: 'chat_message',
          entity_id: action.payload.message_id,
          summary: 'Attached runtime trace to chat message',
          details: {
            run_id: action.payload.run_id,
          },
        })
        assistantTextOverride = 'Attached runtime trace to chat message.'
        break
      }
      case 'tasks.search': {
        const tasks = await taskService.list({
          tenantId: params.context.tenant_id,
          status: action.payload.status,
          boardId: action.payload.board_id,
          withoutBoard: action.payload.without_board,
          projectId: action.payload.project_id,
          initiativeId: action.payload.initiative_id,
          search: action.payload.query,
        })
        outputs.push({
          type: 'tasks.search.result',
          count: tasks.length,
          items: tasks.slice(0, action.payload.limit ?? 20),
        })
        break
      }
      case 'timeline.query': {
        let query = getDatabase()
          .selectFrom('timeline_event')
          .selectAll()
          .where('tenant_id', '=', params.context.tenant_id)

        if (action.payload.from) {
          query = query.where('occurred_at', '>=', new Date(action.payload.from))
        }
        if (action.payload.to) {
          query = query.where('occurred_at', '<=', new Date(action.payload.to))
        }
        if (action.payload.contact_id) {
          query = query.where('contact_id', '=', action.payload.contact_id)
        }
        if (action.payload.project_id) {
          query = query.where('project_id', '=', action.payload.project_id)
        }
        if (action.payload.company_id) {
          query = query.where('company_id', '=', action.payload.company_id)
        }
        if (action.payload.task_id) {
          query = query.where('task_id', '=', action.payload.task_id)
        }

        const rows = await query
          .orderBy('occurred_at', 'desc')
          .limit(action.payload.limit ?? 20)
          .execute()
        outputs.push({
          type: 'timeline.query.result',
          count: rows.length,
          items: rows,
        })
        break
      }
      case 'calendar.entries_recent': {
        const db = getDatabase()
        const limit = action.payload.limit ?? 5
        const ownerUserId = resolveCalendarOwnerId(params.context)
        let rows: CalendarEntrySnapshot[] = []

        if (ownerUserId) {
          try {
            rows = await db
              .selectFrom('calendar_event')
              .select([
                'id',
                'title',
                'location',
                'start_time',
                'start_date',
                'status',
                'created_at',
              ])
              .where('tenant_id', '=', params.context.tenant_id)
              .where('user_id', '=', ownerUserId)
              .where('deleted_at', 'is', null)
              .orderBy('created_at', 'desc')
              .limit(limit)
              .execute()
          } catch {
            rows = []
          }
        }

        outputs.push({
          type: 'calendar.entries_recent.result',
          count: rows.length,
          items: rows,
        })
        assistantTextOverride = formatCalendarEntriesAssistantText(rows, limit)
        break
      }
      case 'workspace.latest_tasks_and_mails':
      case 'workspace.latest_emails_and_schedules':
      case 'workspace.latest_brief': {
        const db = getDatabase()
        const limit = action.payload.limit ?? 5
        const ownerUserId = resolveCalendarOwnerId(params.context)
        let domains: WorkspaceBriefDomain[]
        if (action.type === 'workspace.latest_tasks_and_mails') {
          const focus = action.payload.focus ?? 'all'
          domains =
            focus === 'mails' ? ['mails'] : focus === 'tasks' ? ['tasks'] : ['tasks', 'mails']
        } else if (action.type === 'workspace.latest_emails_and_schedules') {
          domains = ['mails', 'schedules']
        } else {
          const requestedDomains = action.payload.domains?.filter(
            (domain): domain is WorkspaceBriefDomain =>
              domain === 'tasks' || domain === 'mails' || domain === 'schedules'
          )
          domains =
            requestedDomains && requestedDomains.length > 0 ? requestedDomains : ['tasks', 'mails']
        }
        domains = Array.from(new Set(domains))

        let tasks: TaskSummarySnapshot[] = []
        if (domains.includes('tasks')) {
          try {
            tasks = await db
              .selectFrom('task')
              .select(['id', 'title', 'status', 'created_at'])
              .where('tenant_id', '=', params.context.tenant_id)
              .where('deleted_at', 'is', null)
              .orderBy('created_at', 'desc')
              .limit(limit)
              .execute()
          } catch {
            tasks = []
          }
        }
        let mailThreads: EmailThreadSummarySnapshot[] = []
        let calendarEntries: CalendarEntrySnapshot[] = []
        let usedPreparedRead = false
        let preparedFallbackReason: string | null = null

        const preparedReadsEnabled =
          env.HEARTBEAT_CHAT_PREPARED_READS_ENABLED &&
          isTenantAllowedByCanary({
            tenantId: params.context.tenant_id,
            allowlistRaw: env.HEARTBEAT_CANARY_TENANT_IDS.join(','),
          })

        if (!preparedReadsEnabled && (domains.includes('mails') || domains.includes('schedules'))) {
          preparedFallbackReason = 'prepared_disabled'
        }

        if (!ownerUserId && (domains.includes('mails') || domains.includes('schedules'))) {
          preparedFallbackReason = preparedFallbackReason ?? 'owner_user_unresolved'
        }

        if (
          preparedReadsEnabled &&
          ownerUserId &&
          (domains.includes('mails') || domains.includes('schedules'))
        ) {
          try {
            const prepared = await preparedWorkspaceService.getLatestPreparedBrief({
              tenant_id: params.context.tenant_id,
              user_id: ownerUserId,
              limit,
              domains: [
                ...(domains.includes('mails') ? (['emails'] as const) : []),
                ...(domains.includes('schedules') ? (['schedules'] as const) : []),
              ],
            })

            if (domains.includes('mails')) {
              mailThreads = prepared.emails.map((row) => ({
                id: row.email_message_id,
                subject_display: row.subject_display,
                subject_norm: row.subject_display,
                last_message_at: row.received_at,
                message_count: 1,
                ai_summary: null,
                ai_action_items: [],
              }))
            }

            if (domains.includes('schedules')) {
              calendarEntries = prepared.schedules.map((row) => ({
                id: row.calendar_event_id,
                title: row.title_display,
                location: null,
                start_time: row.start_at,
                start_date: null,
                status: row.status,
                created_at: row.updated_at,
              }))
            }

            const hasPreparedEmails = !domains.includes('mails') || prepared.emails.length > 0
            const hasPreparedSchedules =
              !domains.includes('schedules') || prepared.schedules.length > 0
            if (hasPreparedEmails && hasPreparedSchedules) {
              usedPreparedRead = true
              preparedFallbackReason = null
            } else {
              preparedFallbackReason = 'prepared_empty'
            }
          } catch {
            preparedFallbackReason = 'prepared_unavailable'
            // Fall back to source-table queries below if prepared projections are unavailable.
          }
        }

        if (domains.includes('mails') && ownerUserId && mailThreads.length === 0) {
          try {
            mailThreads = await db
              .selectFrom('email_thread')
              .select([
                'id',
                'subject_norm',
                'last_message_at',
                'message_count',
                'ai_summary',
                'ai_action_items',
              ])
              .where('tenant_id', '=', params.context.tenant_id)
              .where('user_id', '=', ownerUserId)
              .where('deleted_at', 'is', null)
              .orderBy('last_message_at', 'desc')
              .limit(limit)
              .execute()

            if (mailThreads.length > 0) {
              const displayRows = await getEmailThreadSubjectDetails({ tenantId: params.context.tenant_id, trx: db }, ownerUserId, mailThreads.map(thread => thread.id))
              const subjectByThread = new Map(
                displayRows.rows.map((row) => [row.thread_id, row.subject ?? null])
              )
              mailThreads = mailThreads.map((thread) => ({
                ...thread,
                subject_display: subjectByThread.get(thread.id) ?? null,
              }))
            }
          } catch {
            try {
              const minimalRows = await db
                .selectFrom('email_thread')
                .select(['id', 'subject_norm', 'last_message_at', 'message_count'])
                .where('tenant_id', '=', params.context.tenant_id)
                .where('user_id', '=', ownerUserId)
                .where('deleted_at', 'is', null)
                .orderBy('last_message_at', 'desc')
                .limit(limit)
                .execute()
              mailThreads = minimalRows.map((row) => ({
                ...row,
                subject_display: null,
                ai_summary: null,
                ai_action_items: [],
              }))
            } catch {
              mailThreads = []
            }
          }
        }

        if (domains.includes('schedules') && ownerUserId && calendarEntries.length === 0) {
          try {
            calendarEntries = await db
              .selectFrom('calendar_event')
              .select([
                'id',
                'title',
                'location',
                'start_time',
                'start_date',
                'status',
                'created_at',
              ])
              .where('tenant_id', '=', params.context.tenant_id)
              .where('user_id', '=', ownerUserId)
              .where('deleted_at', 'is', null)
              .orderBy('created_at', 'desc')
              .limit(limit)
              .execute()
          } catch {
            calendarEntries = []
          }
        }

        outputs.push({
          type: 'workspace.latest_brief.result',
          data_source: usedPreparedRead ? 'prepared' : 'raw',
          prepared: usedPreparedRead,
          prepared_fallback_reason: usedPreparedRead ? null : preparedFallbackReason,
          domains,
          count_domains: domains.length,
          count_tasks: tasks.length,
          count_mail_threads: mailThreads.length,
          count_calendar_entries: calendarEntries.length,
          tasks,
          mail_threads: mailThreads,
          calendar_entries: calendarEntries,
        })
        assistantTextOverride = formatWorkspaceBriefAssistantText({
          domains,
          tasks,
          mailThreads,
          calendarEntries,
          limit,
        })
        break
      }
      case 'email.thread_quick_info': {
        const db = getDatabase()
        const ownerUserId = resolveCalendarOwnerId(params.context)
        let thread: EmailThreadSummarySnapshot | null = null
        let notFound = false
        const candidates: Array<{
          id: string
          subject_norm: string | null
          last_message_at: Date
        }> = []
        if (ownerUserId) {
          thread =
            (await db
              .selectFrom('email_thread')
              .select([
                'id',
                'subject_norm',
                'last_message_at',
                'message_count',
                'ai_summary',
                'ai_action_items',
              ])
              .where('tenant_id', '=', params.context.tenant_id)
              .where('user_id', '=', ownerUserId)
              .where('deleted_at', 'is', null)
              .where('subject_norm', 'ilike', `%${action.payload.subject_query}%`)
              .orderBy('last_message_at', 'desc')
              .limit(1)
              .executeTakeFirst()) ?? null

          if (!thread) {
            notFound = true
            const tokens = action.payload.subject_query
              .split(/\s+/)
              .map((token) => token.trim())
              .filter((token) => token.length >= 3)
              .slice(0, 3)
            if (tokens.length > 0) {
              let candidateQuery = db
                .selectFrom('email_thread')
                .select(['id', 'subject_norm', 'last_message_at'])
                .where('tenant_id', '=', params.context.tenant_id)
                .where('user_id', '=', ownerUserId)
                .where('deleted_at', 'is', null)
              for (const token of tokens) {
                candidateQuery = candidateQuery.where('subject_norm', 'ilike', `%${token}%`)
              }
              const rows = await candidateQuery
                .orderBy('last_message_at', 'desc')
                .limit(5)
                .execute()
              candidates.push(...rows)
            }
          }
        }

        outputs.push({
          type: 'email.thread_quick_info.result',
          subject_query: action.payload.subject_query,
          not_found: notFound,
          candidates,
          thread: thread ?? null,
        })
        if (
          thread &&
          thread.subject_norm &&
          !thread.subject_norm.toLowerCase().includes(action.payload.subject_query.toLowerCase())
        ) {
          await incrementCoreRuntimeMetric({
            tenantId: params.context.tenant_id,
            key: 'wrong_entity_incidents',
            value: 1,
          }).catch(() => undefined)
        }
        assistantTextOverride = formatEmailQuickInfoAssistantText({
          subjectQuery: action.payload.subject_query,
          thread,
        })
        break
      }
      case 'email.thread_body_excerpt': {
        const db = getDatabase()
        const ownerUserId = resolveCalendarOwnerId(params.context)
        let thread: EmailThreadSummarySnapshot | null = null
        let notFound = false
        const candidates: Array<{
          id: string
          subject_norm: string | null
          last_message_at: Date
        }> = []
        if (ownerUserId) {
          let query = db
            .selectFrom('email_thread')
            .select([
              'id',
              'subject_norm',
              'last_message_at',
              'message_count',
              'ai_summary',
              'ai_action_items',
            ])
            .where('tenant_id', '=', params.context.tenant_id)
            .where('user_id', '=', ownerUserId)
            .where('deleted_at', 'is', null)

          if (action.payload.thread_id) {
            query = query.where('id', '=', action.payload.thread_id)
          } else if (action.payload.subject_query) {
            query = query.where('subject_norm', 'ilike', `%${action.payload.subject_query}%`)
          } else if (action.payload.latest) {
            notFound = true
          }

          if (!notFound) {
            thread =
              (await query.orderBy('last_message_at', 'desc').limit(1).executeTakeFirst()) ?? null
          }
          if (
            !thread &&
            (action.payload.subject_query || action.payload.thread_id || action.payload.latest)
          ) {
            notFound = true
            if (action.payload.subject_query) {
              const tokens = action.payload.subject_query
                .split(/\s+/)
                .map((token) => token.trim())
                .filter((token) => token.length >= 3)
                .slice(0, 3)
              if (tokens.length > 0) {
                let candidateQuery = db
                  .selectFrom('email_thread')
                  .select(['id', 'subject_norm', 'last_message_at'])
                  .where('tenant_id', '=', params.context.tenant_id)
                  .where('user_id', '=', ownerUserId)
                  .where('deleted_at', 'is', null)
                for (const token of tokens) {
                  candidateQuery = candidateQuery.where('subject_norm', 'ilike', `%${token}%`)
                }
                const rows = await candidateQuery
                  .orderBy('last_message_at', 'desc')
                  .limit(5)
                  .execute()
                candidates.push(...rows)
              }
            }
          }
        }

        let message: {
          subject: string
          sent_at: Date | null
          received_at: Date | null
          snippet: string | null
          body_text: string | null
        } | null = null
        if (thread) {
          message =
            (await getLatestEmailThreadExcerpt({ tenantId: params.context.tenant_id, trx: db }, thread.id)) ?? null
        }

        outputs.push({
          type: 'email.thread_body_excerpt.result',
          thread_id: action.payload.thread_id ?? null,
          subject_query: action.payload.subject_query ?? null,
          thread: thread ?? null,
          message: message ?? null,
          not_found: notFound,
          candidates,
        })
        if (
          action.payload.subject_query &&
          thread &&
          thread.subject_norm &&
          !thread.subject_norm.toLowerCase().includes(action.payload.subject_query.toLowerCase())
        ) {
          await incrementCoreRuntimeMetric({
            tenantId: params.context.tenant_id,
            key: 'wrong_entity_incidents',
            value: 1,
          }).catch(() => undefined)
        }
        assistantTextOverride = formatEmailBodyExcerptAssistantText({
          subjectQuery: action.payload.subject_query,
          latest: action.payload.latest,
          thread,
          message,
          candidates,
        })
        break
      }
      case 'email.thread_read_full': {
        const db = getDatabase()
        const ownerUserId = resolveCalendarOwnerId(params.context)
        let thread: EmailThreadSummarySnapshot | null = null
        let notFound = false
        const candidates: Array<{
          id: string
          subject_norm: string | null
          last_message_at: Date
        }> = []
        if (ownerUserId) {
          thread =
            (await db
              .selectFrom('email_thread')
              .select([
                'id',
                'subject_norm',
                'last_message_at',
                'message_count',
                'ai_summary',
                'ai_action_items',
              ])
              .where('tenant_id', '=', params.context.tenant_id)
              .where('user_id', '=', ownerUserId)
              .where('deleted_at', 'is', null)
              .where('id', '=', action.payload.thread_id)
              .orderBy('last_message_at', 'desc')
              .limit(1)
              .executeTakeFirst()) ?? null

          if (!thread) {
            notFound = true
          }
        }

        let message: {
          subject: string
          sent_at: Date | null
          received_at: Date | null
          snippet: string | null
          body_text: string | null
        } | null = null
        if (thread) {
          message =
            (await getLatestEmailThreadExcerpt({ tenantId: params.context.tenant_id, trx: db }, thread.id)) ?? null
        }

        outputs.push({
          type: 'email.thread_read_full.result',
          thread_id: action.payload.thread_id,
          thread: thread ?? null,
          message: message ?? null,
          not_found: notFound,
          candidates,
        })
        assistantTextOverride = formatEmailBodyExcerptAssistantText({
          thread,
          message,
          candidates,
        })
        break
      }
      case 'hat.get_context_pack': {
        const pack = await hatContextHubService.getContextPack(
          params.context.tenant_id,
          action.payload.hat_id,
          {
            mode: action.payload.mode,
            limitTimeline: action.payload.limit_timeline,
            limitTasks: action.payload.limit_tasks,
            limitOpportunities: action.payload.limit_opportunities,
          }
        )
        outputs.push({
          type: 'hat.get_context_pack.result',
          context_pack: pack,
        })
        links.push({
          type: 'hat',
          id: action.payload.hat_id,
          url: `/hats/${action.payload.hat_id}`,
        })
        systemActions.push({
          type: 'hat.context_pack.generated',
          entity_type: 'hat',
          entity_id: action.payload.hat_id,
          summary: `Generated context pack for hat "${pack.hat.name}"`,
          details: {
            context_pack: pack,
          },
        })
        assistantTextOverride = `Context pack generated for hat "${pack.hat.name}".`
        break
      }
      case 'hat.context_bundle.read': {
        const pack = await hatContextHubService.getContextPack(
          params.context.tenant_id,
          action.payload.hat_id,
          {
            mode: action.payload.mode,
            limitTasks: action.payload.limit_tasks,
          }
        )
        outputs.push({
          type: 'hat.context_bundle.read.result',
          context_pack: pack,
        })
        links.push({
          type: 'hat',
          id: action.payload.hat_id,
          url: `/hats/${action.payload.hat_id}`,
        })
        assistantTextOverride = `Loaded context bundle for hat "${pack.hat.name}".`
        break
      }
      case 'tasks.read_current': {
        const task = await taskService.getTaskForTenant(
          action.payload.task_id,
          params.context.tenant_id
        )
        if (!task) {
          throw new OperationError('Task not found', 'NOT_FOUND', 404)
        }
        const mandateReader = new TaskResponsibilityMandateReadAdapter()
        const responsibility = await mandateReader.loadTaskResponsibilityMandate({
          tenantId: params.context.tenant_id,
          taskId: task.id,
        })
        // A concurrent deletion must not turn a stale Task object into a current read result.
        if (!responsibility.taskExists) {
          throw new OperationError('Task not found', 'NOT_FOUND', 404)
        }
        const mandate = responsibility.mandate
          ? {
              responsibility_ref: responsibility.mandate.responsibilityRef,
              responsible_employee_id: responsibility.mandate.responsibleEmployeeId,
              mandate_version: responsibility.mandate.mandateVersion,
            }
          : null
        // Lazy load avoids an eager CoreEngine -> AgentSessionService -> CoreEngine module cycle.
        const sessionService = responsibility.mandate
          ? (await import('../../services/AgentSessionService')).agentSessionService
          : null
        const observed =
          sessionService && responsibility.mandate
            ? await sessionService.inspectTaskSessionEvidence({
                tenantId: params.context.tenant_id,
                taskId: task.id,
                responsibleEmployeeId: responsibility.mandate.responsibleEmployeeId,
              })
            : null
        if (responsibility.mandate) {
          const after = await mandateReader.loadTaskResponsibilityMandate({
            tenantId: params.context.tenant_id,
            taskId: task.id,
          })
          if (!after.taskExists) {
            throw new OperationError('Task not found', 'NOT_FOUND', 404)
          }
          if (
            after.mandate?.mandateVersion !== responsibility.mandate.mandateVersion ||
            after.mandate?.responsibleEmployeeId !== responsibility.mandate.responsibleEmployeeId ||
            after.mandate?.responsibilityRef !== responsibility.mandate.responsibilityRef
          ) {
            throw new OperationError('Task responsibility changed during read', 'CONFLICT', 409)
          }
        }
        const agentSessionEvidence = projectTaskSessionEvidence({
          tenantId: params.context.tenant_id,
          taskRef: `task:${task.id}`,
          mandate: responsibility.mandate
            ? {
                responsibilityRef: responsibility.mandate.responsibilityRef,
                responsibleEmployeeId: responsibility.mandate.responsibleEmployeeId,
                mandateVersion: responsibility.mandate.mandateVersion,
              }
            : null,
          observed,
        })
        outputs.push({
          type: 'tasks.read_current.result',
          task: {
            ...task,
            responsibility_mandate: mandate,
            agent_session_evidence: agentSessionEvidence,
          },
        })
        links.push({
          type: 'task',
          id: task.id,
          url: `/tasks/${task.id}`,
        })
        assistantTextOverride = mandate
          ? `Loaded task "${task.title}" with explicit responsibility mandate version ${mandate.mandate_version}. AgentSession evidence is partial (${agentSessionEvidence.evidence.length} current signals); P19 assignment, monitor and decision are pending, so no global liveness verdict is available.`
          : `Loaded task "${task.title}"; no explicit responsibility mandate is recorded. AgentSession evidence cannot be attributed without a mandate; no global liveness verdict is available.`
        break
      }
      case 'tasks.protocol.read_current': {
        const protocol = await taskContextService.getTaskProtocol(
          params.context.tenant_id,
          action.payload.task_id,
          params.context.actor.type === 'agent' ? params.context.actor.id : null
        )
        if (!protocol) {
          throw new OperationError('Task not found', 'NOT_FOUND', 404)
        }
        outputs.push({
          type: 'tasks.protocol.read_current.result',
          protocol,
        })
        links.push({
          type: 'task',
          id: action.payload.task_id,
          url: `/tasks/${action.payload.task_id}`,
        })
        assistantTextOverride = `Loaded task protocol "${protocol.protocol}".`
        break
      }
      case 'tasks.context_bundle.read': {
        const bundle = await taskContextService.getTaskContextBundle(
          params.context.tenant_id,
          action.payload.task_id,
          params.context.actor.type === 'agent' ? params.context.actor.id : null
        )
        if (!bundle) {
          throw new OperationError('Task not found', 'NOT_FOUND', 404)
        }
        outputs.push({
          type: 'tasks.context_bundle.read.result',
          context_bundle: bundle,
        })
        links.push({
          type: 'task',
          id: action.payload.task_id,
          url: `/tasks/${action.payload.task_id}`,
        })
        assistantTextOverride = `Loaded context bundle for task "${bundle.task.title}".`
        break
      }
      case 'tasks.context_gaps.read': {
        const gaps = await taskContextService.getTaskContextGaps(
          params.context.tenant_id,
          action.payload.task_id,
          params.context.actor.type === 'agent' ? params.context.actor.id : null
        )
        if (!gaps) {
          throw new OperationError('Task not found', 'NOT_FOUND', 404)
        }
        outputs.push({
          type: 'tasks.context_gaps.read.result',
          context_gaps: gaps,
        })
        links.push({
          type: 'task',
          id: action.payload.task_id,
          url: `/tasks/${action.payload.task_id}`,
        })
        assistantTextOverride = `Loaded context gaps for task "${action.payload.task_id}".`
        break
      }
      case 'tasks.close_readiness.read': {
        const readiness = await taskContextService.getTaskCloseReadiness(
          params.context.tenant_id,
          action.payload.task_id,
          params.context.actor.type === 'agent' ? params.context.actor.id : null
        )
        if (!readiness) {
          throw new OperationError('Task not found', 'NOT_FOUND', 404)
        }
        outputs.push({
          type: 'tasks.close_readiness.read.result',
          close_readiness: readiness,
        })
        links.push({
          type: 'task',
          id: action.payload.task_id,
          url: `/tasks/${action.payload.task_id}`,
        })
        assistantTextOverride = `Loaded close readiness for task "${action.payload.task_id}".`
        break
      }
      case 'initiative.bundle.read': {
        const bundle = await taskContextService.getInitiativeBundle(
          params.context.tenant_id,
          action.payload.initiative_id
        )
        if (!bundle) {
          throw new OperationError('Initiative not found', 'NOT_FOUND', 404)
        }
        outputs.push({
          type: 'initiative.bundle.read.result',
          bundle,
        })
        links.push({
          type: 'initiative',
          id: bundle.initiative.id,
          url: `/hats/${bundle.initiative.hat_id}/initiatives/${bundle.initiative.id}`,
        })
        assistantTextOverride = `Loaded initiative bundle for "${bundle.initiative.name}".`
        break
      }
      case 'project.read_current': {
        const project = await projectService.getByIdForTenant(
          action.payload.project_id,
          params.context.tenant_id
        )
        if (!project) {
          throw new OperationError('Project not found', 'NOT_FOUND', 404)
        }
        outputs.push({
          type: 'project.read_current.result',
          project,
        })
        links.push({
          type: 'project',
          id: project.id,
          url: `/projects/${project.id}`,
        })
        assistantTextOverride = `Loaded project "${project.name || project.id}".`
        break
      }
      case 'company.read_current': {
        const company = await companyService.getByIdForTenant(
          action.payload.company_id,
          params.context.tenant_id
        )
        if (!company) {
          throw new OperationError('Company not found', 'NOT_FOUND', 404)
        }
        outputs.push({
          type: 'company.read_current.result',
          company,
        })
        links.push({
          type: 'company',
          id: company.id,
          url: `/companies/${company.id}`,
        })
        assistantTextOverride = `Loaded company "${company.name || company.id}".`
        break
      }
      case 'company.create': {
        const created = await executeCompanyWriteAction(
          action,
          params.context.tenant_id,
          actorContext,
          params.companyMasterPlanPrincipalUserId
        )
        mutationCount += 1
        outputs.push({
          type: 'company.create.result',
          company: created,
        })
        links.push({
          type: 'company',
          id: created.id,
          url: `/companies/${created.id}`,
        })
        systemActions.push({
          type: 'company.created',
          entity_type: 'company',
          entity_id: created.id,
          summary: `Created company "${created.name}"`,
        })
        assistantTextOverride = `Created company "${created.name}".`
        break
      }
      case 'company.update': {
        const updated = await executeCompanyWriteAction(
          action,
          params.context.tenant_id,
          actorContext,
          params.companyMasterPlanPrincipalUserId
        )
        mutationCount += 1
        outputs.push({
          type: 'company.update.result',
          company: updated,
        })
        links.push({
          type: 'company',
          id: updated.id,
          url: `/companies/${updated.id}`,
        })
        systemActions.push({
          type: 'company.updated',
          entity_type: 'company',
          entity_id: updated.id,
          summary: `Updated company "${updated.name}"`,
        })
        assistantTextOverride = `Updated company "${updated.name}".`
        break
      }
      case 'company.restore': {
        const restored = await executeCompanyWriteAction(
          action,
          params.context.tenant_id,
          actorContext
        )
        mutationCount += 1
        outputs.push({
          type: 'company.restore.result',
          company: restored,
        })
        links.push({
          type: 'company',
          id: restored.id,
          url: `/companies/${restored.id}`,
        })
        systemActions.push({
          type: 'company.restored',
          entity_type: 'company',
          entity_id: restored.id,
          summary: `Restored company "${restored.name}"`,
        })
        assistantTextOverride = `Restored company "${restored.name}".`
        break
      }
      case 'company.setup.apply_findings': {
        const setupContext = params.companySetupTaskContext
        if (
          params.source !== 'agent' ||
          params.lane !== 'execution' ||
          params.context.actor.type !== 'agent' ||
          params.context.principal.type !== 'agent' ||
          !setupContext ||
          !setupContext.taskId ||
          !setupContext.companyId ||
          !setupContext.creatorUserId ||
          !setupContext.sessionId ||
          !setupContext.runId ||
          setupContext.actorContext.actorType !== 'ai_employee' ||
          setupContext.actorContext.actorId !== params.context.actor.id ||
          setupContext.actorContext.tenantId !== params.context.tenant_id ||
          !params.idempotencyKey
        ) {
          throw new OperationError(
            'Company Setup findings require the server-resolved active Task and AI employee context.',
            'COMPANY_SETUP_AUTHORITY_REQUIRED',
            403
          )
        }

        const { companySetupService } = await import('../../services/CompanySetupService')
        const result = await companySetupService.applyFindings(
          params.context.tenant_id,
          setupContext.taskId,
          action.payload.findings,
          setupContext.actorContext,
          { finalSubmission: action.payload.final_submission }
        )
        mutationCount += 1
        outputs.push({
          type: 'company.setup.apply_findings.result',
          final_submission: action.payload.final_submission,
          filled_fields_total: result.fields_filled,
          suggestions_created: result.suggestions_created,
        })
        systemActions.push({
          type: 'company.setup.findings.applied',
          entity_type: 'company',
          entity_id: setupContext.companyId,
          summary: 'Applied Company Setup findings',
          details: {
            task_id: setupContext.taskId,
            filled_fields_total: result.fields_filled,
            suggestions_created: result.suggestions_created,
          },
        })
        assistantTextOverride = action.payload.final_submission
          ? `Submitted the final Company Setup findings. Setup now records ${result.fields_filled} filled fields; ` +
            `${result.suggestions_created} suggestions were created for human review in this step.`
          : `Applied Company Setup findings. Setup now records ${result.fields_filled} filled fields; ` +
            `${result.suggestions_created} suggestions were created for human review in this step.`
        break
      }
      case 'contact.read_current': {
        const contact = await contactService.getByIdForTenant(
          action.payload.contact_id,
          params.context.tenant_id
        )
        if (!contact) {
          throw new OperationError('Contact not found', 'NOT_FOUND', 404)
        }
        outputs.push({
          type: 'contact.read_current.result',
          contact,
        })
        links.push({
          type: 'contact',
          id: contact.id,
          url: `/contacts/${contact.id}`,
        })
        assistantTextOverride = `Loaded contact "${contact.id}".`
        break
      }
      case 'hat.enrich_propose': {
        const proposed = await hatContextHubService.proposeEnrichment({
          tenantId: params.context.tenant_id,
          hatId: action.payload.hat_id,
          fields: action.payload.fields,
          createdBy: params.context.actor.id,
        })
        outputs.push({
          type: 'hat.enrich_propose.result',
          proposal: proposed,
        })
        systemActions.push({
          type: 'hat.enrichment.proposed',
          entity_type: 'hat',
          entity_id: action.payload.hat_id,
          summary: `Created enrichment proposal for hat`,
          details: {
            proposal_id: proposed.proposal_id,
            fields: proposed.fields,
            proposal: proposed.proposal,
          },
        })
        assistantTextOverride = `Enrichment proposal created.`
        break
      }
      case 'hat.enrich_apply': {
        const applied = await hatContextHubService.applyEnrichment({
          tenantId: params.context.tenant_id,
          hatId: action.payload.hat_id,
          proposalId: action.payload.proposal_id,
        })
        mutationCount += 1
        outputs.push({
          type: 'hat.enrich_apply.result',
          apply_result: applied,
        })
        systemActions.push({
          type: 'hat.enrichment.applied',
          entity_type: 'hat',
          entity_id: action.payload.hat_id,
          summary: 'Applied enrichment proposal to hat',
          details: applied as Record<string, unknown>,
        })
        assistantTextOverride = `Enrichment proposal applied.`
        break
      }
      case 'hat.get_injection_block': {
        const result = await hatInjectionService.getInjectionBlock(
          params.context.tenant_id,
          action.payload.hat_id
        )
        outputs.push({
          type: 'hat.get_injection_block.result',
          injection_block: result.injection_block,
          injection_hash: result.injection_hash,
        })
        links.push({
          type: 'hat',
          id: action.payload.hat_id,
          url: `/hats/${action.payload.hat_id}`,
        })
        assistantTextOverride = `Injection block generated for hat "${result.injection_block.hat.name}".`
        break
      }
      case 'hat.get_unassigned_injection_block': {
        const result = await hatInjectionService.getUnassignedInjectionBlock(
          params.context.tenant_id
        )
        outputs.push({
          type: 'hat.get_unassigned_injection_block.result',
          injection_block: result.injection_block,
          injection_hash: result.injection_hash,
        })
        assistantTextOverride = 'Unassigned injection block generated.'
        break
      }
      case 'web.search': {
        const searchResult = await searchService.search(
          {
            query: action.payload.query,
            provider: action.payload.provider,
            limit: action.payload.limit,
            country: action.payload.country,
            language: action.payload.language,
            freshness: action.payload.freshness,
          },
          {
            tenantId: params.context.tenant_id,
            userId:
              params.context.principal.type === 'human' ? params.context.principal.id : undefined,
          }
        )
        outputs.push({
          type: 'web.search.result',
          query: action.payload.query,
          provider: searchResult.provider,
          count: searchResult.results.length,
          results: searchResult.results,
          answer_box: searchResult.answerBox ?? null,
          knowledge_graph: searchResult.knowledgeGraph ?? null,
        })
        assistantTextOverride = `Web search returned ${searchResult.results.length} result(s) for "${action.payload.query}".`
        break
      }
      case 'web.page_extract': {
        const maxChars = action.payload.max_chars ?? 4000
        const extracted = await Promise.all(
          action.payload.urls.slice(0, 30).map((url) => fetchAndExtractPage(url, maxChars))
        )
        outputs.push({
          type: 'web.page_extract.result',
          count: extracted.length,
          items: extracted,
        })
        break
      }
      case 'linkedin.profile_extract_public': {
        const maxChars = action.payload.max_chars ?? 3000
        const linkedInUrls = action.payload.urls.filter((url) => {
          const domain = safeUrlDomain(url)
          return domain === 'linkedin.com' || domain === 'www.linkedin.com'
        })
        const extracted = await Promise.all(
          linkedInUrls.map((url) => fetchAndExtractPage(url, maxChars))
        )
        outputs.push({
          type: 'linkedin.profile_extract_public.result',
          count: extracted.length,
          items: extracted,
          blocked_count: action.payload.urls.length - linkedInUrls.length,
          policy: 'public_url_only',
        })
        break
      }
      case 'research.seed_queries_generate': {
        const contextPack = await hatContextHubService.getContextPack(
          params.context.tenant_id,
          action.payload.hat_id,
          { mode: 'runtime', limitTasks: 10 }
        )
        const identity = (contextPack.mandate_profile as Record<string, any>)?.identity || {}
        const company = identity.company || {}
        const roleTitle =
          typeof identity.role?.title === 'string' ? identity.role.title : contextPack.hat.name
        const contactName =
          `${identity.user_first_name || ''} ${identity.user_last_name || ''}`.trim()
        const legalName = typeof company.legal_name === 'string' ? company.legal_name : ''
        const industry = typeof company.industry === 'string' ? company.industry : ''
        const website = typeof company.website === 'string' ? company.website : ''

        const queries = buildOnboardingSeedQueries({
          contactName,
          legalName,
          industry,
          website,
          roleTitle,
          limit: 20,
        })

        outputs.push({
          type: 'research.seed_queries_generate.result',
          hat_id: action.payload.hat_id,
          queries,
          context: {
            person_name: contactName || null,
            legal_name: legalName || null,
            role_title: roleTitle || null,
            industry: industry || null,
            website: website || null,
          },
        })
        assistantTextOverride = `Generated ${queries.length} seed research quer${queries.length === 1 ? 'y' : 'ies'}.`
        break
      }
      case 'research.evidence_normalize': {
        const seen = new Set<string>()
        const normalized = action.payload.evidence_items
          .map((item) => item as Record<string, unknown>)
          .map((item) => {
            const url = typeof item.url === 'string' ? item.url : ''
            const domain =
              safeUrlDomain(url) || (typeof item.domain === 'string' ? item.domain : '')
            const title = typeof item.title === 'string' ? item.title : null
            const snippet =
              typeof item.snippet === 'string'
                ? extractSnippet(item.snippet, 320)
                : typeof item.content_excerpt === 'string'
                  ? extractSnippet(item.content_excerpt, 320)
                  : ''
            const key = `${domain}|${title || ''}|${snippet.slice(0, 80)}`
            if (seen.has(key)) return null
            seen.add(key)
            return {
              url: url || null,
              domain: domain || null,
              title,
              snippet,
              source_type: domain.includes('linkedin.com')
                ? 'linkedin'
                : domain.length > 0
                  ? 'website'
                  : 'search_result',
              confidence: scoreEvidenceItem(item),
            }
          })
          .filter((item) => item !== null)

        outputs.push({
          type: 'research.evidence_normalize.result',
          count: normalized.length,
          items: normalized,
        })
        break
      }
      case 'research.summarize': {
        const evidence = action.payload.normalized_evidence
        const top = evidence
          .slice()
          .sort((a, b) => Number((b as any).confidence || 0) - Number((a as any).confidence || 0))
          .slice(0, 8)
        const domains = Array.from(
          new Set(
            top
              .map((item) =>
                typeof (item as any).domain === 'string' ? (item as any).domain : null
              )
              .filter((item): item is string => Boolean(item))
          )
        )
        const findings = top.map((item) => ({
          title: (item as any).title || (item as any).domain || 'Research finding',
          summary: (item as any).snippet || '',
          confidence: Number((item as any).confidence || 0),
          source_url: (item as any).url || null,
        }))
        outputs.push({
          type: 'research.summarize.result',
          hat_id: action.payload.hat_id,
          confidence: Math.min(
            100,
            Math.round(
              (findings.reduce((sum, row) => sum + Number(row.confidence || 0), 0) /
                Math.max(1, findings.length)) *
                0.7 +
                Math.min(30, domains.length * 4)
            )
          ),
          domain_count: domains.length,
          finding_count: findings.length,
          findings,
        })
        break
      }
      case 'research.agentic_expand': {
        const expandedQueries = Array.from(
          new Set(
            action.payload.seed_queries
              .flatMap((query) => [
                query,
                `${query} reviews`,
                `${query} case study`,
                `${query} customer feedback`,
                `${query} competitors`,
              ])
              .slice(0, action.payload.max_queries ?? 12)
          )
        )
        outputs.push({
          type: 'research.agentic_expand.result',
          hat_id: action.payload.hat_id,
          status: 'success',
          query_count: expandedQueries.length,
          queries: expandedQueries,
          note: 'Bounded heuristic expansion for v2; upgraded planner loop arrives in v3.',
        })
        break
      }
      case 'research.merge': {
        const deterministicResult = action.payload.deterministic_result || {}
        const agenticResult = action.payload.agentic_result || {}
        const merged = {
          ...deterministicResult,
          agentic: agenticResult,
          agentic_status:
            typeof (agenticResult as any)?.status === 'string'
              ? (agenticResult as any).status
              : 'partial',
        }
        outputs.push({
          type: 'research.merge.result',
          merged,
        })
        break
      }
      case 'hat.onboarding_research_run': {
        const maxWebResults = action.payload.max_web_results ?? 20
        const maxPages = action.payload.max_pages ?? 10
        const maxChars = action.payload.max_chars ?? 5000
        const contextPack = await hatContextHubService.getContextPack(
          params.context.tenant_id,
          action.payload.hat_id,
          { mode: 'runtime', limitTasks: 10 }
        )
        const identity = (contextPack.mandate_profile as Record<string, any>)?.identity || {}
        const company = identity.company || {}
        const roleTitle =
          typeof identity.role?.title === 'string' ? identity.role.title : contextPack.hat.name
        const contactName =
          `${identity.user_first_name || ''} ${identity.user_last_name || ''}`.trim()
        const legalName = typeof company.legal_name === 'string' ? company.legal_name : ''
        const industry = typeof company.industry === 'string' ? company.industry : ''
        const website = typeof company.website === 'string' ? company.website : ''

        const seedQueries = buildOnboardingSeedQueries({
          contactName,
          legalName,
          industry,
          website,
          roleTitle,
          limit: maxWebResults,
        })

        const webSearchRows: Array<{
          query: string
          title: string
          url: string
          snippet: string
        }> = []
        for (const query of seedQueries) {
          const result = await searchService.search(
            {
              query,
              provider: 'auto',
              limit: 5,
            },
            {
              tenantId: params.context.tenant_id,
              userId:
                params.context.principal.type === 'human' ? params.context.principal.id : undefined,
            }
          )
          for (const row of result.results || []) {
            if (!row.url) continue
            webSearchRows.push({
              query,
              title: row.title || 'Search result',
              url: row.url,
              snippet: row.snippet || '',
            })
          }
        }

        const hatLinks = Array.isArray(contextPack.hat.links) ? contextPack.hat.links : []
        const linkedUrls = hatLinks
          .map((row: any) => (typeof row?.url === 'string' ? row.url : ''))
          .filter((url: string) => url.length > 0)

        const firstPartyUrls = new Set<string>(
          [website, ...linkedUrls].filter(
            (url): url is string => typeof url === 'string' && url.length > 0
          )
        )
        const firstPartyDomains = new Set<string>(
          Array.from(firstPartyUrls)
            .map((url) => safeUrlDomain(url))
            .filter((domain): domain is string => typeof domain === 'string' && domain.length > 0)
        )

        const hatLinkedInDomainSet = new Set<string>(['linkedin.com', 'www.linkedin.com'])
        for (const url of firstPartyUrls) {
          const domain = safeUrlDomain(url)
          if (domain && hatLinkedInDomainSet.has(domain)) {
            firstPartyDomains.add(domain)
          }
        }
        const urls = Array.from(
          new Set([
            ...(website ? [website] : []),
            ...linkedUrls,
            ...webSearchRows.map((r) => r.url),
          ])
        ).slice(0, maxPages)

        const extractedPages = await Promise.all(
          urls.map((url) => fetchAndExtractPage(url, maxChars))
        )
        const linkedInUrls = urls.filter((url) => {
          const domain = safeUrlDomain(url)
          return domain === 'linkedin.com' || domain === 'www.linkedin.com'
        })
        const linkedInExtracted = await Promise.all(
          linkedInUrls.map((url) => fetchAndExtractPage(url, Math.min(maxChars, 3500)))
        )

        const rawEvidence = [
          ...webSearchRows.map((row) => ({
            url: row.url,
            domain: safeUrlDomain(row.url),
            title: row.title,
            snippet: extractSnippet(row.snippet, 320),
            source_type: 'search_result',
            subject_type: 'company',
            source_origin: 'web_search',
          })),
          ...extractedPages.map((row) => ({
            url: row.url,
            domain: row.domain,
            title: row.title,
            snippet: extractSnippet(row.content_excerpt || row.snippet, 320),
            source_type:
              row.domain === 'linkedin.com' || row.domain === 'www.linkedin.com'
                ? 'linkedin'
                : 'website',
            subject_type: 'company',
            source_origin:
              row.url === website
                ? 'hat_primary_website'
                : linkedUrls.includes(row.url)
                  ? row.domain === 'linkedin.com' || row.domain === 'www.linkedin.com'
                    ? 'hat_linkedin'
                    : 'hat_link'
                  : 'web_extract',
          })),
          ...linkedInExtracted.map((row) => ({
            url: row.url,
            domain: row.domain,
            title: row.title,
            snippet: extractSnippet(row.content_excerpt || row.snippet, 320),
            source_type: 'linkedin',
            subject_type: 'contact',
            source_origin: 'hat_linkedin',
          })),
        ]

        const seen = new Set<string>()
        const normalizedEvidence = rawEvidence
          .map((item) => {
            const key = `${item.domain || ''}|${item.title || ''}|${(item.snippet || '').slice(0, 80)}`
            if (seen.has(key)) return null
            seen.add(key)
            return {
              ...item,
              confidence: scoreEvidenceItem(item as Record<string, unknown>, {
                firstPartyDomains,
                firstPartyUrls,
              }),
            }
          })
          .filter((item) => item !== null)
          .slice(0, 1000)

        const top = normalizedEvidence
          .slice()
          .sort((a, b) => Number((b as any).confidence || 0) - Number((a as any).confidence || 0))
          .slice(0, 8)
        const domains = Array.from(
          new Set(
            top
              .map((item) =>
                typeof (item as any).domain === 'string' ? (item as any).domain : null
              )
              .filter((item): item is string => Boolean(item))
          )
        )
        const findings = top.map((item) => ({
          title: (item as any).title || (item as any).domain || 'Research finding',
          summary: (item as any).snippet || '',
          confidence: Number((item as any).confidence || 0),
          source_url: (item as any).url || null,
        }))
        const confidence = Math.min(
          100,
          Math.round(
            (findings.reduce((sum, row) => sum + Number(row.confidence || 0), 0) /
              Math.max(1, findings.length)) *
              0.7 +
              Math.min(30, domains.length * 4)
          )
        )
        const report = {
          hat_id: action.payload.hat_id,
          generated_at: new Date().toISOString(),
          confidence,
          domain_count: domains.length,
          finding_count: findings.length,
          summary:
            findings.length > 0
              ? `Collected ${findings.length} onboarding findings across ${domains.length} domains.`
              : 'No strong external findings were extracted.',
          findings,
          context: {
            person_name: contactName || null,
            legal_name: legalName || null,
            role_title: roleTitle || null,
            industry: industry || null,
            website: website || null,
          },
          queries: seedQueries,
        }

        const db = getDatabase()
        const now = new Date()
        const run = await db
          .selectFrom('automation_run')
          .select(['id', 'automation_id', 'trace_id', 'status'])
          .where('tenant_id', '=', params.context.tenant_id)
          .where('trace_id', '=', params.traceId)
          .orderBy('created_at', 'desc')
          .executeTakeFirst()
        const reportId = crypto.randomUUID()
        const artifactId = crypto.randomUUID()

        await db
          .insertInto('hat_research_report')
          .values({
            id: reportId,
            tenant_id: params.context.tenant_id,
            hat_id: action.payload.hat_id,
            automation_run_id: run?.id || null,
            trace_id: params.traceId,
            status: 'final',
            quality_json: {
              confidence: report.confidence,
              finding_count: report.finding_count,
            } as any,
            report_json: report as any,
            created_at: now,
            updated_at: now,
          })
          .execute()

        if (normalizedEvidence.length > 0) {
          await db
            .insertInto('hat_research_evidence')
            .values(
              normalizedEvidence.map((item: any) => ({
                id: crypto.randomUUID(),
                tenant_id: params.context.tenant_id,
                report_id: reportId,
                source_url: typeof item.url === 'string' ? item.url : null,
                source_domain: safeUrlDomain(typeof item.url === 'string' ? item.url : '') || null,
                source_type: typeof item.source_type === 'string' ? item.source_type : 'website',
                subject_type: typeof item.subject_type === 'string' ? item.subject_type : 'company',
                summary: typeof item.summary === 'string' ? decodeHtmlEntities(item.summary) : null,
                facts_json: item as any,
                confidence:
                  typeof item.confidence === 'number'
                    ? Math.max(0, Math.min(100, item.confidence))
                    : null,
                node_id: null,
                action_log_id: null,
                trace_id: params.traceId,
                created_at: now,
              }))
            )
            .execute()
        }

        await db
          .insertInto('workflow_result_artifact')
          .values({
            id: artifactId,
            tenant_id: params.context.tenant_id,
            automation_id: run?.automation_id || null,
            automation_run_id: run?.id || null,
            hat_id: action.payload.hat_id,
            artifact_type: 'hat_research_report',
            artifact_version: 1,
            status: 'final',
            content_json: {
              report_id: reportId,
              report,
              evidence_count: normalizedEvidence.length,
            } as any,
            summary_text: decodeHtmlEntities(report.summary),
            created_at: now,
            updated_at: now,
          })
          .execute()

        outputs.push({
          type: 'hat.onboarding_research_run.result',
          report_id: reportId,
          artifact_id: artifactId,
          evidence_count: normalizedEvidence.length,
          report,
        })
        mutationCount += 1
        assistantTextOverride = `Hat onboarding research completed with ${findings.length} finding(s).`
        break
      }
      case 'hat.onboarding_research_stage': {
        const run = await resolveWorkflowRunByTrace(params.context.tenant_id, params.traceId)
        if (!run?.id) {
          throw new Error('Workflow run context missing for hat.onboarding_research_stage.')
        }

        if (
          !action.payload ||
          typeof action.payload !== 'object' ||
          Array.isArray(action.payload)
        ) {
          throw new Error('Invalid payload for hat.onboarding_research_stage.')
        }

        const maxWebResults = action.payload.max_web_results ?? 20
        const maxPages = action.payload.max_pages ?? 10
        const maxChars = action.payload.max_chars ?? 5000
        const stage = action.payload.stage
        if (
          stage !== 'context' &&
          stage !== 'seed_queries' &&
          stage !== 'web_search' &&
          stage !== 'extract_pages' &&
          stage !== 'extract_linkedin' &&
          stage !== 'extract_linkedin_playwright' &&
          stage !== 'sent_incoming_map' &&
          stage !== 'language_keyword_extract' &&
          stage !== 'hat_initiative_task_hints' &&
          stage !== 'contact_candidate_generate' &&
          stage !== 'association_upsert' &&
          stage !== 'normalize_evidence' &&
          stage !== 'summarize'
        ) {
          throw new Error(`Unsupported hat.onboarding_research_stage value: ${String(stage)}`)
        }

        if (stage === 'context') {
          const contextPack = await hatContextHubService.getContextPack(
            params.context.tenant_id,
            action.payload.hat_id,
            { mode: 'runtime', limitTasks: 10 }
          )
          const identity = (contextPack.mandate_profile as Record<string, any>)?.identity || {}
          const company = identity.company || {}
          const roleTitle =
            typeof identity.role?.title === 'string' ? identity.role.title : contextPack.hat.name
          const contactName =
            `${identity.user_first_name || ''} ${identity.user_last_name || ''}`.trim()
          const legalName = typeof company.legal_name === 'string' ? company.legal_name : ''
          const industry = typeof company.industry === 'string' ? company.industry : ''
          const website = typeof company.website === 'string' ? company.website : ''
          const hatLinks = Array.isArray(contextPack.hat.links) ? contextPack.hat.links : []
          const linkedUrls = hatLinks
            .map((row: any) => (typeof row?.url === 'string' ? row.url : ''))
            .filter((url: string) => url.length > 0)
          const triggerContext = asRecord(asRecord(run.inputs_snapshot).trigger_context)
          const explicitSentMailFlag = triggerContext.onboarding_sent_emails
          let sentMailEnabled = explicitSentMailFlag === true
          if (
            !sentMailEnabled &&
            explicitSentMailFlag === undefined &&
            typeof run.automation_id === 'string' &&
            run.automation_id.length > 0
          ) {
            const triggerRow = await getDatabase()
              .selectFrom('automation_trigger')
              .select(['event_key'])
              .where('automation_id', '=', run.automation_id)
              .where('trigger_type', '=', 'event')
              .executeTakeFirst()
            sentMailEnabled =
              triggerRow?.event_key === HAT_SENT_MAIL_ONBOARDING_V1_TRIGGER ||
              triggerRow?.event_key === HAT_SENT_CONTACT_INTELLIGENCE_V1_TRIGGER
          }
          // The stored trigger can enable mail even when the caller supplied no flag.
          const sharedWorkflow = getDatabaseTenantContext()?.sharedWorkflow
          if (sentMailEnabled && sharedWorkflow) {
            throw new OperationError('Shared workflow instructions cannot read personal mail.', 'FORBIDDEN', 403)
          }
          // The result also includes the settings when mail processing is disabled.
          const settingsUserId = sharedWorkflow ? null : run.user_id
          const filterProfileRow = settingsUserId ? await getDatabase()
            .selectFrom('hat_filter_profile')
            .select([
              'window_default',
              'account_scope_default',
              'sender_include',
              'sender_exclude',
              'receiver_include',
              'receiver_exclude',
              'subject_include',
              'subject_exclude',
              'content_include',
              'content_exclude',
            ])
            .where('tenant_id', '=', params.context.tenant_id)
            .where('user_id', '=', settingsUserId)
            .where('hat_id', '=', action.payload.hat_id)
            .executeTakeFirst() : undefined
          const hatMailPreferenceRow = settingsUserId ? await getDatabase()
            .selectFrom('user_settings')
            .select(['value'])
            .where('tenant_id', '=', params.context.tenant_id)
            .where('user_id', '=', settingsUserId)
            .where('key', '=', `hat.${action.payload.hat_id}.mail.preferences.v1`)
            .executeTakeFirst() : undefined
          const hatMailPreference = asRecord(hatMailPreferenceRow?.value)
          const preferredIntegrationAccountId =
            typeof hatMailPreference.preferred_integration_account_id === 'string' &&
            hatMailPreference.preferred_integration_account_id.trim().length > 0
              ? hatMailPreference.preferred_integration_account_id.trim()
              : null
          const preferProviderPrimary =
            typeof hatMailPreference.prefer_provider_primary === 'boolean'
              ? hatMailPreference.prefer_provider_primary
              : true

          const sentMailWindow = resolveSentMailWindow(
            triggerContext.onboarding_sent_email_window ?? filterProfileRow?.window_default
          )
          const sentMailSince = resolveSentMailSinceDate(sentMailWindow)
          const triggerSenderFilters = resolveEmailFilterList(triggerContext.onboarding_hat_email)
          const profileSenderInclude = resolveEmailFilterList(filterProfileRow?.sender_include)
          const profileSenderExclude = resolveEmailFilterList(filterProfileRow?.sender_exclude)
          const identityHatEmail = extractEmailAddress(identity.hat_email)
          const senderFilters =
            triggerSenderFilters.length > 0
              ? triggerSenderFilters
              : profileSenderInclude.length > 0
                ? profileSenderInclude
                : identityHatEmail
                  ? [identityHatEmail]
                  : []
          const senderExcludeFilters = profileSenderExclude
          const triggerReceiverFilters = resolveTextFilterList(
            triggerContext.onboarding_receiver_filter
          )
          const triggerSubjectFilters = resolveTextFilterList(
            triggerContext.onboarding_subject_filter
          )
          const triggerContentFilters = resolveTextFilterList(
            triggerContext.onboarding_content_filter
          )
          const receiverIncludeFilters =
            triggerReceiverFilters.length > 0
              ? triggerReceiverFilters
              : resolveTextFilterList(filterProfileRow?.receiver_include)
          const receiverExcludeFilters = resolveTextFilterList(filterProfileRow?.receiver_exclude)
          const subjectIncludeFilters =
            triggerSubjectFilters.length > 0
              ? triggerSubjectFilters
              : resolveTextFilterList(filterProfileRow?.subject_include)
          const subjectExcludeFilters = resolveTextFilterList(filterProfileRow?.subject_exclude)
          const contentIncludeFilters =
            triggerContentFilters.length > 0
              ? triggerContentFilters
              : resolveTextFilterList(filterProfileRow?.content_include)
          const contentExcludeFilters = resolveTextFilterList(filterProfileRow?.content_exclude)
          const hatEmailFilter = senderFilters[0] || null
          const receiverFilter = receiverIncludeFilters[0] || null
          const subjectFilter = subjectIncludeFilters[0] || null
          const contentFilter = contentIncludeFilters[0] || null
          const accountScope =
            triggerContext.onboarding_account_scope === 'all'
              ? ('all' as const)
              : filterProfileRow?.account_scope_default === 'all'
                ? ('all' as const)
                : ('primary' as const)
          const sentMailLimit = sentMailWindow === 'all' ? 500 : 250
          const sentMailSyncResults: Array<Record<string, unknown>> = []
          let effectiveSyncAccountIds: string[] = []
          let preferredSyncAccountMeta: Record<string, unknown> | null = null
          let syncCandidates = [] as Awaited<
            ReturnType<typeof integrationAccountService.getSyncAccounts>
          >

          let sentMailRows: SentEmailOnboardingRow[] = []
          if (sentMailEnabled && typeof run.user_id === 'string' && run.user_id.length > 0) {
            if (
              accountScope === 'primary' &&
              preferredIntegrationAccountId &&
              !preferProviderPrimary
            ) {
              const preferredAccount = (
                await integrationAccountService.getActiveAccounts(
                  params.context.tenant_id,
                  run.user_id
                )
              ).find((account) => account.id === preferredIntegrationAccountId)
              if (preferredAccount) {
                if (isMailEnabled(preferredAccount)) {
                  syncCandidates = [preferredAccount]
                  preferredSyncAccountMeta = {
                    id: preferredAccount.id,
                    provider: preferredAccount.provider,
                    email: preferredAccount.account_email,
                    label: preferredAccount.account_label,
                  }
                }
              }
            }
            if (syncCandidates.length === 0) {
              const [googleAccounts, microsoftAccounts, imapAccounts] = await Promise.all([
                integrationAccountService.getSyncAccounts(
                  params.context.tenant_id,
                  run.user_id,
                  'google',
                  accountScope
                ),
                integrationAccountService.getSyncAccounts(
                  params.context.tenant_id,
                  run.user_id,
                  'microsoft',
                  accountScope
                ),
                integrationAccountService.getSyncAccounts(
                  params.context.tenant_id,
                  run.user_id,
                  'imap',
                  accountScope
                ),
              ])
              syncCandidates = [...googleAccounts, ...microsoftAccounts, ...imapAccounts].filter(
                isMailEnabled
              )
            }
            effectiveSyncAccountIds = syncCandidates.map((account) => account.id)
            const syncMaxResults = resolveSentMailSyncMaxResults(sentMailWindow)

            // Pull latest mailbox state before onboarding analysis so page-trigger runs are deterministic.
            for (const account of syncCandidates) {
              try {
                const finalProviderResult =
                  account.provider === 'google'
                    ? await externalSyncService.syncGoogle(
                        params.context.tenant_id,
                        run.user_id,
                        account,
                        await integrationAccountService.getValidAccessToken(account),
                        'email',
                        { maxMailResults: syncMaxResults }
                      )
                    : account.provider === 'microsoft'
                      ? await externalSyncService.syncMicrosoft(
                          params.context.tenant_id,
                          run.user_id,
                          account,
                          await integrationAccountService.getValidAccessToken(account),
                          'email',
                          { maxMailResults: syncMaxResults }
                        )
                      : await externalSyncService.syncImapMail(
                          params.context.tenant_id,
                          run.user_id,
                          account
                        )

                const emailResult =
                  'synced_count' in finalProviderResult
                    ? finalProviderResult
                    : finalProviderResult.email
                const providerErrors = Array.isArray(emailResult?.errors)
                  ? emailResult.errors
                  : finalProviderResult.errors

                sentMailSyncResults.push({
                  provider: account.provider,
                  account_id: account.id,
                  account_email: account.account_email,
                  is_primary: account.is_primary,
                  success: finalProviderResult?.success === true,
                  synced_count: Number(emailResult?.synced_count || 0),
                  created: Number(emailResult?.created || 0),
                  updated: Number(emailResult?.updated || 0),
                  deleted: Number(emailResult?.deleted || 0),
                  errors: providerErrors,
                })
              } catch (error: any) {
                sentMailSyncResults.push({
                  provider: account.provider,
                  account_id: account.id,
                  account_email: account.account_email,
                  is_primary: account.is_primary,
                  success: false,
                  synced_count: 0,
                  created: 0,
                  updated: 0,
                  deleted: 0,
                  errors: [error?.message || String(error)],
                })
              }
            }

            let after: string | null = null
            do {
              const page = await listSentEmailOnboardingPage({ tenantId: params.context.tenant_id }, {
                userId: run.user_id, sentMailSince, effectiveSyncAccountIds, senderFilters, senderExcludeFilters, receiverIncludeFilters, receiverExcludeFilters, subjectIncludeFilters, subjectExcludeFilters, contentIncludeFilters, contentExcludeFilters, after,
                size: Math.min(500, sentMailLimit - sentMailRows.length),
              })
              sentMailRows.push(...page.rows as SentEmailOnboardingRow[])
              after = page.next
            } while (after && sentMailRows.length < sentMailLimit)
          }

          const sentMailItems: SentEmailOnboardingItem[] = sentMailRows.slice(0, 120).map((row) => {
            const fromEmail = extractEmailAddress(row.from_addr)
            const recipients = extractEmailAddressList(row.to_addrs)
            const primaryRecipient = recipients[0] || null
            const sentAt = row.sent_at || row.received_at
            return {
              message_id: row.id,
              sent_at: sentAt ? sentAt.toISOString() : null,
              from_email: fromEmail,
              to_recipients: row.to_addrs,
              cc_recipients: row.cc_addrs,
              bcc_recipients: row.bcc_addrs,
              recipient_email: primaryRecipient,
              recipient_domain: extractEmailDomain(primaryRecipient),
              subject: row.subject || '',
              snippet: extractSnippet(row.snippet || row.body_text || '', 320),
            }
          })
          const sentMailMessageCount = sentMailRows.length
          if (sentMailEnabled && sentMailSyncResults.length === 0) {
            throw new Error('No active mail integration account is available for this user.')
          }
          const explicitSenderFilter = senderFilters.length > 0 || senderExcludeFilters.length > 0
          const explicitFilterSummary = [
            senderFilters.length > 0 ? `sender+ ${senderFilters.join(', ')}` : null,
            senderExcludeFilters.length > 0 ? `sender- ${senderExcludeFilters.join(', ')}` : null,
            receiverIncludeFilters.length > 0
              ? `receiver+ ${receiverIncludeFilters.join(', ')}`
              : null,
            receiverExcludeFilters.length > 0
              ? `receiver- ${receiverExcludeFilters.join(', ')}`
              : null,
            subjectIncludeFilters.length > 0
              ? `subject+ ${subjectIncludeFilters.join(', ')}`
              : null,
            subjectExcludeFilters.length > 0
              ? `subject- ${subjectExcludeFilters.join(', ')}`
              : null,
            contentIncludeFilters.length > 0
              ? `content+ ${contentIncludeFilters.join(', ')}`
              : null,
            contentExcludeFilters.length > 0
              ? `content- ${contentExcludeFilters.join(', ')}`
              : null,
          ]
            .filter((item): item is string => Boolean(item))
            .join(' | ')
          const strictFilterMiss =
            sentMailEnabled &&
            (explicitSenderFilter ||
              receiverIncludeFilters.length > 0 ||
              receiverExcludeFilters.length > 0 ||
              subjectIncludeFilters.length > 0 ||
              subjectExcludeFilters.length > 0 ||
              contentIncludeFilters.length > 0 ||
              contentExcludeFilters.length > 0) &&
            sentMailMessageCount === 0
          if (strictFilterMiss) {
            throw new Error(
              `No sent emails matched filter(s) "${explicitFilterSummary}" in window "${sentMailWindow}". Update filters or expand Sent Mail Window.`
            )
          }

          const content = {
            stage,
            person_name: contactName || null,
            legal_name: legalName || null,
            role_title: roleTitle || null,
            industry: industry || null,
            website: website || null,
            linked_urls: linkedUrls,
            sent_email_onboarding: {
              enabled: sentMailEnabled,
              window: sentMailWindow,
              since: sentMailSince ? sentMailSince.toISOString() : null,
              hat_email_filter: hatEmailFilter,
              sender_filters: senderFilters,
              sender_include: senderFilters,
              sender_exclude: senderExcludeFilters,
              receiver_filter: receiverFilter,
              receiver_include: receiverIncludeFilters,
              receiver_exclude: receiverExcludeFilters,
              subject_filter: subjectFilter,
              subject_include: subjectIncludeFilters,
              subject_exclude: subjectExcludeFilters,
              content_filter: contentFilter,
              content_include: contentIncludeFilters,
              content_exclude: contentExcludeFilters,
              message_count: sentMailMessageCount,
              sync: {
                attempted_accounts: sentMailSyncResults.length,
                successful_accounts: sentMailSyncResults.filter((row) => row.success === true)
                  .length,
                failed_accounts: sentMailSyncResults.filter((row) => row.success !== true).length,
                account_scope: accountScope,
                account_scope_effective: accountScope,
                preference: {
                  prefer_provider_primary: preferProviderPrimary,
                  preferred_integration_account_id: preferredIntegrationAccountId,
                },
                preferred_account_applied: preferredSyncAccountMeta,
                preferred_account_source:
                  preferredSyncAccountMeta && !preferProviderPrimary
                    ? 'hat_mailbox_preference'
                    : accountScope === 'all'
                      ? 'all_connected_accounts'
                      : 'provider_primary_fallback',
                effective_account_ids: effectiveSyncAccountIds,
                effective_accounts: syncCandidates.map((account) => ({
                  id: account.id,
                  provider: account.provider,
                  email: account.account_email,
                  label: account.account_label,
                  is_primary: account.is_primary,
                })),
                results: sentMailSyncResults,
              },
              diagnostics:
                sentMailMessageCount > 0
                  ? null
                  : sentMailSyncResults.length === 0
                    ? 'No active mail integration account is available for this user.'
                    : explicitFilterSummary
                      ? `No sent emails matched filter(s): ${explicitFilterSummary}.`
                      : 'No outbound emails available in synced mailbox data.',
              sender_filter_fallback_used:
                triggerSenderFilters.length === 0 &&
                (profileSenderInclude.length > 0 || Boolean(identityHatEmail)),
              items: sentMailItems,
            },
          }
          await upsertHatResearchStage({
            tenantId: params.context.tenant_id,
            hatId: action.payload.hat_id,
            runId: run.id,
            traceId: params.traceId,
            stage,
            content,
          })
          outputs.push({ type: 'hat.onboarding_research_stage.result', stage, content })
          break
        }

        if (stage === 'sent_incoming_map') {
          if (typeof run.user_id !== 'string' || run.user_id.length === 0) {
            throw new Error('Sent/incoming map stage requires workflow run user_id.')
          }
          const contextStage = await readHatResearchStage({
            tenantId: params.context.tenant_id,
            runId: run.id,
            stage: 'context',
          })
          const content = await sentContactIntelligenceService.buildSentIncomingMap({
            tenantId: params.context.tenant_id,
            userId: run.user_id,
            contextStage: contextStage || {},
            includeCc: !('include_cc' in action.payload) || action.payload.include_cc !== false,
          })
          await upsertHatResearchStage({
            tenantId: params.context.tenant_id,
            hatId: action.payload.hat_id,
            runId: run.id,
            traceId: params.traceId,
            stage,
            content,
          })
          outputs.push({ type: 'hat.onboarding_research_stage.result', stage, content })
          break
        }

        if (stage === 'language_keyword_extract') {
          const mapStage = await readHatResearchStage({
            tenantId: params.context.tenant_id,
            runId: run.id,
            stage: 'sent_incoming_map',
          })
          const content = sentContactIntelligenceService.buildLanguageKeywordExtraction({
            mapStage: mapStage || {},
          })
          await upsertHatResearchStage({
            tenantId: params.context.tenant_id,
            hatId: action.payload.hat_id,
            runId: run.id,
            traceId: params.traceId,
            stage,
            content,
          })
          outputs.push({ type: 'hat.onboarding_research_stage.result', stage, content })
          break
        }

        if (stage === 'hat_initiative_task_hints') {
          const mapStage = await readHatResearchStage({
            tenantId: params.context.tenant_id,
            runId: run.id,
            stage: 'sent_incoming_map',
          })
          const content = await sentContactIntelligenceService.buildHatInitiativeTaskHints({
            tenantId: params.context.tenant_id,
            hatId: action.payload.hat_id,
            mapStage: mapStage || {},
          })
          await upsertHatResearchStage({
            tenantId: params.context.tenant_id,
            hatId: action.payload.hat_id,
            runId: run.id,
            traceId: params.traceId,
            stage,
            content,
          })
          outputs.push({ type: 'hat.onboarding_research_stage.result', stage, content })
          break
        }

        if (stage === 'contact_candidate_generate') {
          if (typeof run.user_id !== 'string' || run.user_id.length === 0) {
            throw new Error('Contact candidate stage requires workflow run user_id.')
          }
          const mapStage = await readHatResearchStage({
            tenantId: params.context.tenant_id,
            runId: run.id,
            stage: 'sent_incoming_map',
          })
          const languageStage = await readHatResearchStage({
            tenantId: params.context.tenant_id,
            runId: run.id,
            stage: 'language_keyword_extract',
          })
          const hintsStage = await readHatResearchStage({
            tenantId: params.context.tenant_id,
            runId: run.id,
            stage: 'hat_initiative_task_hints',
          })
          const content = await sentContactIntelligenceService.upsertContactCandidates({
            tenantId: params.context.tenant_id,
            userId: run.user_id,
            hatId: action.payload.hat_id,
            mapStage: mapStage || {},
            languageStage: languageStage || null,
            hintsStage: hintsStage || null,
          })
          await upsertHatResearchStage({
            tenantId: params.context.tenant_id,
            hatId: action.payload.hat_id,
            runId: run.id,
            traceId: params.traceId,
            stage,
            content,
          })
          outputs.push({ type: 'hat.onboarding_research_stage.result', stage, content })
          mutationCount += 1
          break
        }

        if (stage === 'association_upsert') {
          const mapStage = await readHatResearchStage({
            tenantId: params.context.tenant_id,
            runId: run.id,
            stage: 'sent_incoming_map',
          })
          const candidateStage = await readHatResearchStage({
            tenantId: params.context.tenant_id,
            runId: run.id,
            stage: 'contact_candidate_generate',
          })
          const hintsStage = await readHatResearchStage({
            tenantId: params.context.tenant_id,
            runId: run.id,
            stage: 'hat_initiative_task_hints',
          })
          const content = await sentContactIntelligenceService.upsertAssociations({
            tenantId: params.context.tenant_id,
            hatId: action.payload.hat_id,
            mapStage: mapStage || {},
            candidateStage: candidateStage || {},
            hintsStage: hintsStage || null,
          })
          await upsertHatResearchStage({
            tenantId: params.context.tenant_id,
            hatId: action.payload.hat_id,
            runId: run.id,
            traceId: params.traceId,
            stage,
            content,
          })
          outputs.push({ type: 'hat.onboarding_research_stage.result', stage, content })
          mutationCount += 1
          break
        }

        if (stage === 'seed_queries') {
          const contextStage = await readHatResearchStage({
            tenantId: params.context.tenant_id,
            runId: run.id,
            stage: 'context',
          })
          const contactName =
            typeof contextStage?.person_name === 'string' ? contextStage.person_name : ''
          const legalName =
            typeof contextStage?.legal_name === 'string' ? contextStage.legal_name : ''
          const industry = typeof contextStage?.industry === 'string' ? contextStage.industry : ''
          const website = typeof contextStage?.website === 'string' ? contextStage.website : ''
          const roleTitle =
            typeof contextStage?.role_title === 'string' ? contextStage.role_title : ''
          const queries = buildOnboardingSeedQueries({
            contactName,
            legalName,
            industry,
            website,
            roleTitle,
            limit: maxWebResults,
          })
          const content = { stage, query_count: queries.length, queries }
          await upsertHatResearchStage({
            tenantId: params.context.tenant_id,
            hatId: action.payload.hat_id,
            runId: run.id,
            traceId: params.traceId,
            stage,
            content,
          })
          outputs.push({ type: 'hat.onboarding_research_stage.result', stage, content })
          break
        }

        if (stage === 'web_search') {
          const seedStage = await readHatResearchStage({
            tenantId: params.context.tenant_id,
            runId: run.id,
            stage: 'seed_queries',
          })
          const queries = Array.isArray(seedStage?.queries)
            ? seedStage.queries.filter((q): q is string => typeof q === 'string')
            : []
          const results: Array<Record<string, unknown>> = []
          const providerErrors: string[] = []
          for (const query of queries.slice(0, maxWebResults)) {
            try {
              const searchResult = await searchService.search(
                { query, provider: 'auto', limit: 5 },
                {
                  tenantId: params.context.tenant_id,
                  userId:
                    params.context.principal.type === 'human'
                      ? params.context.principal.id
                      : undefined,
                }
              )
              for (const row of searchResult.results || []) {
                results.push({
                  query,
                  title: row.title || 'Search result',
                  url: row.url || null,
                  snippet: row.snippet || '',
                })
              }
            } catch (error) {
              const message =
                error instanceof Error ? error.message : 'Unknown search provider failure'
              providerErrors.push(`${query}: ${message}`)
            }
          }
          const content = {
            stage,
            query_count: queries.length,
            result_count: results.length,
            provider_errors: providerErrors.slice(0, 20),
            results,
          }
          await upsertHatResearchStage({
            tenantId: params.context.tenant_id,
            hatId: action.payload.hat_id,
            runId: run.id,
            traceId: params.traceId,
            stage,
            content,
          })
          outputs.push({
            type: 'hat.onboarding_research_stage.result',
            stage,
            content: { stage, query_count: queries.length, result_count: results.length },
          })
          break
        }

        if (
          stage === 'extract_pages' ||
          stage === 'extract_linkedin' ||
          stage === 'extract_linkedin_playwright'
        ) {
          const contextStage = await readHatResearchStage({
            tenantId: params.context.tenant_id,
            runId: run.id,
            stage: 'context',
          })
          const webStage = await readHatResearchStage({
            tenantId: params.context.tenant_id,
            runId: run.id,
            stage: 'web_search',
          })
          const website = typeof contextStage?.website === 'string' ? contextStage.website : ''
          const linkedUrls = Array.isArray(contextStage?.linked_urls)
            ? contextStage.linked_urls.filter((url): url is string => typeof url === 'string')
            : []
          const webUrls = Array.isArray(webStage?.results)
            ? webStage.results
                .map((row) =>
                  row && typeof row === 'object' ? (row as Record<string, unknown>).url : null
                )
                .filter((url): url is string => typeof url === 'string')
            : []
          const webSnippetByUrl = new Map<string, string>()
          if (Array.isArray(webStage?.results)) {
            for (const row of webStage.results) {
              if (!row || typeof row !== 'object') continue
              const candidate = row as Record<string, unknown>
              const url = typeof candidate.url === 'string' ? candidate.url : ''
              const snippet = typeof candidate.snippet === 'string' ? candidate.snippet : ''
              if (url && snippet && !webSnippetByUrl.has(url)) {
                webSnippetByUrl.set(url, extractSnippet(snippet, 320))
              }
            }
          }
          const allUrls = Array.from(
            new Set([...(website ? [website] : []), ...linkedUrls, ...webUrls])
          )
          const targetUrls =
            stage === 'extract_linkedin' || stage === 'extract_linkedin_playwright'
              ? allUrls.filter((url) => {
                  const domain = safeUrlDomain(url)
                  return domain === 'linkedin.com' || domain === 'www.linkedin.com'
                })
              : allUrls
          const priorLinkedInStage =
            stage === 'extract_linkedin_playwright'
              ? await readHatResearchStage({
                  tenantId: params.context.tenant_id,
                  runId: run.id,
                  stage: 'extract_linkedin',
                })
              : null
          const candidateUrls =
            stage === 'extract_linkedin_playwright'
              ? (() => {
                  const priorItems = Array.isArray(priorLinkedInStage?.items)
                    ? priorLinkedInStage.items.filter(
                        (item): item is Record<string, unknown> =>
                          !!item && typeof item === 'object'
                      )
                    : []
                  const blockedUrls = priorItems
                    .filter((item) => {
                      const snippet = typeof item.snippet === 'string' ? item.snippet : ''
                      const contentExcerpt =
                        typeof item.content_excerpt === 'string' ? item.content_excerpt : ''
                      return (
                        (!snippet && !contentExcerpt) ||
                        isLikelyLinkedInBlocked({
                          title: typeof item.title === 'string' ? item.title : null,
                          snippet,
                          content_excerpt: contentExcerpt,
                          error: typeof item.error === 'string' ? item.error : '',
                          status: typeof item.status === 'string' ? item.status : '',
                        })
                      )
                    })
                    .map((item) => (typeof item.url === 'string' ? item.url : ''))
                    .filter((url): url is string => url.length > 0)
                  return blockedUrls.length > 0 ? Array.from(new Set(blockedUrls)) : targetUrls
                })()
              : targetUrls
          const urls = candidateUrls.slice(0, maxPages)
          const extracted =
            stage === 'extract_linkedin_playwright'
              ? await Promise.all(
                  urls.map((url) => fetchLinkedInWithPlaywright(url, Math.min(maxChars, 3500)))
                )
              : await Promise.all(
                  urls.map((url) =>
                    fetchAndExtractPage(
                      url,
                      stage === 'extract_linkedin' ? Math.min(maxChars, 3500) : maxChars
                    )
                  )
                )
          const items = extracted.map((row) => {
            const hasText =
              (typeof row.content_excerpt === 'string' && row.content_excerpt.trim().length > 0) ||
              (typeof row.snippet === 'string' && row.snippet.trim().length > 0)
            if (hasText) return row
            const fallbackSnippet = webSnippetByUrl.get(row.url) || ''
            if (!fallbackSnippet) return row
            return {
              ...row,
              snippet: fallbackSnippet,
              extraction_note:
                stage === 'extract_linkedin'
                  ? 'Direct LinkedIn extraction blocked (auth/anti-bot). Using SERP snippet fallback.'
                  : 'Direct page extraction unavailable. Using SERP snippet fallback.',
            }
          })
          const blocked_count =
            stage === 'extract_linkedin' || stage === 'extract_linkedin_playwright'
              ? items.filter((row) =>
                  isLikelyLinkedInBlocked({
                    title: row.title,
                    snippet: row.snippet,
                    content_excerpt: row.content_excerpt,
                    error: row.error,
                    status: row.status,
                  })
                ).length
              : 0
          const needs_playwright_fallback = stage === 'extract_linkedin' && blocked_count > 0
          const content = {
            stage,
            url_count: urls.length,
            extracted_count: items.length,
            blocked_count,
            needs_playwright_fallback,
            items,
          }
          await upsertHatResearchStage({
            tenantId: params.context.tenant_id,
            hatId: action.payload.hat_id,
            runId: run.id,
            traceId: params.traceId,
            stage,
            content,
          })
          outputs.push({
            type: 'hat.onboarding_research_stage.result',
            stage,
            content: {
              stage,
              url_count: urls.length,
              extracted_count: items.length,
              blocked_count,
              needs_playwright_fallback,
            },
          })
          break
        }

        if (stage === 'normalize_evidence') {
          const contextStage = await readHatResearchStage({
            tenantId: params.context.tenant_id,
            runId: run.id,
            stage: 'context',
          })
          const webStage = await readHatResearchStage({
            tenantId: params.context.tenant_id,
            runId: run.id,
            stage: 'web_search',
          })
          const pagesStage = await readHatResearchStage({
            tenantId: params.context.tenant_id,
            runId: run.id,
            stage: 'extract_pages',
          })
          const linkedStage = await readHatResearchStage({
            tenantId: params.context.tenant_id,
            runId: run.id,
            stage: 'extract_linkedin',
          })
          const linkedPlaywrightStage = await readHatResearchStage({
            tenantId: params.context.tenant_id,
            runId: run.id,
            stage: 'extract_linkedin_playwright',
          })
          const webRows = Array.isArray(webStage?.results)
            ? webStage.results.filter(
                (item): item is Record<string, unknown> => !!item && typeof item === 'object'
              )
            : []
          const pageRows = Array.isArray(pagesStage?.items)
            ? pagesStage.items.filter(
                (item): item is Record<string, unknown> => !!item && typeof item === 'object'
              )
            : []
          const linkedRows = Array.isArray(linkedStage?.items)
            ? linkedStage.items.filter(
                (item): item is Record<string, unknown> => !!item && typeof item === 'object'
              )
            : []
          const linkedPlaywrightRows = Array.isArray(linkedPlaywrightStage?.items)
            ? linkedPlaywrightStage.items.filter(
                (item): item is Record<string, unknown> => !!item && typeof item === 'object'
              )
            : []
          const sentMailRows = Array.isArray((contextStage as any)?.sent_email_onboarding?.items)
            ? ((contextStage as any).sent_email_onboarding.items as Array<Record<string, unknown>>)
            : []
          const website = typeof contextStage?.website === 'string' ? contextStage.website : ''
          const linkedUrls = Array.isArray(contextStage?.linked_urls)
            ? contextStage.linked_urls.filter((url): url is string => typeof url === 'string')
            : []
          const firstPartyUrls = new Set<string>(
            [website, ...linkedUrls].filter(
              (url): url is string => typeof url === 'string' && url.length > 0
            )
          )
          const firstPartyDomains = new Set<string>(
            Array.from(firstPartyUrls)
              .map((url) => safeUrlDomain(url))
              .filter((domain): domain is string => typeof domain === 'string' && domain.length > 0)
          )
          const rawEvidence = [
            ...webRows.map((row) => ({
              url: typeof row.url === 'string' ? row.url : null,
              domain: safeUrlDomain(typeof row.url === 'string' ? row.url : '') || null,
              title: typeof row.title === 'string' ? row.title : null,
              snippet: typeof row.snippet === 'string' ? extractSnippet(row.snippet, 320) : '',
              source_type: 'search_result',
              subject_type: 'company',
            })),
            ...[...pageRows, ...linkedRows, ...linkedPlaywrightRows].map((row) => ({
              url: typeof row.url === 'string' ? row.url : null,
              domain:
                typeof row.domain === 'string'
                  ? row.domain
                  : safeUrlDomain(typeof row.url === 'string' ? row.url : '') || null,
              title: typeof row.title === 'string' ? row.title : null,
              snippet:
                typeof row.content_excerpt === 'string'
                  ? extractSnippet(row.content_excerpt, 320)
                  : typeof row.snippet === 'string'
                    ? extractSnippet(row.snippet, 320)
                    : '',
              source_type: (typeof row.domain === 'string' ? row.domain : '').includes(
                'linkedin.com'
              )
                ? 'linkedin'
                : 'website',
              subject_type: 'company',
              source_origin:
                typeof row.source_origin === 'string'
                  ? row.source_origin
                  : typeof row.url === 'string' && row.url === website
                    ? 'hat_primary_website'
                    : typeof row.url === 'string' && linkedUrls.includes(row.url)
                      ? (typeof row.domain === 'string' ? row.domain : '').includes('linkedin.com')
                        ? 'hat_linkedin'
                        : 'hat_link'
                      : 'web_extract',
            })),
            ...sentMailRows.map((row) => ({
              url: null,
              domain:
                typeof row.recipient_domain === 'string'
                  ? row.recipient_domain
                  : extractEmailDomain(
                      typeof row.recipient_email === 'string' ? row.recipient_email : null
                    ),
              title:
                typeof row.subject === 'string' && row.subject.trim().length > 0
                  ? row.subject
                  : 'Sent email',
              snippet:
                typeof row.snippet === 'string'
                  ? extractSnippet(row.snippet, 320)
                  : typeof row.body_text === 'string'
                    ? extractSnippet(row.body_text, 320)
                    : '',
              source_type: 'email_sent',
              subject_type: 'communication',
              source_origin: 'sent_mail_onboarding',
              sent_at: typeof row.sent_at === 'string' ? row.sent_at : null,
            })),
          ]
          const seen = new Set<string>()
          const normalized = rawEvidence
            .map((item) => {
              const key = `${item.domain || ''}|${item.title || ''}|${(item.snippet || '').slice(0, 80)}`
              if (seen.has(key)) return null
              seen.add(key)
              return {
                ...item,
                confidence: scoreEvidenceItem(item as Record<string, unknown>, {
                  firstPartyDomains,
                  firstPartyUrls,
                }),
              }
            })
            .filter((item) => item !== null)
            .slice(0, 1000)
          const content = { stage, item_count: normalized.length, items: normalized }
          await upsertHatResearchStage({
            tenantId: params.context.tenant_id,
            hatId: action.payload.hat_id,
            runId: run.id,
            traceId: params.traceId,
            stage,
            content,
          })
          outputs.push({
            type: 'hat.onboarding_research_stage.result',
            stage,
            content: { stage, item_count: normalized.length },
          })
          break
        }

        if (stage === 'summarize') {
          const normalizeStage = await readHatResearchStage({
            tenantId: params.context.tenant_id,
            runId: run.id,
            stage: 'normalize_evidence',
          })
          const sentMapStage = await readHatResearchStage({
            tenantId: params.context.tenant_id,
            runId: run.id,
            stage: 'sent_incoming_map',
          })
          const languageStage = await readHatResearchStage({
            tenantId: params.context.tenant_id,
            runId: run.id,
            stage: 'language_keyword_extract',
          })
          const hintsStage = await readHatResearchStage({
            tenantId: params.context.tenant_id,
            runId: run.id,
            stage: 'hat_initiative_task_hints',
          })
          const candidateStage = await readHatResearchStage({
            tenantId: params.context.tenant_id,
            runId: run.id,
            stage: 'contact_candidate_generate',
          })
          const associationStage = await readHatResearchStage({
            tenantId: params.context.tenant_id,
            runId: run.id,
            stage: 'association_upsert',
          })
          const contextStage = await readHatResearchStage({
            tenantId: params.context.tenant_id,
            runId: run.id,
            stage: 'context',
          })
          const sentCounterparties = Array.isArray(sentMapStage?.counterparties)
            ? sentMapStage.counterparties.filter(
                (item): item is Record<string, unknown> => !!item && typeof item === 'object'
              )
            : []
          const candidateRows = Array.isArray(candidateStage?.candidate_rows)
            ? candidateStage.candidate_rows.filter(
                (item): item is Record<string, unknown> => !!item && typeof item === 'object'
              )
            : []
          let content: Record<string, unknown>

          if (
            sentCounterparties.length > 0 ||
            candidateRows.length > 0 ||
            sentMapStage ||
            languageStage ||
            hintsStage ||
            associationStage
          ) {
            const counterpartiesRanked = sentCounterparties
              .map((row) => ({
                email: typeof row.email === 'string' ? row.email : null,
                display_name: typeof row.display_name === 'string' ? row.display_name : null,
                domain: typeof row.domain === 'string' ? row.domain : null,
                outbound_count: Number(row.outbound_count || 0),
                inbound_count: Number(row.inbound_count || 0),
                last_subject: typeof row.last_subject === 'string' ? row.last_subject : null,
              }))
              .filter((row) => !!row.email)
              .sort((a, b) => {
                if (b.outbound_count !== a.outbound_count)
                  return b.outbound_count - a.outbound_count
                if (b.inbound_count !== a.inbound_count) return b.inbound_count - a.inbound_count
                return String(a.email).localeCompare(String(b.email))
              })
              .slice(0, 20)

            const openItemHints = Array.isArray(hintsStage?.by_email)
              ? hintsStage.by_email
                  .filter(
                    (item): item is Record<string, unknown> => !!item && typeof item === 'object'
                  )
                  .map((row) => ({
                    email: typeof row.email === 'string' ? row.email : null,
                    initiative_ids: Array.isArray(row.initiative_ids) ? row.initiative_ids : [],
                    task_ids: Array.isArray(row.task_ids) ? row.task_ids : [],
                  }))
                  .filter(
                    (row) => row.email && (row.initiative_ids.length > 0 || row.task_ids.length > 0)
                  )
                  .slice(0, 20)
              : []

            const candidatePreview = candidateRows
              .map((row) => ({
                email: typeof row.email_norm === 'string' ? row.email_norm : null,
                display_name: typeof row.display_name === 'string' ? row.display_name : null,
                company_name: typeof row.company_name === 'string' ? row.company_name : null,
                outbound_count: Number(row.outbound_count || 0),
                inbound_count: Number(row.inbound_count || 0),
                status: typeof row.status === 'string' ? row.status : null,
              }))
              .filter((row) => !!row.email)
              .slice(0, 20)

            const counterpartiesCount = Number(sentMapStage?.counterparties_count || 0)
            const pendingCandidates = Number(candidateStage?.pending_candidates || 0)
            const linkedExisting = Number(candidateStage?.linked_existing || 0)
            const linkedContacts = Number(associationStage?.linked_contacts || 0)
            const outboundScanned = Number(sentMapStage?.outbound_messages_scanned || 0)
            const inboundScanned = Number(sentMapStage?.inbound_messages_scanned || 0)
            const sentOnboardingContext = asRecord((contextStage as any)?.sent_email_onboarding)
            const sentDiagnostics =
              typeof sentOnboardingContext.diagnostics === 'string'
                ? sentOnboardingContext.diagnostics
                : null
            const syncResultRows = Array.isArray(asRecord(sentOnboardingContext.sync).results)
              ? (asRecord(sentOnboardingContext.sync).results as Array<Record<string, unknown>>)
              : []
            const syncErrors = syncResultRows
              .flatMap((row) => (Array.isArray(row.errors) ? row.errors : []))
              .map((value) => String(value))
              .filter((value) => value.length > 0)
              .slice(0, 2)
            const zeroDataHint =
              outboundScanned === 0 && inboundScanned === 0
                ? sentDiagnostics ||
                  (syncErrors.length > 0
                    ? `Mail sync issue: ${syncErrors.join(' | ')}`
                    : 'No qualifying mailbox data was available for this run.')
                : null
            const confidence = Math.min(
              100,
              30 +
                Math.min(30, Math.round(counterpartiesCount / 3)) +
                Math.min(20, pendingCandidates * 2) +
                Math.min(20, linkedContacts * 2)
            )

            content = {
              stage,
              confidence,
              domain_count: Array.from(
                new Set(
                  counterpartiesRanked
                    .map((row) => (typeof row.domain === 'string' ? row.domain : null))
                    .filter((row): row is string => Boolean(row))
                )
              ).length,
              finding_count: candidatePreview.length,
              summary: `Scanned ${outboundScanned} sent and ${inboundScanned} inbound emails. Found ${counterpartiesCount} counterparties, ${pendingCandidates} pending contact candidates, and ${linkedExisting} existing matches.${zeroDataHint ? ` ${zeroDataHint}` : ''}`,
              findings: candidatePreview.map((row) => ({
                title: row.display_name || row.email || 'Contact candidate',
                summary: `${row.company_name || 'n/a'} · out ${row.outbound_count} / in ${row.inbound_count}`,
                confidence: Math.min(100, 50 + row.outbound_count * 3 + row.inbound_count * 2),
                source_url: null,
              })),
              context: contextStage || {},
              sent_vs_incoming_summary: {
                outbound_messages_scanned: Number(sentMapStage?.outbound_messages_scanned || 0),
                inbound_messages_scanned: Number(sentMapStage?.inbound_messages_scanned || 0),
                counterparties_count: counterpartiesCount,
              },
              counterparties_ranked: counterpartiesRanked,
              keyword_hits_by_language: {
                language_totals:
                  languageStage && typeof languageStage.language_totals === 'object'
                    ? languageStage.language_totals
                    : {},
                keyword_totals:
                  languageStage && typeof languageStage.keyword_totals === 'object'
                    ? languageStage.keyword_totals
                    : {},
              },
              used_for: {
                sent_incoming_map: 'Build counterparties map from sent and inbound email trails.',
                language_keyword_extract:
                  'Detect language and intent keyword patterns (request, offer, invoice, meeting, deadline, follow-up).',
                hat_initiative_task_hints:
                  'Map counterparties to likely initiatives and open tasks by text overlap.',
                contact_candidate_generate:
                  'Create pending contact candidates for review when no existing contact matches.',
                association_upsert:
                  'Persist deterministic message/contact relations and hat/initiative links for matched contacts.',
              },
              open_item_hints: openItemHints,
            }
          } else {
            const evidence = Array.isArray(normalizeStage?.items)
              ? normalizeStage.items.filter(
                  (item): item is Record<string, unknown> => !!item && typeof item === 'object'
                )
              : []
            const ranked = evidence
              .slice()
              .sort(
                (a, b) => Number((b as any).confidence || 0) - Number((a as any).confidence || 0)
              )
            const highSignal = ranked.filter((item) => Number((item as any).confidence || 0) >= 35)
            const top = (highSignal.length > 0 ? highSignal : ranked).slice(0, 8)
            const domains = Array.from(
              new Set(
                top
                  .map((item) =>
                    typeof (item as any).domain === 'string' ? (item as any).domain : null
                  )
                  .filter((item): item is string => Boolean(item))
              )
            )
            const findings = top.map((item) => ({
              title: (item as any).title || (item as any).domain || 'Research finding',
              summary: (item as any).snippet || '',
              confidence: Number((item as any).confidence || 0),
              source_url: (item as any).url || null,
            }))
            const confidence = Math.min(
              100,
              Math.round(
                (findings.reduce((sum, row) => sum + Number(row.confidence || 0), 0) /
                  Math.max(1, findings.length)) *
                  0.7 +
                  Math.min(30, domains.length * 4)
              )
            )
            content = {
              stage,
              confidence,
              domain_count: domains.length,
              finding_count: findings.length,
              summary:
                findings.length > 0
                  ? `Collected ${findings.length} onboarding findings across ${domains.length} domains.`
                  : 'No strong external findings were extracted.',
              findings,
              context: contextStage || {},
            }
            await persistSnippetCandidatesFromFindings({
              tenantId: params.context.tenant_id,
              hatId: action.payload.hat_id,
              runId: run.id,
              nodeId: null,
              findings,
              actorUserId:
                params.context.principal.type === 'human' ? params.context.principal.id : null,
            })
          }
          await upsertHatResearchStage({
            tenantId: params.context.tenant_id,
            hatId: action.payload.hat_id,
            runId: run.id,
            traceId: params.traceId,
            stage,
            content,
          })
          outputs.push({ type: 'hat.onboarding_research_stage.result', stage, content })
          break
        }
        throw new Error(`Unhandled hat.onboarding_research_stage branch: ${String(stage)}`)
      }
      case 'hat.onboarding_research_persist': {
        const run = await resolveWorkflowRunByTrace(params.context.tenant_id, params.traceId)
        if (!run?.id) {
          throw new Error('Workflow run context missing for hat.onboarding_research_persist.')
        }
        const normalizedStage = await readHatResearchStage({
          tenantId: params.context.tenant_id,
          runId: run.id,
          stage: 'normalize_evidence',
        })
        const summaryStage = await readHatResearchStage({
          tenantId: params.context.tenant_id,
          runId: run.id,
          stage: 'summarize',
        })
        const evidenceItems = Array.isArray(normalizedStage?.items)
          ? normalizedStage.items.filter(
              (item): item is Record<string, unknown> => !!item && typeof item === 'object'
            )
          : []
        const report = summaryStage || {
          confidence: 0,
          domain_count: 0,
          finding_count: 0,
          summary: 'No summary stage found.',
          findings: [],
        }
        const db = getDatabase()
        const now = new Date()
        const reportId = crypto.randomUUID()
        const artifactId = crypto.randomUUID()
        await db
          .insertInto('hat_research_report')
          .values({
            id: reportId,
            tenant_id: params.context.tenant_id,
            hat_id: action.payload.hat_id,
            automation_run_id: run.id,
            trace_id: params.traceId,
            status: 'final',
            quality_json: {
              confidence: (report as any).confidence ?? null,
              finding_count: Array.isArray((report as any).findings)
                ? (report as any).findings.length
                : null,
            } as any,
            report_json: report as any,
            created_at: now,
            updated_at: now,
          })
          .execute()

        if (evidenceItems.length > 0) {
          await db
            .insertInto('hat_research_evidence')
            .values(
              evidenceItems.map((item: any) => ({
                id: crypto.randomUUID(),
                tenant_id: params.context.tenant_id,
                report_id: reportId,
                source_url: typeof item.url === 'string' ? item.url : null,
                source_domain: safeUrlDomain(typeof item.url === 'string' ? item.url : '') || null,
                source_type: typeof item.source_type === 'string' ? item.source_type : 'website',
                subject_type: typeof item.subject_type === 'string' ? item.subject_type : 'company',
                summary:
                  typeof item.summary === 'string'
                    ? decodeHtmlEntities(item.summary)
                    : typeof item.snippet === 'string'
                      ? decodeHtmlEntities(item.snippet)
                      : null,
                facts_json: item as any,
                confidence:
                  typeof item.confidence === 'number'
                    ? Math.max(0, Math.min(100, item.confidence))
                    : null,
                node_id: null,
                action_log_id: null,
                trace_id: params.traceId,
                created_at: now,
              }))
            )
            .execute()
        }

        await db
          .insertInto('workflow_result_artifact')
          .values({
            id: artifactId,
            tenant_id: params.context.tenant_id,
            automation_id: run.automation_id || null,
            automation_run_id: run.id,
            hat_id: action.payload.hat_id,
            artifact_type: 'hat_research_report',
            artifact_version: 1,
            status: 'final',
            content_json: {
              report_id: reportId,
              report,
              evidence_count: evidenceItems.length,
            } as any,
            summary_text:
              typeof (report as any).summary === 'string'
                ? decodeHtmlEntities((report as any).summary)
                : null,
            created_at: now,
            updated_at: now,
          })
          .onConflict((oc) =>
            oc.column('automation_run_id').doUpdateSet({
              content_json: {
                report_id: reportId,
                report,
                evidence_count: evidenceItems.length,
              } as any,
              summary_text:
                typeof (report as any).summary === 'string'
                  ? decodeHtmlEntities((report as any).summary)
                  : null,
              updated_at: now,
            })
          )
          .execute()

        outputs.push({
          type: 'hat.onboarding_research_persist.result',
          report_id: reportId,
          artifact_id: artifactId,
          evidence_count: evidenceItems.length,
        })
        mutationCount += 1
        break
      }
      case 'research.report_persist': {
        const db = getDatabase()
        const now = new Date()
        const run = await db
          .selectFrom('automation_run')
          .select(['id', 'automation_id', 'trace_id', 'status'])
          .where('tenant_id', '=', params.context.tenant_id)
          .where('trace_id', '=', params.traceId)
          .orderBy('created_at', 'desc')
          .executeTakeFirst()
        const reportId = crypto.randomUUID()
        const artifactId = crypto.randomUUID()

        await db
          .insertInto('hat_research_report')
          .values({
            id: reportId,
            tenant_id: params.context.tenant_id,
            hat_id: action.payload.hat_id,
            automation_run_id: run?.id || null,
            trace_id: params.traceId,
            status: 'final',
            quality_json: {
              confidence: (action.payload.report as any)?.confidence ?? null,
              finding_count: Array.isArray((action.payload.report as any)?.findings)
                ? (action.payload.report as any).findings.length
                : null,
            } as any,
            report_json: action.payload.report as any,
            created_at: now,
            updated_at: now,
          })
          .execute()

        const evidenceItems = (action.payload.evidence_items || []).slice(0, 1000)
        if (evidenceItems.length > 0) {
          await db
            .insertInto('hat_research_evidence')
            .values(
              evidenceItems.map((item: any) => ({
                id: crypto.randomUUID(),
                tenant_id: params.context.tenant_id,
                report_id: reportId,
                source_url: typeof item.url === 'string' ? item.url : null,
                source_domain: safeUrlDomain(typeof item.url === 'string' ? item.url : '') || null,
                source_type: typeof item.source_type === 'string' ? item.source_type : 'website',
                subject_type: typeof item.subject_type === 'string' ? item.subject_type : 'company',
                summary: typeof item.summary === 'string' ? decodeHtmlEntities(item.summary) : null,
                facts_json: item as any,
                confidence:
                  typeof item.confidence === 'number'
                    ? Math.max(0, Math.min(100, item.confidence))
                    : null,
                node_id: typeof item.node_id === 'string' ? item.node_id : null,
                action_log_id: typeof item.action_log_id === 'string' ? item.action_log_id : null,
                trace_id: params.traceId,
                created_at: now,
              }))
            )
            .execute()
        }

        await db
          .insertInto('workflow_result_artifact')
          .values({
            id: artifactId,
            tenant_id: params.context.tenant_id,
            automation_id: run?.automation_id || null,
            automation_run_id: run?.id || null,
            hat_id: action.payload.hat_id,
            artifact_type: 'hat_research_report',
            artifact_version: 1,
            status: 'final',
            content_json: {
              report_id: reportId,
              report: action.payload.report,
              evidence_count: evidenceItems.length,
            } as any,
            summary_text:
              typeof (action.payload.report as any)?.summary === 'string'
                ? decodeHtmlEntities((action.payload.report as any).summary)
                : null,
            created_at: now,
            updated_at: now,
          })
          .execute()

        outputs.push({
          type: 'research.report_persist.result',
          report_id: reportId,
          artifact_id: artifactId,
          evidence_count: evidenceItems.length,
        })
        mutationCount += 1
        break
      }
      case 'agent.get_resolved_prompt_preview': {
        const resolved = await agentRuntimeService.getResolvedPromptPreview(
          params.context.tenant_id,
          action.payload.agent_id,
          action.payload.hat_id ?? null
        )
        outputs.push({
          type: 'agent.get_resolved_prompt_preview.result',
          ...resolved,
        })
        links.push({
          type: 'agent',
          id: action.payload.agent_id,
          url: `/employees/${action.payload.agent_id}`,
        })
        assistantTextOverride = 'Resolved prompt preview generated.'
        break
      }
      case 'task.review': {
        const { task, changed } = await taskService.review(
          action.payload.task_id,
          action.payload.change,
          actorContext,
          params.context.tenant_id
        )
        if (changed) mutationCount += 1
        outputs.push({ type: 'task.review.result', task })
        break
      }
      case 'task.create': {
        if (
          params.context.actor.type === 'agent' &&
          action.payload.assigned_agent_id != null &&
          action.payload.assigned_agent_id !== params.context.actor.id
        ) {
          throw new OperationError(
            'AI employees cannot assign tasks to another employee through task.create; use governed employee delegation.',
            'POLICY_VIOLATION',
            403
          )
        }

        let assigneeUserProfileId = action.payload.assignee_user_profile_id ?? undefined
        let assignedAgentId = action.payload.assigned_agent_id ?? undefined
        // Only a chat says null on purpose. The other callers write it for a field nobody filled.
        const nobody = params.source === 'chat' && action.payload.assignee_user_profile_id === null
        if (!nobody && !assigneeUserProfileId && !assignedAgentId && action.payload.ai_assignment_mode !== 'team_queue') {
          const requesterUserId = resolveCalendarOwnerId(params.context)
          if (requesterUserId) {
            const requesterProfile = await (getDatabase() as any)
              .selectFrom('user_profiles')
              .innerJoin('user_roles as membership', 'membership.user_id', 'user_profiles.user_id')
              .select('user_profiles.id')
              .where('membership.tenant_id', '=', params.context.tenant_id)
              .where('user_profiles.user_id', '=', requesterUserId)
              .executeTakeFirst()
            if (!requesterProfile) {
              throw new OperationError('Task requester profile not found for tenant.', 'NOT_FOUND', 404)
            }
            assigneeUserProfileId = requesterProfile.id
          } else if (params.context.actor.type === 'agent') {
            assignedAgentId = params.context.actor.id
          }
        }

        const normalizedTitle =
          params.source === 'chat'
            ? normalizeTaskTitleForChat(action.payload.title)
            : action.payload.title.trim()
        const created = await taskService.create(
          {
            tenantId: params.context.tenant_id,
            origin: action.payload.origin ?? (params.context.thread_id
              ? { origin_kind: 'conversation', origin_ref: params.context.thread_id }
              : undefined),
            ...(action.payload.origin ? { explicitOrigin: true } : {}),
            parentTaskId: action.payload.parent_task_id ?? undefined,
            title: normalizedTitle,
            description: action.payload.description ?? undefined,
            status: action.payload.status,
            statusId: action.payload.status_id,
            waitingReason: action.payload.waiting_reason,
            blockedReason: action.payload.blocked_reason,
            priority: action.payload.priority,
            contactId: action.payload.contact_id ?? undefined,
            companyId: action.payload.company_id ?? undefined,
            assigneeUserProfileId,
            assignedAgentId,
            aiAssignmentMode: action.payload.ai_assignment_mode,
            aiRoutingKeys: action.payload.ai_routing_keys,
            agentLoopVersion: action.payload.agent_loop_version ?? undefined,
            boardId: action.payload.board_id ?? undefined,
            goalId: action.payload.goal_id ?? undefined,
            projectId: action.payload.project_id ?? undefined,
            initiativeId: action.payload.initiative_id ?? undefined,
            hatId: action.payload.hat_id ?? params.context.hat_id,
            startDate: action.payload.start_date ? new Date(action.payload.start_date) : null,
            effortMinutes: action.payload.effort_minutes,
            milestoneId: action.payload.milestone_id,
            dueDate: action.payload.due_date ? new Date(action.payload.due_date) : undefined,
          },
          actorContext
        )

        mutationCount += 1
        outputs.push({
          type: 'task.create.result',
          task: created,
        })
        links.push({
          type: 'task',
          id: created.id,
          url: `/tasks/${created.id}`,
        })
        systemActions.push({
          type: 'task.created',
          entity_type: 'task',
          entity_id: created.id,
          summary: `Created task "${created.title}"`,
          details: {
            title: created.title,
          },
        })
        assistantTextOverride = `Created task "${created.title}" in ${humanizeTaskStatus(created.status)}.`
        break
      }
      case 'note.create': {
        const db = getDatabase()
        const owner = await (db as any)
          .selectFrom('user_roles')
          .select(['user_id'])
          .where('tenant_id', '=', params.context.tenant_id)
          .where('user_id', '=', action.payload.owner_id)
          .executeTakeFirst()
        if (!owner) {
          throw new OperationError(
            'Workspace Note owner is not a user in the active tenant.',
            'VALIDATION_ERROR',
            400
          )
        }

        const created = await noteService.create(
          {
            tenantId: params.context.tenant_id,
            ownerId: action.payload.owner_id,
            title: action.payload.title,
            initialMarkdown: action.payload.initial_markdown,
            noteFolderId: action.payload.note_folder_id ?? null,
            links: [],
          },
          actorContext
        )
        void getKnowledgeJobService()
          .enqueueEntityRefresh({
            tenantId: params.context.tenant_id,
            userId: action.payload.owner_id,
            entityType: 'note',
            entityId: created.id,
            source: 'coreengine.notes.create',
          })
          .catch((error) =>
            console.error('[KnowledgeJobService] Failed to enqueue CoreEngine note refresh', error)
          )

        mutationCount += 1
        outputs.push({ type: 'note.create.result', note: created })
        links.push({ type: 'note', id: created.id, url: `/notes/${created.id}` })
        systemActions.push({
          type: 'note.created',
          entity_type: 'note',
          entity_id: created.id,
          summary: `Created note "${created.title}"`,
          details: { title: created.title },
        })
        assistantTextOverride = `Created Workspace Note "${created.title}".`
        break
      }
      case 'note.append_content': {
        const db = getDatabase()
        const owner = await (db as any)
          .selectFrom('user_roles')
          .select(['user_id'])
          .where('tenant_id', '=', params.context.tenant_id)
          .where('user_id', '=', action.payload.requested_by_user_id)
          .executeTakeFirst()
        if (!owner) {
          throw new OperationError(
            'Workspace Note editor is not a user in the active tenant.',
            'VALIDATION_ERROR',
            400
          )
        }

        const { title, markdown } = action.payload
        let updated: any
        if (markdown !== undefined) {
          const current = await noteService.getContent(
            params.context.tenant_id,
            action.payload.note_id
          )
          const currentMarkdown = current.markdown.trimEnd()
          const addition = markdown.trim()
          updated = await noteService.updateContent(
            params.context.tenant_id,
            action.payload.note_id,
            currentMarkdown ? `${currentMarkdown}\n\n${addition}` : addition,
            actorContext,
            { expectedCurrentAssetVersionId: current.asset_version_id }
          )
        }
        // A deleted note is found by neither read, so it is not renamed either.
        const previousTitle = title === undefined ? undefined
          : updated?.title ?? (await noteService.getById(params.context.tenant_id, action.payload.note_id)).title
        if (title !== undefined)
          updated = await noteService.updateMetadata(params.context.tenant_id, action.payload.note_id, { title }, actorContext)
        void getKnowledgeJobService()
          .enqueueEntityRefresh({
            tenantId: params.context.tenant_id,
            userId: action.payload.requested_by_user_id,
            entityType: 'note',
            entityId: action.payload.note_id,
            source: 'coreengine.notes.append_content',
          })
          .catch((error) =>
            console.error('[KnowledgeJobService] Failed to enqueue CoreEngine note refresh', error)
          )

        mutationCount += 1
        outputs.push({ type: 'note.append_content.result', note: updated, ...(title === undefined ? {} : { previous_title: previousTitle }) })
        links.push({ type: 'note', id: updated.id, url: `/notes/${updated.id}` })
        systemActions.push({
          type: markdown === undefined ? 'note.renamed' : 'note.content_appended',
          entity_type: 'note',
          entity_id: updated.id,
          summary: markdown === undefined ? `Renamed note "${previousTitle}" to "${updated.title}"` : `Appended content to note "${updated.title}"`,
          details: { title: updated.title },
        })
        assistantTextOverride = markdown === undefined ? `Renamed Workspace Note to "${updated.title}".` : `Appended content to Workspace Note "${updated.title}".`
        break
      }
      case 'calendar.event.create':
      case 'calendar.event.update':
      case 'calendar.event.cancel': {
        const result = await executeCalendarProviderWrite({
          context: params.context,
          approvedCalendarDecision: params.approvedCalendarDecision,
          approvedCalendarCleanup: params.approvedCalendarCleanup,
          action,
          idempotencyKey: params.idempotencyKey!,
        })
        mutationCount += 1
        outputs.push(result)
        systemActions.push({
          type: `calendar.event.${action.type.slice('calendar.event.'.length)}.completed`,
          entity_type: 'calendar_event',
          entity_id: result.provider_event_id,
          summary: `Calendar ${action.type === 'calendar.event.cancel' && action.payload.whole_series ? 'series' : 'event'} ${action.type.endsWith('.create') ? 'created' : action.type.endsWith('.cancel') ? 'cancelled' : 'updated'} in connected ${result.provider} calendar`,
          details: {
            provider: result.provider,
            provider_event_id: result.provider_event_id,
            projection_sync_success: result.projection_sync.success,
          },
        })
        const verb = action.type.endsWith('.create')
          ? 'created'
          : action.type.endsWith('.cancel')
            ? 'cancelled'
            : 'updated'
        assistantTextOverride = action.type === 'calendar.event.cancel' && action.payload.whole_series
          ? (result.projection_sync.success ? 'Calendar series removal verified.' : 'Calendar series removal not yet verified.')
          : result.projection_sync.success
          ? `Calendar event ${verb} in your connected ${result.provider} calendar.`
          : `Calendar event ${verb} in your connected ${result.provider} calendar; the SARA calendar view is still syncing.`
        break
      }
      case 'task.assign': {
        if (action.payload.assignee_user_profile_id && action.payload.assigned_agent_id) {
          throw new OperationError(
            'Task assignee can be either a user or an AI employee, not both.',
            'VALIDATION_ERROR',
            400
          )
        }

        const updated = await taskService.update(
          action.payload.task_id,
          {
            ...(action.payload.assignee_id !== undefined
              ? { contactId: action.payload.assignee_id }
              : {}),
            ...(action.payload.assignee_user_profile_id !== undefined
              ? { assigneeUserProfileId: action.payload.assignee_user_profile_id }
              : {}),
            ...(action.payload.assigned_agent_id !== undefined
              ? { assignedAgentId: action.payload.assigned_agent_id }
              : {}),
            expectedUpdatedAt: action.payload.expected_updated_at ?? null,
          },
          actorContext,
          params.context.tenant_id
        )
        mutationCount += 1
        outputs.push({
          type: 'task.assign.result',
          task: updated,
        })
        links.push({
          type: 'task',
          id: updated.id,
          url: `/tasks/${updated.id}`,
        })
        systemActions.push({
          type: 'task.assigned',
          entity_type: 'task',
          entity_id: updated.id,
          summary: `Assigned task "${updated.title}"`,
          details: {
            assignee_id: action.payload.assignee_id ?? null,
            assignee_user_profile_id: action.payload.assignee_user_profile_id ?? null,
            assigned_agent_id: action.payload.assigned_agent_id ?? null,
          },
        })
        break
      }
      case 'tasks.update': {
        if (action.payload.responsibility && params.context.actor.type !== 'user') {
          throw new OperationError(
            'Only an authenticated user may set or transfer task responsibility.',
            'POLICY_VIOLATION',
            403
          )
        }
        const requestedStatus = action.payload.status
        const validTaskStatuses = [
          'backlog',
          'todo',
          'in_progress',
          'review',
          'done',
          'cancelled',
        ] as const
        if (
          requestedStatus !== undefined &&
          !validTaskStatuses.some((status) => status === requestedStatus)
        ) {
          throw new OperationError('Invalid task status.', 'VALIDATION_ERROR', 400)
        }
        const normalizedStatus = requestedStatus as (typeof validTaskStatuses)[number] | undefined

        const updated = await taskService.update(
          action.payload.task_id,
          {
            runsPerDayLimit: action.payload.runs_per_day_limit,
            title: action.payload.title,
            description: action.payload.description ?? undefined,
            status: normalizedStatus,
            statusId: action.payload.status_id,
            waitingReason: action.payload.waiting_reason,
            blockedReason: action.payload.blocked_reason,
            startDate: typeof action.payload.start_date === 'string'
              ? new Date(action.payload.start_date)
              : action.payload.start_date,
            effortMinutes: action.payload.effort_minutes,
            milestoneId: action.payload.milestone_id,
            areaId: action.payload.area_id,
            categoryId: action.payload.category_id,
            tagIds: action.payload.tag_ids,
            dueDate:
              action.payload.due_date === undefined
                ? undefined
                : action.payload.due_date === null
                  ? null
                  : new Date(action.payload.due_date),
            priority: action.payload.priority,
            completedAt: action.payload.completed_at
              ? new Date(action.payload.completed_at)
              : undefined,
            contactId: action.payload.contact_id,
            companyId: action.payload.company_id,
            assigneeUserProfileId: action.payload.assignee_user_profile_id,
            assignedAgentId: action.payload.assigned_agent_id,
            aiAssignmentMode: action.payload.ai_assignment_mode,
            aiRoutingKeys: action.payload.ai_routing_keys,
            responsibility: action.payload.responsibility
              ? {
                  responsibleEmployeeId: action.payload.responsibility.responsible_employee_id,
                  expectedMandateVersion: action.payload.responsibility.expected_mandate_version,
                }
              : undefined,
            agentLoopVersion: action.payload.agent_loop_version ?? undefined,
            boardId: action.payload.board_id,
            projectId: action.payload.project_id,
            initiativeId: action.payload.initiative_id,
            hatId: action.payload.hat_id ?? undefined,
            expectedUpdatedAt: action.payload.expected_updated_at ?? null,
          },
          actorContext,
          params.context.tenant_id
        )
        mutationCount += 1
        outputs.push({
          type: 'tasks.update.result',
          task: updated,
        })
        links.push({
          type: 'task',
          id: updated.id,
          url: `/tasks/${updated.id}`,
        })
        systemActions.push({
          type: 'task.updated',
          entity_type: 'task',
          entity_id: updated.id,
          summary: `Updated task "${updated.title}"`,
        })
        break
      }
      case 'boards.create': {
        const created = await boardService.create({
          tenantId: params.context.tenant_id,
          name: action.payload.name,
          description: action.payload.description,
          primaryEntityTypeId: action.payload.primary_entity_type_id,
          typeRule: action.payload.type_rule,
          scopes: action.payload.scopes?.map(boardScopeInputFromWire),
        })
        mutationCount += 1
        outputs.push({
          type: 'boards.create.result',
          board: created,
        })
        links.push({
          type: 'board',
          id: created.id,
          url: `/boards/${created.id}`,
        })
        systemActions.push({
          type: 'board.created',
          entity_type: 'board',
          entity_id: created.id,
          summary: `Created board "${created.name}"`,
        })
        break
      }
      case 'boards.update': {
        const updated = await boardService.update(
          action.payload.board_id,
          params.context.tenant_id,
          {
            name: action.payload.name,
            description: action.payload.description,
            ...(action.payload.inactivity_days !== undefined
              ? { inactivityDays: action.payload.inactivity_days }
              : {}),
            ...(action.payload.owner_company_id !== undefined
              ? { ownerCompanyId: action.payload.owner_company_id }
              : {}),
            ...(action.payload.owner_person_id !== undefined
              ? { ownerPersonId: action.payload.owner_person_id }
              : {}),
            ...(action.payload.summary_text !== undefined
              ? { summary: { text: action.payload.summary_text, actor: params.context.actor } }
              : {}),
            defaultScope:
              action.payload.default_scope === undefined
                ? undefined
                : action.payload.default_scope === null
                  ? null
                  : {
                      scopeType: action.payload.default_scope.scope_type,
                      scopeObjectId: action.payload.default_scope.scope_object_id,
                      mode: action.payload.default_scope.mode,
                      includeDescendants: action.payload.default_scope.include_descendants,
                      isDefaultCreationContext:
                        action.payload.default_scope.is_default_creation_context,
                      sortOrder: action.payload.default_scope.sort_order,
                    },
          },
          actorContext
        )
        mutationCount += 1
        outputs.push({
          type: 'boards.update.result',
          board: updated,
        })
        links.push({
          type: 'board',
          id: updated.id,
          url: `/boards/${updated.id}`,
        })
        systemActions.push({
          type: 'board.updated',
          entity_type: 'board',
          entity_id: updated.id,
          summary: `Updated board "${updated.name}"`,
        })
        break
      }
      case 'boards.archive': {
        const archived = await boardService.archive(
          action.payload.board_id,
          params.context.tenant_id,
          actorContext
        )
        mutationCount += 1
        outputs.push({
          type: 'boards.archive.result',
          board: archived,
        })
        links.push({
          type: 'board',
          id: archived.id,
          url: `/boards/${archived.id}`,
        })
        systemActions.push({
          type: 'board.archived',
          entity_type: 'board',
          entity_id: archived.id,
          summary: `Archived board "${archived.name}"`,
        })
        break
      }
      case 'boards.scopes.replace': {
        await boardService.replaceScopes(
          action.payload.board_id,
          params.context.tenant_id,
          action.payload.scopes.map(boardScopeInputFromWire),
          action.payload.type_rule,
          actorContext
        )
        const updated = await boardService.get(action.payload.board_id, params.context.tenant_id)
        if (!updated) {
          throw new OperationError(
            'Board scopes were replaced but the Board could not be loaded',
            'INTERNAL_ERROR',
            500
          )
        }
        mutationCount += 1
        outputs.push({
          type: 'boards.scopes.replace.result',
          board: updated,
        })
        links.push({
          type: 'board',
          id: updated.id,
          url: `/boards/${updated.id}`,
        })
        systemActions.push({
          type: 'board.scopes_replaced',
          entity_type: 'board',
          entity_id: updated.id,
          summary: `Replaced scopes for board "${updated.name}"`,
        })
        break
      }
      case 'boards.memberships.explicit.set': {
        if (
          params.source === 'chat' ||
          params.source === 'agent' ||
          params.context.actor.type === 'agent'
        ) {
          throw new OperationError(
            'Agent and chat sources cannot mutate Board membership',
            'POLICY_VIOLATION',
            403
          )
        }
        const { payload } = action
        const isRecord = 'object_ref_id' in payload
        const result = isRecord
          ? await boardMembershipService.includeObject(
              params.context.tenant_id,
              payload.board_id,
              payload.object_ref_id,
              payload.record_id,
              params.context.actor.id,
              payload.effect
            )
          : await boardMembershipService.setExplicit(
              params.context.tenant_id,
              payload.task_id,
              payload.board_id,
              params.context.actor.id,
              payload.effect
            )
        if (result.changed) mutationCount += 1
        outputs.push({ type: 'boards.memberships.explicit.set.result', ...result })
        if (result.changed && result.membership) {
          const excluded = payload.effect === 'exclude'
          const subject = isRecord ? 'record' : 'Task'
          systemActions.push({
            type: excluded ? 'board.membership_excluded' : 'board.membership_added',
            entity_type: isRecord ? 'custom_entity_record' : 'task',
            entity_id: isRecord ? payload.record_id : payload.task_id,
            summary: excluded
              ? `Excluded ${subject} from Board "${result.membership.board.name}"`
              : `Added ${subject} to Board "${result.membership.board.name}"`,
          })
        }
        break
      }
      case 'boards.memberships.explicit.clear': {
        if (
          params.source === 'chat' ||
          params.source === 'agent' ||
          params.context.actor.type === 'agent'
        ) {
          throw new OperationError(
            'Agent and chat sources cannot mutate Board membership',
            'POLICY_VIOLATION',
            403
          )
        }
        const { payload } = action
        const isRecord = 'object_ref_id' in payload
        const result = isRecord
          ? await boardMembershipService.clearObjectExplicit(
              params.context.tenant_id,
              payload.board_id,
              payload.object_ref_id,
              payload.record_id
            )
          : await boardMembershipService.clearExplicit(
              params.context.tenant_id,
              payload.task_id,
              payload.board_id
            )
        if (result.changed) mutationCount += 1
        outputs.push({ type: 'boards.memberships.explicit.clear.result', ...result })
        if (result.changed) {
          systemActions.push({
            type: 'board.membership_removed',
            entity_type: isRecord ? 'custom_entity_record' : 'task',
            entity_id: isRecord ? payload.record_id : payload.task_id,
            summary: 'Removed explicit Board membership',
          })
        }
        break
      }
      case 'boards.views.positions.replace': {
        if (
          params.source === 'chat' ||
          params.source === 'agent' ||
          params.context.actor.type === 'agent'
        ) {
          throw new OperationError(
            'Agent and chat sources cannot replace Board positions',
            'POLICY_VIOLATION',
            403
          )
        }
        const replacement = await boardMembershipService.replaceViewPositions({
          tenantId: params.context.tenant_id,
          boardId: action.payload.board_id,
          viewId: action.payload.view_id,
          groupKey: action.payload.group_key,
          membershipIds: action.payload.membership_ids,
          expectedOrderVersion: action.payload.expected_order_version,
        })
        if (replacement.changed) mutationCount += 1
        outputs.push({
          type: 'boards.views.positions.replace.result',
          ...replacement.result,
          changed: replacement.changed,
        })
        if (replacement.changed) {
          systemActions.push({
            type: 'board.positions_replaced',
            entity_type: 'board',
            entity_id: action.payload.board_id,
            summary: 'Replaced Board group positions',
          })
        }
        break
      }
      case 'boards.statuses.write': {
        const scope = {
          tenantId: params.context.tenant_id,
          boardId: action.payload.board_id,
        }
        const change = action.payload.change
        const result = change.action === 'create'
          ? await boardTaskStatusService.create(scope, change.input, actorContext)
          : change.action === 'update'
            ? await boardTaskStatusService.update(scope, change.status_id, change.input, actorContext, taskService)
            : await boardTaskStatusService.delete(scope, change.status_id, change.input, actorContext, taskService)
        mutationCount += 1
        outputs.push({ type: 'boards.statuses.write.result', result })
        break
      }
      case 'boards.taxonomy.write': {
        const result = await boardTaxonomyService.write(
          params.context.tenant_id,
          action.payload,
          actorContext
        )
        mutationCount += 1
        outputs.push({ type: 'boards.taxonomy.write.result', result })
        break
      }
      case 'boards.items.move': {
        // Same fence as positions.replace: a card's placement is a human UI action. Agents and
        // chat do not gain a Board move path through this intent.
        if (
          params.source === 'chat' ||
          params.source === 'agent' ||
          params.context.actor.type === 'agent'
        ) {
          throw new OperationError(
            'Agent and chat sources cannot move Board items',
            'POLICY_VIOLATION',
            403
          )
        }
        const moved = await boardItemMoveService.move({
          tenantId: params.context.tenant_id,
          actorUserId: params.context.actor.id,
          actorContext,
          boardId: action.payload.board_id,
          viewId: action.payload.view_id,
          membershipId: action.payload.membership_id,
          expectedSourceGroupKey: action.payload.expected_source_group_key,
          targetGroupKey: action.payload.target_group_key,
          ...(action.payload.target_status_id !== undefined
            ? { targetStatusId: action.payload.target_status_id }
            : {}),
          ...(action.payload.waiting_reason !== undefined
            ? { waitingReason: action.payload.waiting_reason }
            : {}),
          beforeMembershipId: action.payload.before_membership_id,
          afterMembershipId: action.payload.after_membership_id,
          expectedObjectVersion: action.payload.expected_object_version,
          expectedOrderVersion: action.payload.expected_order_version,
          ...(Object.hasOwn(action.payload, 'expected_cell_token')
            ? { expectedCellToken: action.payload.expected_cell_token }
            : {}),
          customCellWriteAuthorized: boardSchemaAuthoringExecutionAllowed({
            source: params.source,
            lane: params.lane ?? '',
            intent: 'boards.cells.write',
            tenantId: params.context.tenant_id,
            principalType: params.context.principal.type,
            principalId: params.context.principal.id,
            actorType: params.context.actor.type,
            actorId: params.context.actor.id,
            requestContext: params.boardSchemaChatRequestContext,
          }),
        })
        if (moved.changed) mutationCount += 1
        outputs.push({ type: 'boards.items.move.result', ...moved })
        if (moved.changed) {
          systemActions.push({
            type: 'board.item_moved',
            entity_type: 'board',
            entity_id: action.payload.board_id,
            summary: 'Moved a Board card',
            details: {
              membership_id: moved.membership_id,
              view_id: moved.view_id,
              from_group_key: moved.previous_group_key,
              to_group_key: moved.group_key,
            },
          })
        }
        break
      }
      case 'boards.entity_types.create': {
        const actor = assertBoardSchemaAuthoringAllowed(
          params,
          'create an entity type',
          action.type,
          action.payload.expected_schema_version
        )
        const { confirmed, ...definition } = action.payload
        if (confirmed !== true)
          throw new OperationError(
            'Board schema write requires confirmation',
            'POLICY_VIOLATION',
            403
          )
        const result = await entitySchemaService.createEntityType(
          params.context.tenant_id,
          definition,
          actor
        )
        mutationCount += 1
        outputs.push({ type: 'boards.entity_types.create.result', ...result })
        systemActions.push({
          type: 'board.entity_type_created',
          entity_type: 'board_entity_type',
          entity_id: result.entity_type.id,
          summary: `Created entity type "${result.entity_type.name_singular}"`,
        })
        break
      }
      case 'boards.entity_types.update': {
        const actor = assertBoardSchemaAuthoringAllowed(
          params,
          'alter an entity type',
          action.type,
          action.payload.expected_schema_version
        )
        const { entity_type_id: entityTypeId, confirmed, ...patch } = action.payload
        if (confirmed !== true)
          throw new OperationError(
            'Board schema write requires confirmation',
            'POLICY_VIOLATION',
            403
          )
        const result = await entitySchemaService.updateEntityType(
          params.context.tenant_id,
          entityTypeId,
          patch,
          actor
        )
        mutationCount += 1
        outputs.push({ type: 'boards.entity_types.update.result', ...result })
        systemActions.push({
          type: 'board.entity_type_updated',
          entity_type: 'board_entity_type',
          entity_id: result.entity_type.id,
          summary: `Updated entity type "${result.entity_type.name_singular}"`,
        })
        break
      }
      case 'boards.entity_types.archive': {
        const actor = assertBoardSchemaAuthoringAllowed(
          params,
          'archive an entity type',
          action.type,
          action.payload.expected_schema_version
        )
        if (action.payload.confirmed !== true)
          throw new OperationError(
            'Board schema write requires confirmation',
            'POLICY_VIOLATION',
            403
          )
        const result = await entitySchemaService.archiveEntityType(
          params.context.tenant_id,
          action.payload.entity_type_id,
          actor,
          action.payload.expected_schema_version
        )
        mutationCount += 1
        outputs.push({ type: 'boards.entity_types.archive.result', ...result })
        systemActions.push({
          type: 'board.entity_type_archived',
          entity_type: 'board_entity_type',
          entity_id: result.entity_type.id,
          summary: `Archived entity type "${result.entity_type.name_singular}"`,
        })
        break
      }
      case 'boards.fields.create': {
        const actor = assertBoardSchemaAuthoringAllowed(
          params,
          'create a field definition',
          action.type,
          action.payload.expected_schema_version
        )
        const { confirmed, seed_from_task_status, ...fieldInput } = action.payload
        if (confirmed !== true)
          throw new OperationError(
            'Board field write requires confirmation',
            'POLICY_VIOLATION',
            403
          )
        const result = seed_from_task_status
          ? await boardService.createNativeTaskStatusField(
              params.context.tenant_id,
              fieldInput,
              actor
            )
          : await entitySchemaService.createField(params.context.tenant_id, fieldInput, actor)
        mutationCount += 1
        outputs.push({ type: 'boards.fields.create.result', ...result })
        systemActions.push({
          type: 'board.entity_field_created',
          entity_type: 'board_entity_type',
          entity_id: result.entity_type.id,
          summary: `Added field "${action.payload.key}" at schema version ${result.entity_type.schema_version}`,
        })
        break
      }
      case 'boards.fields.update': {
        const actor = assertBoardSchemaAuthoringAllowed(
          params,
          'alter a field definition',
          action.type,
          action.payload.expected_schema_version
        )
        const { field_id: fieldId, confirmed, ...patch } = action.payload
        if (confirmed !== true)
          throw new OperationError(
            'Board field write requires confirmation',
            'POLICY_VIOLATION',
            403
          )
        const result = await entitySchemaService.updateField(
          params.context.tenant_id,
          fieldId,
          patch,
          actor
        )
        mutationCount += 1
        outputs.push({ type: 'boards.fields.update.result', ...result })
        systemActions.push({
          type: 'board.entity_field_updated',
          entity_type: 'board_entity_type',
          entity_id: result.entity_type.id,
          summary: `Updated a field at schema version ${result.entity_type.schema_version}`,
        })
        break
      }
      case 'boards.fields.archive': {
        const actor = assertBoardSchemaAuthoringAllowed(
          params,
          'retire a field definition',
          action.type,
          action.payload.expected_schema_version
        )
        if (action.payload.confirmed !== true)
          throw new OperationError(
            'Board schema write requires confirmation',
            'POLICY_VIOLATION',
            403
          )
        const result = await entitySchemaService.archiveField(
          params.context.tenant_id,
          action.payload.field_id,
          actor,
          action.payload.expected_schema_version
        )
        mutationCount += 1
        outputs.push({ type: 'boards.fields.archive.result', ...result })
        systemActions.push({
          type: 'board.entity_field_retired',
          entity_type: 'board_entity_type',
          entity_id: result.entity_type.id,
          summary: `Retired a field at schema version ${result.entity_type.schema_version}`,
        })
        break
      }
      case 'boards.field_options.replace': {
        const actor = assertBoardSchemaAuthoringAllowed(
          params,
          'replace an option set',
          action.type,
          action.payload.expected_schema_version
        )
        if (action.payload.confirmed !== true)
          throw new OperationError(
            'Board schema write requires confirmation',
            'POLICY_VIOLATION',
            403
          )
        const result = await entitySchemaService.replaceFieldOptions(
          params.context.tenant_id,
          action.payload.field_id,
          action.payload.options,
          actor,
          action.payload.expected_schema_version
        )
        mutationCount += 1
        outputs.push({ type: 'boards.field_options.replace.result', ...result })
        systemActions.push({
          type: 'board.entity_field_options_replaced',
          entity_type: 'board_entity_type',
          entity_id: result.entity_type.id,
          summary: `Replaced an option set at schema version ${result.entity_type.schema_version}`,
        })
        break
      }
      case 'boards.records.create': {
        const result = await entityValueService.createRecord(
          params.context.tenant_id,
          action.payload,
          boardValueActor(params)
        )
        mutationCount += 1
        outputs.push({ type: 'boards.records.create.result', ...result })
        systemActions.push({
          type: 'board.entity_record_created',
          entity_type: 'board_entity_record',
          entity_id: result.record.id,
          summary: `Created record "${result.record.title}"`,
        })
        break
      }
      case 'boards.records.update': {
        const result = await entityValueService.updateRecord(
          params.context.tenant_id,
          action.payload,
          boardValueActor(params)
        )
        mutationCount += 1
        outputs.push({ type: 'boards.records.update.result', ...result })
        systemActions.push({
          type: 'board.entity_record_updated',
          entity_type: 'board_entity_record',
          entity_id: result.record.id,
          summary: `Updated record "${result.record.title}"`,
        })
        break
      }
      case 'boards.records.archive': {
        const result = await entityValueService.archiveRecord(
          params.context.tenant_id,
          action.payload,
          boardValueActor(params)
        )
        mutationCount += 1
        outputs.push({ type: 'boards.records.archive.result', ...result })
        systemActions.push({
          type: 'board.entity_record_archived',
          entity_type: 'board_entity_record',
          entity_id: result.record.id,
          summary: `Archived record "${result.record.title}"`,
        })
        break
      }
      case 'boards.records.restore': {
        const result = await entityValueService.restoreRecord(
          params.context.tenant_id,
          action.payload,
          boardValueActor(params)
        )
        mutationCount += 1
        outputs.push({ type: 'boards.records.restore.result', ...result })
        systemActions.push({
          type: 'board.entity_record_restored',
          entity_type: 'board_entity_record',
          entity_id: result.record.id,
          summary: `Restored record "${result.record.title}"`,
        })
        break
      }
      case 'boards.records.assets.set': {
        if (
          params.source !== 'ui' ||
          params.lane !== 'execution' ||
          params.context.principal.type !== 'human' ||
          params.context.actor.type !== 'user'
        ) {
          throw new OperationError(
            'Only an authenticated human user may change Board record Asset links',
            'POLICY_VIOLATION',
            403
          )
        }
        // Reuse the canonical Board detail read gate immediately before touching the Asset link.
        // It checks tenant, Board state, record state, object reference, and active membership.
        if (action.payload.board_id) {
          await entityValueService.readBoardRecord({
            tenantId: params.context.tenant_id,
            boardId: action.payload.board_id,
            recordId: action.payload.record_id,
            includeArchived: false,
            includeHistory: false,
            requesterKind: 'human',
          })
        } else {
          await entityValueService.readObjectRecord({
            tenantId: params.context.tenant_id,
            recordId: action.payload.record_id,
            includeArchived: false,
            requesterKind: 'human',
          })
        }
        const result = await assetService.setBoardRecordAssetLink({
          tenant_id: params.context.tenant_id,
          actor_id: params.context.actor.id,
          ...(action.payload.board_id ? { board_id: action.payload.board_id } : {}),
          record_id: action.payload.record_id,
          asset_id: action.payload.asset_id,
          operation: action.payload.operation,
        })
        if (result.changed) mutationCount += 1
        outputs.push({ type: 'boards.records.assets.set.result', ...result })
        break
      }
      case 'boards.records.comments.create': {
        if (
          params.source !== 'ui' ||
          params.lane !== 'execution' ||
          params.context.principal.type !== 'human' ||
          params.context.actor.type !== 'user'
        ) {
          throw new OperationError(
            'Only an authenticated human user may comment on Board records',
            'POLICY_VIOLATION',
            403
          )
        }
        // Board and active membership access are checked again inside CoreEngine before writing.
        if (action.payload.board_id) {
          await entityValueService.readBoardRecord({
            tenantId: params.context.tenant_id,
            boardId: action.payload.board_id,
            recordId: action.payload.record_id,
            includeArchived: false,
            includeHistory: false,
            requesterKind: 'human',
          })
        } else {
          await entityValueService.readObjectRecord({
            tenantId: params.context.tenant_id,
            recordId: action.payload.record_id,
            includeArchived: false,
            requesterKind: 'human',
          })
        }
        const comment = await taskService.createBoardRecordComment({
          recordId: action.payload.record_id,
          tenantId: params.context.tenant_id,
          userId: params.context.actor.id,
          parentCommentId: action.payload.parent_comment_id ?? null,
          body: action.payload.body,
          mentions: (action.payload.mentions ?? []).map((mention) => ({
            userProfileId: mention.user_profile_id ?? null,
            agentId: mention.agent_id ?? null,
          })),
        })
        mutationCount += 1
        outputs.push({ type: 'boards.records.comments.create.result', comment })
        break
      }
      case 'boards.values.set': {
        const result = await entityValueService.setObjectValue(
          params.context.tenant_id,
          action.payload,
          boardValueActor(params)
        )
        // `unchanged` is a clear of a field that held no value: nothing was written, so nothing is
        // counted. A mutation count that rises for a no-op is how a gate stops meaning anything.
        if (result.outcome !== 'unchanged') mutationCount += 1
        outputs.push({ type: 'boards.values.set.result', ...result })
        if (result.outcome !== 'unchanged') {
          systemActions.push({
            type:
              result.outcome === 'cleared'
                ? 'board.entity_value_cleared'
                : 'board.entity_value_set',
            entity_type: 'board_entity_value',
            entity_id: action.payload.object_ref_id,
            summary:
              result.outcome === 'cleared'
                ? `Cleared field "${result.field_key}"`
                : `Set field "${result.field_key}"`,
          })
        }
        break
      }
      case 'boards.membership_values.set': {
        const result = await entityValueService.setMembershipValue(
          params.context.tenant_id,
          action.payload,
          boardValueActor(params)
        )
        if (result.outcome !== 'unchanged') mutationCount += 1
        outputs.push({ type: 'boards.membership_values.set.result', ...result })
        if (result.outcome !== 'unchanged') {
          systemActions.push({
            type:
              result.outcome === 'cleared'
                ? 'board.membership_value_cleared'
                : 'board.membership_value_set',
            entity_type: 'board_membership',
            entity_id: action.payload.board_membership_id,
            summary:
              result.outcome === 'cleared'
                ? `Cleared Board-local field "${result.field_key}"`
                : `Set Board-local field "${result.field_key}"`,
          })
        }
        break
      }
      case 'boards.cells.write': {
        // Human-only, through the same fence the schema intents and Board positions use: an agent
        // sets values through the governed `boards.values.set`, never through an inline cell edit.
        const actor = assertBoardSchemaAuthoringAllowed(
          params,
          'edit a Board cell',
          'boards.cells.write'
        )
        const payload = action.payload
        const results =
          'changes' in payload
            ? await entityValueService.writeCellValues(params.context.tenant_id, payload, actor)
            : [await entityValueService.writeCellValue(params.context.tenant_id, payload, actor)]
        if ('changes' in payload) {
          outputs.push({ type: 'boards.cells.write.result', cells: results })
        } else {
          outputs.push({ type: 'boards.cells.write.result', ...results[0] })
        }
        for (const result of results) {
          if (result.outcome === 'unchanged') continue
          mutationCount += 1
          systemActions.push({
            type:
              result.field.scope === 'object'
                ? result.outcome === 'cleared'
                  ? 'board.entity_value_cleared'
                  : 'board.entity_value_set'
                : result.outcome === 'cleared'
                  ? 'board.membership_value_cleared'
                  : 'board.membership_value_set',
            entity_type:
              result.field.scope === 'object' ? 'board_entity_value' : 'board_membership',
            entity_id:
              result.field.scope === 'object' ? result.object_ref_id : result.board_membership_id,
            summary:
              result.outcome === 'cleared'
                ? `Cleared field "${result.field_key}"`
                : `Set field "${result.field_key}"`,
          })
        }
        break
      }
      case 'boards.relations.set': {
        const result = await entityValueService.setRelation(
          params.context.tenant_id,
          action.payload,
          boardValueActor(params)
        )
        const changed = result.added + result.removed
        if (changed > 0) mutationCount += 1
        outputs.push({ type: 'boards.relations.set.result', ...result })
        if (changed > 0) {
          systemActions.push({
            type: 'board.entity_relation_set',
            entity_type: 'board_entity_relation',
            entity_id: action.payload.source_object_ref_id,
            summary: `Set relation "${result.field_key}" to ${result.target_object_ref_ids.length} target(s)`,
          })
        }
        break
      }
      case 'tasks.delete': {
        await taskService.delete(action.payload.task_id, params.context.tenant_id, actorContext)
        mutationCount += 1
        outputs.push({
          type: 'tasks.delete.result',
          task_id: action.payload.task_id,
        })
        systemActions.push({
          type: 'task.deleted',
          entity_type: 'task',
          entity_id: action.payload.task_id,
          summary: 'Deleted task',
        })
        break
      }
      case 'tasks.subtask.create': {
        const created = await taskService.createSubtask(
          action.payload.task_id,
          params.context.tenant_id,
          {
            title: action.payload.title.trim(),
            assigneeUserProfileId: action.payload.assignee_user_profile_id ?? null,
            dueDate: action.payload.due_date ? new Date(action.payload.due_date) : null,
            expectedTaskUpdatedAt: action.payload.expected_task_updated_at ?? null,
          },
          actorContext
        )
        mutationCount += 1
        outputs.push({
          type: 'tasks.subtask.create.result',
          subtask: created,
        })
        links.push({
          type: 'task',
          id: action.payload.task_id,
          url: `/tasks/${action.payload.task_id}`,
        })
        systemActions.push({
          type: 'task.subtask_created',
          entity_type: 'task',
          entity_id: action.payload.task_id,
          summary: `Created subtask "${created.title}"`,
          details: {
            subtask_id: created.id,
          },
        })
        break
      }
      case 'tasks.subtask.assign': {
        const existing = await taskService.getSubtaskByIdForTenant(
          action.payload.subtask_id,
          params.context.tenant_id
        )
        if (!existing) {
          throw new OperationError('Subtask not found', 'NOT_FOUND', 404)
        }

        const updated = await taskService.updateSubtask(
          existing.task_id,
          existing.id,
          params.context.tenant_id,
          {
            assigneeUserProfileId: action.payload.assignee_user_profile_id ?? null,
            expectedTaskUpdatedAt: action.payload.expected_task_updated_at ?? null,
            expectedSubtaskUpdatedAt: action.payload.expected_subtask_updated_at ?? null,
          },
          actorContext
        )
        mutationCount += 1
        outputs.push({
          type: 'tasks.subtask.assign.result',
          subtask: updated,
        })
        links.push({
          type: 'task',
          id: existing.task_id,
          url: `/tasks/${existing.task_id}`,
        })
        systemActions.push({
          type: 'task.subtask_updated',
          entity_type: 'task',
          entity_id: existing.task_id,
          summary: `Assigned subtask "${updated.title}"`,
          details: {
            subtask_id: updated.id,
          },
        })
        break
      }
      case 'tasks.subtask.set_due_date': {
        const existing = await taskService.getSubtaskByIdForTenant(
          action.payload.subtask_id,
          params.context.tenant_id
        )
        if (!existing) {
          throw new OperationError('Subtask not found', 'NOT_FOUND', 404)
        }

        const updated = await taskService.updateSubtask(
          existing.task_id,
          existing.id,
          params.context.tenant_id,
          {
            dueDate: action.payload.due_date ? new Date(action.payload.due_date) : null,
            expectedTaskUpdatedAt: action.payload.expected_task_updated_at ?? null,
            expectedSubtaskUpdatedAt: action.payload.expected_subtask_updated_at ?? null,
          },
          actorContext
        )
        mutationCount += 1
        outputs.push({
          type: 'tasks.subtask.set_due_date.result',
          subtask: updated,
        })
        links.push({
          type: 'task',
          id: existing.task_id,
          url: `/tasks/${existing.task_id}`,
        })
        systemActions.push({
          type: 'task.subtask_updated',
          entity_type: 'task',
          entity_id: existing.task_id,
          summary: `Updated due date for subtask "${updated.title}"`,
          details: {
            subtask_id: updated.id,
          },
        })
        break
      }
      case 'tasks.subtask.start': {
        const existing = await taskService.getSubtaskByIdForTenant(
          action.payload.subtask_id,
          params.context.tenant_id
        )
        if (!existing) {
          throw new OperationError('Subtask not found', 'NOT_FOUND', 404)
        }

        const updated = await taskService.updateSubtask(
          existing.task_id,
          existing.id,
          params.context.tenant_id,
          {
            status: 'in_progress',
            expectedTaskUpdatedAt: action.payload.expected_task_updated_at ?? null,
            expectedSubtaskUpdatedAt: action.payload.expected_subtask_updated_at ?? null,
          },
          actorContext
        )
        mutationCount += 1
        outputs.push({
          type: 'tasks.subtask.start.result',
          subtask: updated,
        })
        links.push({
          type: 'task',
          id: existing.task_id,
          url: `/tasks/${existing.task_id}`,
        })
        systemActions.push({
          type: 'task.subtask_updated',
          entity_type: 'task',
          entity_id: existing.task_id,
          summary: `Started subtask "${updated.title}"`,
          details: {
            subtask_id: updated.id,
          },
        })
        break
      }
      case 'tasks.subtask.complete': {
        const existing = await taskService.getSubtaskByIdForTenant(
          action.payload.subtask_id,
          params.context.tenant_id
        )
        if (!existing) {
          throw new OperationError('Subtask not found', 'NOT_FOUND', 404)
        }

        const updated = await taskService.updateSubtask(
          existing.task_id,
          existing.id,
          params.context.tenant_id,
          {
            status: 'completed',
            expectedTaskUpdatedAt: action.payload.expected_task_updated_at ?? null,
            expectedSubtaskUpdatedAt: action.payload.expected_subtask_updated_at ?? null,
          },
          actorContext
        )
        mutationCount += 1
        outputs.push({
          type: 'tasks.subtask.complete.result',
          subtask: updated,
        })
        links.push({
          type: 'task',
          id: existing.task_id,
          url: `/tasks/${existing.task_id}`,
        })
        systemActions.push({
          type: 'task.subtask_updated',
          entity_type: 'task',
          entity_id: existing.task_id,
          summary: `Completed subtask "${updated.title}"`,
          details: {
            subtask_id: updated.id,
          },
        })
        break
      }
      case 'tasks.subtask.reopen': {
        const existing = await taskService.getSubtaskByIdForTenant(
          action.payload.subtask_id,
          params.context.tenant_id
        )
        if (!existing) {
          throw new OperationError('Subtask not found', 'NOT_FOUND', 404)
        }

        const updated = await taskService.updateSubtask(
          existing.task_id,
          existing.id,
          params.context.tenant_id,
          {
            status: action.payload.status ?? 'pending',
            blockedReason: null,
            expectedTaskUpdatedAt: action.payload.expected_task_updated_at ?? null,
            expectedSubtaskUpdatedAt: action.payload.expected_subtask_updated_at ?? null,
          },
          actorContext
        )
        mutationCount += 1
        outputs.push({
          type: 'tasks.subtask.reopen.result',
          subtask: updated,
        })
        links.push({
          type: 'task',
          id: existing.task_id,
          url: `/tasks/${existing.task_id}`,
        })
        systemActions.push({
          type: 'task.subtask_updated',
          entity_type: 'task',
          entity_id: existing.task_id,
          summary: `Reopened subtask "${updated.title}"`,
          details: {
            subtask_id: updated.id,
          },
        })
        break
      }
      case 'tasks.subtask.block': {
        const existing = await taskService.getSubtaskByIdForTenant(
          action.payload.subtask_id,
          params.context.tenant_id
        )
        if (!existing) {
          throw new OperationError('Subtask not found', 'NOT_FOUND', 404)
        }

        const updated = await taskService.updateSubtask(
          existing.task_id,
          existing.id,
          params.context.tenant_id,
          {
            status: 'blocked',
            blockedReason: action.payload.blocked_reason,
            expectedTaskUpdatedAt: action.payload.expected_task_updated_at ?? null,
            expectedSubtaskUpdatedAt: action.payload.expected_subtask_updated_at ?? null,
          },
          actorContext
        )
        mutationCount += 1
        outputs.push({
          type: 'tasks.subtask.block.result',
          subtask: updated,
        })
        links.push({
          type: 'task',
          id: existing.task_id,
          url: `/tasks/${existing.task_id}`,
        })
        systemActions.push({
          type: 'task.subtask_updated',
          entity_type: 'task',
          entity_id: existing.task_id,
          summary: `Blocked subtask "${updated.title}"`,
          details: {
            subtask_id: updated.id,
            blocked_reason: action.payload.blocked_reason,
          },
        })
        break
      }
      case 'tasks.result.create': {
        const created = await taskService.createResult(
          {
            taskId: action.payload.task_id,
            subtaskId: action.payload.subtask_id ?? null,
            tenantId: params.context.tenant_id,
            resultType: action.payload.result_type,
            title: action.payload.title,
            content: action.payload.content ?? null,
            contentJson: action.payload.content_json ?? null,
            metadataJson: action.payload.metadata_json ?? {},
            status: action.payload.status ?? 'draft',
            agentSessionId: action.payload.agent_session_id ?? null,
            agentSessionRunId: action.payload.agent_session_run_id ?? null,
            agentSessionStepId: null,
            expectedTaskUpdatedAt: action.payload.expected_task_updated_at ?? null,
          },
          actorContext
        )
        mutationCount += 1
        // PPW-301 bridge: an `artifact_ref` result's tool output carries the resolved
        // human-readable view (title + revision + DB-vocabulary output states) right beside the
        // persisted row, so the creating run reads its deliverable as text instead of a uuid
        // payload. The read happens with the run human's authority (never agent-as-owner) and
        // fails soft into the neutral marker. Every other result_type is untouched.
        const artifactRefView =
          created.result_type === 'artifact_ref'
            ? await loadTaskArtifactRefPresentation(
                {
                  id: created.id,
                  tenant_id: created.tenant_id,
                  result_type: created.result_type,
                  title: created.title,
                  content: created.content,
                  content_json: created.content_json ?? null,
                  status: created.status,
                },
                {
                  tenant_id: params.context.tenant_id,
                  owner_user_id: resolveCalendarOwnerId(params.context),
                  agent_id: params.context.actor.type === 'agent' ? params.context.actor.id : null,
                }
              )
            : null
        outputs.push({
          type: 'tasks.result.create.result',
          result: created,
          ...(created.result_type === 'artifact_ref' ? { artifact_ref_view: artifactRefView } : {}),
        })
        links.push({
          type: 'task',
          id: action.payload.task_id,
          url: `/tasks/${action.payload.task_id}`,
        })
        systemActions.push({
          type: 'task.result_created',
          entity_type: 'task',
          entity_id: action.payload.task_id,
          summary: `Created task result "${created.title}"`,
          details: {
            result_id: created.id,
            status: created.status,
          },
        })
        break
      }
      case 'tasks.result.update': {
        const existing = await taskService.getResultById(
          action.payload.result_id,
          params.context.tenant_id
        )
        if (!existing) {
          throw new OperationError('Task result not found', 'NOT_FOUND', 404)
        }
        const updated = await taskService.updateResult(
          existing.id,
          params.context.tenant_id,
          {
            title: action.payload.title,
            content: action.payload.content,
            contentJson: action.payload.content_json,
            metadataJson: action.payload.metadata_json ?? undefined,
            status: action.payload.status,
            expectedUpdatedAt: action.payload.expected_updated_at ?? null,
          },
          actorContext
        )
        mutationCount += 1
        outputs.push({
          type: 'tasks.result.update.result',
          result: updated,
        })
        links.push({
          type: 'task',
          id: existing.task_id,
          url: `/tasks/${existing.task_id}`,
        })
        systemActions.push({
          type: 'task.result_updated',
          entity_type: 'task',
          entity_id: existing.task_id,
          summary: `Updated task result "${updated.title}"`,
          details: {
            result_id: updated.id,
            status: updated.status,
          },
        })
        break
      }
      case 'tasks.result.finalize': {
        const existing = await taskService.getResultById(
          action.payload.result_id,
          params.context.tenant_id
        )
        if (!existing) {
          throw new OperationError('Task result not found', 'NOT_FOUND', 404)
        }
        const updated = await taskService.finalizeResult(
          existing.id,
          params.context.tenant_id,
          {
            expectedUpdatedAt: action.payload.expected_updated_at ?? null,
          },
          actorContext
        )
        mutationCount += 1
        outputs.push({
          type: 'tasks.result.finalize.result',
          result: updated,
        })
        links.push({
          type: 'task',
          id: existing.task_id,
          url: `/tasks/${existing.task_id}`,
        })
        systemActions.push({
          type: 'task.result_updated',
          entity_type: 'task',
          entity_id: existing.task_id,
          summary: `Finalized task result "${updated.title}"`,
          details: {
            result_id: updated.id,
            status: updated.status,
          },
        })
        break
      }
      case 'tasks.result.validate': {
        const validation = await taskContextService.validateTaskResult(
          params.context.tenant_id,
          action.payload.task_id,
          action.payload.result_id ?? null,
          params.context.actor.type === 'agent' ? params.context.actor.id : null
        )
        if (!validation) {
          throw new OperationError('Task not found', 'NOT_FOUND', 404)
        }
        outputs.push({
          type: 'tasks.result.validate.result',
          validation,
        })
        links.push({
          type: 'task',
          id: action.payload.task_id,
          url: `/tasks/${action.payload.task_id}`,
        })
        assistantTextOverride = validation.is_valid
          ? `Validated task result for "${action.payload.task_id}" as ready for finalization.`
          : `Validated task result for "${action.payload.task_id}" with follow-up issues.`
        break
      }
      case 'tasks.comment.create': {
        const created = await taskService.createComment({
          taskId: action.payload.task_id,
          tenantId: params.context.tenant_id,
          userId: params.context.actor.type === 'user' ? params.context.actor.id : null,
          authorAgentId: params.context.actor.type === 'agent' ? params.context.actor.id : null,
          parentCommentId: action.payload.parent_comment_id ?? null,
          body: action.payload.body,
          mentions: (action.payload.mentions || []).map((mention) => ({
            userProfileId: mention.user_profile_id ?? null,
            agentId: mention.agent_id ?? null,
          })),
          expectedTaskUpdatedAt: action.payload.expected_task_updated_at ?? null,
        })
        mutationCount += 1
        outputs.push({
          type: 'tasks.comment.create.result',
          comment: created,
        })
        links.push({
          type: 'task',
          id: action.payload.task_id,
          url: `/tasks/${action.payload.task_id}`,
        })
        systemActions.push({
          type: 'task.comment_created',
          entity_type: 'task',
          entity_id: action.payload.task_id,
          summary: 'Added task comment',
          details: {
            comment_id: created.id,
          },
        })
        break
      }
      case 'initiative.create': {
        const created = await initiativeService.create(
          {
            tenant_id: params.context.tenant_id,
            hat_id: action.payload.hat_id,
            name: action.payload.name,
            code: action.payload.code ?? null,
            definition: action.payload.definition ?? null,
            status: action.payload.status ?? 'active',
            type: action.payload.type ?? 'standard',
            owner_person_id: action.payload.owner_person_id ?? null,
            lead_agent_id: action.payload.lead_agent_id ?? null,
            strategic_theme_id: action.payload.strategic_theme_id ?? null,
            start_date: action.payload.start_date ?? null,
            target_date: action.payload.target_date ?? action.payload.end_date ?? null,
            estimated_weeks: action.payload.estimated_weeks ?? null,
            notes: action.payload.notes ?? null,
            mission_title: null,
            mission_statement: null,
            mission_support_mode: null,
            mission_energy_profile: null,
            budget_planned:
              action.payload.budget_planned !== undefined && action.payload.budget_planned !== null
                ? String(action.payload.budget_planned)
                : null,
            resource_alloc_pct:
              action.payload.resource_alloc_pct !== undefined &&
              action.payload.resource_alloc_pct !== null
                ? String(action.payload.resource_alloc_pct)
                : null,
            kpi_snapshot_json: action.payload.kpi_snapshot_json ?? null,
            // Legacy V1 compatibility fields.
            end_date: action.payload.end_date ?? null,
            budget_external:
              action.payload.budget_external !== undefined &&
              action.payload.budget_external !== null
                ? String(action.payload.budget_external)
                : null,
            budget_internal:
              action.payload.budget_internal !== undefined &&
              action.payload.budget_internal !== null
                ? String(action.payload.budget_internal)
                : null,
            budget_tokens:
              action.payload.budget_tokens !== undefined && action.payload.budget_tokens !== null
                ? String(action.payload.budget_tokens)
                : null,
            kpi_json: action.payload.kpi_json ?? null,
            risk_level: action.payload.risk_level ?? null,
            priority: action.payload.priority ?? null,
          },
          actorContext
        )
        mutationCount += 1
        outputs.push({
          type: 'initiative.create.result',
          initiative: created,
        })
        links.push({
          type: 'initiative',
          id: created.id,
          url: `/hats/${created.hat_id}/initiatives/${created.id}`,
        })
        systemActions.push({
          type: 'initiative.created',
          entity_type: 'initiative',
          entity_id: created.id,
          summary: `Created initiative "${created.name}"`,
        })
        assistantTextOverride = `Created initiative "${created.name}".`
        break
      }
      case 'initiative.update': {
        const updated = await initiativeService.update(
          action.payload.initiative_id,
          {
            hat_id: action.payload.hat_id,
            name: action.payload.name,
            code: action.payload.code,
            definition: action.payload.definition,
            status: action.payload.status,
            type: action.payload.type,
            owner_person_id: action.payload.owner_person_id,
            lead_agent_id: action.payload.lead_agent_id,
            strategic_theme_id: action.payload.strategic_theme_id,
            start_date: action.payload.start_date,
            target_date: action.payload.target_date ?? action.payload.end_date,
            estimated_weeks: action.payload.estimated_weeks,
            notes: action.payload.notes,
            budget_planned:
              action.payload.budget_planned !== undefined
                ? action.payload.budget_planned === null
                  ? null
                  : String(action.payload.budget_planned)
                : undefined,
            resource_alloc_pct:
              action.payload.resource_alloc_pct !== undefined
                ? action.payload.resource_alloc_pct === null
                  ? null
                  : String(action.payload.resource_alloc_pct)
                : undefined,
            kpi_snapshot_json: action.payload.kpi_snapshot_json,
            // Legacy V1 compatibility fields.
            end_date: action.payload.end_date,
            budget_external:
              action.payload.budget_external !== undefined
                ? action.payload.budget_external === null
                  ? null
                  : String(action.payload.budget_external)
                : undefined,
            budget_internal:
              action.payload.budget_internal !== undefined
                ? action.payload.budget_internal === null
                  ? null
                  : String(action.payload.budget_internal)
                : undefined,
            budget_tokens:
              action.payload.budget_tokens !== undefined
                ? action.payload.budget_tokens === null
                  ? null
                  : String(action.payload.budget_tokens)
                : undefined,
            kpi_json: action.payload.kpi_json,
            risk_level: action.payload.risk_level,
            priority: action.payload.priority,
          },
          actorContext
        )
        mutationCount += 1
        outputs.push({
          type: 'initiative.update.result',
          initiative: updated,
        })
        links.push({
          type: 'initiative',
          id: updated.id,
          url: `/hats/${updated.hat_id}/initiatives/${updated.id}`,
        })
        systemActions.push({
          type: 'initiative.updated',
          entity_type: 'initiative',
          entity_id: updated.id,
          summary: `Updated initiative "${updated.name}"`,
        })
        break
      }
      case 'initiative.archive': {
        const archiveResult = await initiativeService.archiveConfirmed({
          id: action.payload.initiative_id,
          tenantId: params.context.tenant_id,
          expectedUpdatedAt: new Date(action.payload.expected_updated_at),
          actorContext,
        })
        const archived = archiveResult.initiative
        mutationCount += archiveResult.mutationCount
        outputs.push({
          type: 'initiative.archive.result',
          initiative: archived,
        })
        links.push({
          type: 'initiative',
          id: archived.id,
          url: `/hats/${archived.hat_id}/initiatives/${archived.id}`,
        })
        systemActions.push({
          type: 'initiative.archived',
          entity_type: 'initiative',
          entity_id: archived.id,
          summary: `Archived initiative "${archived.name}"`,
        })
        break
      }
      case 'initiative.restore': {
        const restored = await initiativeService.restore(action.payload.initiative_id, actorContext)
        mutationCount += 1
        outputs.push({
          type: 'initiative.restore.result',
          initiative: restored,
        })
        links.push({
          type: 'initiative',
          id: restored.id,
          url: `/hats/${restored.hat_id}/initiatives/${restored.id}`,
        })
        systemActions.push({
          type: 'initiative.restored',
          entity_type: 'initiative',
          entity_id: restored.id,
          summary: `Restored initiative "${restored.name}"`,
        })
        break
      }
      case 'initiative.complete': {
        const db = getDatabase()
        if (!action.payload.force) {
          const pendingGoals = await db
            .selectFrom('initiative_goal')
            .select(({ fn }) => fn.countAll<string>().as('count'))
            .where('tenant_id', '=', params.context.tenant_id)
            .where('initiative_id', '=', action.payload.initiative_id)
            .where('archived_at', 'is', null)
            .where('status', '!=', 'completed')
            .executeTakeFirst()
          const pendingCount = Number(pendingGoals?.count ?? 0)
          if (pendingCount > 0) {
            throw new OperationError(
              'Cannot complete initiative while goals are not completed. Use force=true to override.',
              'VALIDATION_ERROR',
              400
            )
          }
        }

        const completed = await initiativeService.complete(
          action.payload.initiative_id,
          actorContext
        )
        mutationCount += 1
        outputs.push({
          type: 'initiative.complete.result',
          initiative: completed,
        })
        links.push({
          type: 'initiative',
          id: completed.id,
          url: `/hats/${completed.hat_id}/initiatives/${completed.id}`,
        })
        systemActions.push({
          type: 'initiative.completed',
          entity_type: 'initiative',
          entity_id: completed.id,
          summary: `Completed initiative "${completed.name}"`,
        })
        break
      }
      case 'initiative.assign_owner': {
        const updated = await initiativeService.update(
          action.payload.initiative_id,
          { owner_person_id: action.payload.owner_person_id },
          actorContext
        )
        mutationCount += 1
        outputs.push({ type: 'initiative.assign_owner.result', initiative: updated })
        links.push({
          type: 'initiative',
          id: updated.id,
          url: `/hats/${updated.hat_id}/initiatives/${updated.id}`,
        })
        systemActions.push({
          type: 'initiative.owner_assigned',
          entity_type: 'initiative',
          entity_id: updated.id,
          summary: `Updated owner for initiative "${updated.name}"`,
        })
        break
      }
      case 'initiative.assign_lead_agent': {
        const updated = await initiativeService.update(
          action.payload.initiative_id,
          { lead_agent_id: action.payload.lead_agent_id },
          actorContext
        )
        mutationCount += 1
        outputs.push({ type: 'initiative.assign_lead_agent.result', initiative: updated })
        links.push({
          type: 'initiative',
          id: updated.id,
          url: `/hats/${updated.hat_id}/initiatives/${updated.id}`,
        })
        systemActions.push({
          type: 'initiative.lead_agent_assigned',
          entity_type: 'initiative',
          entity_id: updated.id,
          summary: `Updated AI lead for initiative "${updated.name}"`,
        })
        break
      }
      case 'initiative.tags.set': {
        const db = getDatabase()
        await assertInitiativeBelongsToTenant(
          params.context.tenant_id,
          action.payload.initiative_id
        )
        await db.transaction().execute(async (trx) => {
          await trx
            .deleteFrom('initiative_tag')
            .where('initiative_id', '=', action.payload.initiative_id)
            .execute()

          if (!action.payload.tag_ids.length) {
            return
          }
          const existing = await trx
            .selectFrom('tag')
            .select('id')
            .where('tenant_id', '=', params.context.tenant_id)
            .where('id', 'in', action.payload.tag_ids)
            .execute()
          for (const row of existing) {
            await trx
              .insertInto('initiative_tag')
              .values({ initiative_id: action.payload.initiative_id, tag_id: row.id })
              .onConflict((oc) => oc.doNothing())
              .execute()
          }
        })
        mutationCount += 1
        outputs.push({
          type: 'initiative.tags.set.result',
          initiative_id: action.payload.initiative_id,
        })
        systemActions.push({
          type: 'initiative.tags_set',
          entity_type: 'initiative',
          entity_id: action.payload.initiative_id,
          summary: 'Updated initiative tags',
        })
        break
      }
      case 'initiative.dependencies.set': {
        const db = getDatabase()
        await assertInitiativeBelongsToTenant(
          params.context.tenant_id,
          action.payload.initiative_id
        )
        const dedupedItems = action.payload.items.filter(
          (item, index, array) =>
            array.findIndex((x) => x.depends_on_initiative_id === item.depends_on_initiative_id) ===
            index
        )
        for (const item of dedupedItems) {
          if (item.depends_on_initiative_id === action.payload.initiative_id) {
            throw new OperationError('Initiative cannot depend on itself', 'VALIDATION_ERROR', 400)
          }
          await assertInitiativeBelongsToTenant(
            params.context.tenant_id,
            item.depends_on_initiative_id
          )
          const hasCycle = await dependencyPathExists({
            tenantId: params.context.tenant_id,
            fromInitiativeId: item.depends_on_initiative_id,
            toInitiativeId: action.payload.initiative_id,
          })
          if (hasCycle) {
            throw new OperationError(
              'Dependency cycle detected. Dependency graph must remain acyclic.',
              'VALIDATION_ERROR',
              400
            )
          }
        }
        await db.transaction().execute(async (trx) => {
          await trx
            .deleteFrom('initiative_dependency')
            .where('tenant_id', '=', params.context.tenant_id)
            .where('initiative_id', '=', action.payload.initiative_id)
            .execute()
          for (const item of dedupedItems) {
            await trx
              .insertInto('initiative_dependency')
              .values({
                tenant_id: params.context.tenant_id,
                initiative_id: action.payload.initiative_id,
                depends_on_initiative_id: item.depends_on_initiative_id,
                dependency_type: item.dependency_type ?? 'blocks',
                note: item.note ?? null,
                created_at: new Date(),
              })
              .execute()
          }
        })
        mutationCount += 1
        outputs.push({
          type: 'initiative.dependencies.set.result',
          initiative_id: action.payload.initiative_id,
          count: dedupedItems.length,
        })
        systemActions.push({
          type: 'initiative.dependencies_set',
          entity_type: 'initiative',
          entity_id: action.payload.initiative_id,
          summary: 'Updated initiative dependencies',
        })
        break
      }
      case 'initiative.stakeholders.set': {
        const db = getDatabase()
        await assertInitiativeBelongsToTenant(
          params.context.tenant_id,
          action.payload.initiative_id
        )
        const normalizedItems = action.payload.items.filter((item) =>
          Boolean(item.person_id || item.agent_id)
        )
        await db.transaction().execute(async (trx) => {
          await trx
            .deleteFrom('initiative_stakeholder')
            .where('initiative_id', '=', action.payload.initiative_id)
            .execute()

          for (const item of normalizedItems) {
            if ((item.person_id && item.agent_id) || (!item.person_id && !item.agent_id)) {
              throw new OperationError(
                'Stakeholder must include either person_id or agent_id (XOR).',
                'VALIDATION_ERROR',
                400
              )
            }
            await trx
              .insertInto('initiative_stakeholder')
              .values({
                initiative_id: action.payload.initiative_id,
                person_id: item.person_id ?? null,
                agent_id: item.agent_id ?? null,
                role: item.role ?? null,
                influence: item.influence ?? null,
                note: item.note ?? null,
              })
              .execute()
          }
        })
        mutationCount += 1
        outputs.push({
          type: 'initiative.stakeholders.set.result',
          initiative_id: action.payload.initiative_id,
          count: normalizedItems.length,
        })
        systemActions.push({
          type: 'initiative.stakeholders_set',
          entity_type: 'initiative',
          entity_id: action.payload.initiative_id,
          summary: 'Updated initiative stakeholders',
        })
        break
      }
      /**
       * One person's participation, written without reading or rewriting the rest of the list:
       * the initiative row is locked first (so two participation writes on the same initiative
       * serialise), then exactly the one (initiative, person) row is inserted or updated. No other
       * stakeholder is read, deleted or re-inserted, so none can be lost.
       */
      case 'initiative.stakeholder.upsert': {
        const db = getDatabase()
        await assertInitiativeBelongsToTenant(
          params.context.tenant_id,
          action.payload.initiative_id
        )
        const created = await db.transaction().execute(async (trx) => {
          await sql`select id from public.initiative
            where id = ${action.payload.initiative_id}::uuid
              and tenant_id = ${params.context.tenant_id}::uuid
            for no key update`.execute(trx)
          const person = await sql<{ id: string }>`select id from public.contact
            where id = ${action.payload.person_id}::uuid
              and tenant_id = ${params.context.tenant_id}::uuid
              and deleted_at is null`.execute(trx)
          if (!person.rows[0]) throw new OperationError('Contact not found', 'NOT_FOUND', 404)
          const existing = await trx
            .selectFrom('initiative_stakeholder')
            .select(['initiative_id'])
            .where('initiative_id', '=', action.payload.initiative_id)
            .where('person_id', '=', action.payload.person_id)
            .executeTakeFirst()
          if (existing) {
            await trx
              .updateTable('initiative_stakeholder')
              .set({
                role: action.payload.role ?? null,
                influence: action.payload.influence ?? null,
                note: action.payload.note ?? null,
              })
              .where('initiative_id', '=', action.payload.initiative_id)
              .where('person_id', '=', action.payload.person_id)
              .execute()
            return false
          }
          await trx
            .insertInto('initiative_stakeholder')
            .values({
              initiative_id: action.payload.initiative_id,
              person_id: action.payload.person_id,
              agent_id: null,
              role: action.payload.role ?? null,
              influence: action.payload.influence ?? null,
              note: action.payload.note ?? null,
            })
            .execute()
          return true
        })
        mutationCount += 1
        outputs.push({
          type: 'initiative.stakeholder.upsert.result',
          initiative_id: action.payload.initiative_id,
          person_id: action.payload.person_id,
          created,
        })
        systemActions.push({
          type: 'initiative.stakeholder_upserted',
          entity_type: 'initiative',
          entity_id: action.payload.initiative_id,
          summary: created
            ? 'Added one initiative stakeholder'
            : 'Updated one initiative stakeholder',
        })
        break
      }
      case 'initiative.stakeholder.remove': {
        const db = getDatabase()
        await assertInitiativeBelongsToTenant(
          params.context.tenant_id,
          action.payload.initiative_id
        )
        const removed = await db.transaction().execute(async (trx) => {
          await sql`select id from public.initiative
            where id = ${action.payload.initiative_id}::uuid
              and tenant_id = ${params.context.tenant_id}::uuid
            for no key update`.execute(trx)
          const result = await trx
            .deleteFrom('initiative_stakeholder')
            .where('initiative_id', '=', action.payload.initiative_id)
            .where('person_id', '=', action.payload.person_id)
            .executeTakeFirst()
          return Number(result.numDeletedRows ?? 0) > 0
        })
        if (!removed)
          throw new OperationError('Initiative participation not found', 'NOT_FOUND', 404)
        mutationCount += 1
        outputs.push({
          type: 'initiative.stakeholder.remove.result',
          initiative_id: action.payload.initiative_id,
          person_id: action.payload.person_id,
        })
        systemActions.push({
          type: 'initiative.stakeholder_removed',
          entity_type: 'initiative',
          entity_id: action.payload.initiative_id,
          summary: 'Removed one initiative stakeholder',
        })
        break
      }
      case 'initiative.goal.create': {
        const db = getDatabase()
        const initiative = await assertInitiativeBelongsToTenant(
          params.context.tenant_id,
          action.payload.initiative_id
        )
        const created = await db.transaction().execute(async (trx) => {
          const row = await trx
            .insertInto('initiative_goal')
            .values({
              id: crypto.randomUUID(),
              tenant_id: params.context.tenant_id,
              hat_id: initiative.hat_id,
              initiative_id: action.payload.initiative_id,
              title: action.payload.title,
              status: action.payload.status ?? 'active',
              priority: action.payload.priority ?? null,
              start_date: action.payload.start_date ?? null,
              end_date: action.payload.end_date ?? null,
              metric_id: action.payload.metric_id,
              target_value: String(action.payload.target_value),
              notes: action.payload.notes ?? null,
              archived_at: null,
              created_at: new Date(),
              updated_at: new Date(),
            })
            .returningAll()
            .executeTakeFirstOrThrow()

          await trx
            .insertInto('initiative_goal_current')
            .values({
              goal_id: row.id,
              current_value: '0',
              updated_at: new Date(),
              updated_by: params.context.actor.type === 'user' ? params.context.actor.id : null,
            })
            .onConflict((oc) => oc.column('goal_id').doNothing())
            .execute()
          return row
        })

        mutationCount += 1
        outputs.push({ type: 'initiative.goal.create.result', goal: created })
        links.push({
          type: 'initiative',
          id: action.payload.initiative_id,
          url: `/hats/${initiative.hat_id}/initiatives/${action.payload.initiative_id}`,
        })
        systemActions.push({
          type: 'initiative.goal.created',
          entity_type: 'initiative_goal',
          entity_id: created.id,
          summary: `Created initiative goal "${created.title}"`,
        })
        void preparedObjectRegistrationService.registerInitiativeGoalById(
          params.context.tenant_id,
          created.id,
          { sourceKind: objectRefSourceKindForCoreActor(params.context) }
        )
        break
      }
      case 'initiative.goal.update': {
        const db = getDatabase()
        await assertInitiativeBelongsToTenant(
          params.context.tenant_id,
          action.payload.initiative_id
        )
        const updated = await db
          .updateTable('initiative_goal')
          .set({
            ...(action.payload.title !== undefined ? { title: action.payload.title } : {}),
            ...(action.payload.status !== undefined ? { status: action.payload.status } : {}),
            ...(action.payload.priority !== undefined ? { priority: action.payload.priority } : {}),
            ...(action.payload.start_date !== undefined
              ? { start_date: action.payload.start_date }
              : {}),
            ...(action.payload.end_date !== undefined ? { end_date: action.payload.end_date } : {}),
            ...(action.payload.metric_id !== undefined
              ? { metric_id: action.payload.metric_id }
              : {}),
            ...(action.payload.target_value !== undefined
              ? { target_value: String(action.payload.target_value) }
              : {}),
            ...(action.payload.notes !== undefined ? { notes: action.payload.notes } : {}),
            updated_at: new Date(),
          })
          .where('id', '=', action.payload.goal_id)
          .where('tenant_id', '=', params.context.tenant_id)
          .where('initiative_id', '=', action.payload.initiative_id)
          .where('archived_at', 'is', null)
          .returningAll()
          .executeTakeFirst()
        if (!updated) {
          throw new OperationError('Goal not found', 'NOT_FOUND', 404)
        }
        mutationCount += 1
        outputs.push({ type: 'initiative.goal.update.result', goal: updated })
        systemActions.push({
          type: 'initiative.goal.updated',
          entity_type: 'initiative_goal',
          entity_id: updated.id,
          summary: `Updated initiative goal "${updated.title}"`,
        })
        void preparedObjectRegistrationService.registerInitiativeGoalById(
          params.context.tenant_id,
          updated.id,
          { sourceKind: objectRefSourceKindForCoreActor(params.context) }
        )
        break
      }
      case 'initiative.goal.archive': {
        const db = getDatabase()
        await assertInitiativeBelongsToTenant(
          params.context.tenant_id,
          action.payload.initiative_id
        )
        const archived = await db
          .updateTable('initiative_goal')
          .set({
            status: 'archived',
            archived_at: new Date(),
            updated_at: new Date(),
          })
          .where('id', '=', action.payload.goal_id)
          .where('tenant_id', '=', params.context.tenant_id)
          .where('initiative_id', '=', action.payload.initiative_id)
          .returningAll()
          .executeTakeFirst()
        if (!archived) {
          throw new OperationError('Goal not found', 'NOT_FOUND', 404)
        }
        mutationCount += 1
        outputs.push({ type: 'initiative.goal.archive.result', goal: archived })
        systemActions.push({
          type: 'initiative.goal.archived',
          entity_type: 'initiative_goal',
          entity_id: archived.id,
          summary: `Archived initiative goal "${archived.title}"`,
        })
        void preparedObjectRegistrationService.registerInitiativeGoalById(
          params.context.tenant_id,
          archived.id,
          { sourceKind: objectRefSourceKindForCoreActor(params.context) }
        )
        break
      }
      case 'initiative.goal.set_current_value': {
        const db = getDatabase()
        const goal = await db
          .selectFrom('initiative_goal')
          .select(['id', 'initiative_id'])
          .where('id', '=', action.payload.goal_id)
          .where('tenant_id', '=', params.context.tenant_id)
          .executeTakeFirst()
        if (!goal) {
          throw new OperationError('Goal not found', 'NOT_FOUND', 404)
        }
        await db
          .insertInto('initiative_goal_current')
          .values({
            goal_id: action.payload.goal_id,
            current_value: String(action.payload.current_value),
            updated_at: new Date(),
            updated_by: params.context.actor.type === 'user' ? params.context.actor.id : null,
          })
          .onConflict((oc) =>
            oc.column('goal_id').doUpdateSet({
              current_value: String(action.payload.current_value),
              updated_at: new Date(),
              updated_by: params.context.actor.type === 'user' ? params.context.actor.id : null,
            })
          )
          .execute()
        mutationCount += 1
        outputs.push({
          type: 'initiative.goal.set_current_value.result',
          goal_id: action.payload.goal_id,
          current_value: action.payload.current_value,
        })
        systemActions.push({
          type: 'initiative.goal.current_value_set',
          entity_type: 'initiative_goal',
          entity_id: action.payload.goal_id,
          summary: 'Updated initiative goal current value',
        })
        void preparedObjectRegistrationService.registerInitiativeGoalById(
          params.context.tenant_id,
          action.payload.goal_id,
          { sourceKind: objectRefSourceKindForCoreActor(params.context) }
        )
        break
      }
      case 'initiative.deliverable.create': {
        const initiative = await assertInitiativeBelongsToTenant(
          params.context.tenant_id,
          action.payload.initiative_id
        )
        const { initiative_id: initiativeId, ...fields } = action.payload
        const created = await initiativeDeliverableService.create(
          params.context.tenant_id, initiativeId, fields, actorContext
        )
        mutationCount += 1
        outputs.push({ type: 'initiative.deliverable.create.result', deliverable: created })
        links.push({
          type: 'initiative',
          id: action.payload.initiative_id,
          url: `/hats/${initiative.hat_id}/initiatives/${action.payload.initiative_id}`,
        })
        systemActions.push({
          type: 'initiative.deliverable.created',
          entity_type: 'initiative_deliverable',
          entity_id: created.id,
          summary: `Created deliverable "${created.title}"`,
        })
        void preparedObjectRegistrationService.registerInitiativeDeliverableById(
          params.context.tenant_id,
          created.id,
          { sourceKind: objectRefSourceKindForCoreActor(params.context) }
        )
        break
      }
      case 'initiative.deliverable.update': {
        await assertInitiativeBelongsToTenant(
          params.context.tenant_id,
          action.payload.initiative_id
        )
        const { initiative_id: initiativeId, deliverable_id: deliverableId, ...fields } = action.payload
        const updated = await initiativeDeliverableService.update(
          params.context.tenant_id, deliverableId, fields, actorContext, { initiativeId }
        )
        mutationCount += 1
        outputs.push({ type: 'initiative.deliverable.update.result', deliverable: updated })
        systemActions.push({
          type: 'initiative.deliverable.updated',
          entity_type: 'initiative_deliverable',
          entity_id: updated.id,
          summary: `Updated deliverable "${updated.title}"`,
        })
        void preparedObjectRegistrationService.registerInitiativeDeliverableById(
          params.context.tenant_id,
          updated.id,
          { sourceKind: objectRefSourceKindForCoreActor(params.context) }
        )
        break
      }
      case 'initiative.deliverable.delete': {
        await assertInitiativeBelongsToTenant(
          params.context.tenant_id,
          action.payload.initiative_id
        )
        await initiativeDeliverableService.delete(
          params.context.tenant_id, action.payload.initiative_id, action.payload.deliverable_id, actorContext
        )
        mutationCount += 1
        outputs.push({
          type: 'initiative.deliverable.delete.result',
          deliverable_id: action.payload.deliverable_id,
        })
        systemActions.push({
          type: 'initiative.deliverable.deleted',
          entity_type: 'initiative_deliverable',
          entity_id: action.payload.deliverable_id,
          summary: 'Deleted deliverable',
        })
        break
      }
      case 'initiative.deliverable.reorder': {
        const db = getDatabase()
        await assertInitiativeBelongsToTenant(
          params.context.tenant_id,
          action.payload.initiative_id
        )
        await db.transaction().execute(async (trx) => {
          await initiativeDeliverableService.assertMayShape(trx, params.context.tenant_id, action.payload.initiative_id, actorContext)
          for (let index = 0; index < action.payload.ordered_ids.length; index += 1) {
            await trx
              .updateTable('initiative_deliverable')
              .set({ sort_order: index, updated_at: new Date() })
              .where('id', '=', action.payload.ordered_ids[index])
              .where('tenant_id', '=', params.context.tenant_id)
              .where('initiative_id', '=', action.payload.initiative_id)
              .execute()
          }
        })
        mutationCount += 1
        outputs.push({
          type: 'initiative.deliverable.reorder.result',
          initiative_id: action.payload.initiative_id,
          count: action.payload.ordered_ids.length,
        })
        systemActions.push({
          type: 'initiative.deliverable.reordered',
          entity_type: 'initiative',
          entity_id: action.payload.initiative_id,
          summary: 'Reordered initiative deliverables',
        })
        break
      }
      case 'tag.create': {
        const db = getDatabase()
        const created = await db
          .insertInto('tag')
          .values({
            id: crypto.randomUUID(),
            tenant_id: params.context.tenant_id,
            name: action.payload.name,
            color: action.payload.color ?? null,
            created_at: new Date(),
          })
          .returningAll()
          .executeTakeFirstOrThrow()
        mutationCount += 1
        outputs.push({ type: 'tag.create.result', tag: created })
        links.push({ type: 'tag', id: created.id, url: `/settings/tags` })
        systemActions.push({
          type: 'tag.created',
          entity_type: 'tag',
          entity_id: created.id,
          summary: `Created tag "${created.name}"`,
        })
        break
      }
      case 'tag.rename': {
        const db = getDatabase()
        await assertQuestionTagKept(db, params.context.tenant_id, action.payload.tag_id, actorContext)
        const updated = await db
          .updateTable('tag')
          .set({
            name: action.payload.name,
            ...(action.payload.color !== undefined ? { color: action.payload.color } : {}),
          })
          .where('id', '=', action.payload.tag_id)
          .where('tenant_id', '=', params.context.tenant_id)
          .returningAll()
          .executeTakeFirst()
        if (!updated) {
          throw new OperationError('Tag not found', 'NOT_FOUND', 404)
        }
        mutationCount += 1
        outputs.push({ type: 'tag.rename.result', tag: updated })
        systemActions.push({
          type: 'tag.updated',
          entity_type: 'tag',
          entity_id: updated.id,
          summary: `Updated tag "${updated.name}"`,
        })
        break
      }
      case 'tag.delete': {
        const db = getDatabase()
        await assertQuestionTagKept(db, params.context.tenant_id, action.payload.tag_id, actorContext)
        const deleted = await db
          .deleteFrom('tag')
          .where('id', '=', action.payload.tag_id)
          .where('tenant_id', '=', params.context.tenant_id)
          .returning('id')
          .executeTakeFirst()
        if (!deleted) {
          throw new OperationError('Tag not found', 'NOT_FOUND', 404)
        }
        mutationCount += 1
        outputs.push({ type: 'tag.delete.result', tag_id: deleted.id })
        systemActions.push({
          type: 'tag.deleted',
          entity_type: 'tag',
          entity_id: deleted.id,
          summary: 'Deleted tag',
        })
        break
      }
      case 'strategy_theme.create': {
        const db = getDatabase()
        const created = await db
          .insertInto('strategy_theme')
          .values({
            id: crypto.randomUUID(),
            tenant_id: params.context.tenant_id,
            name: action.payload.name,
            sort_order: action.payload.sort_order ?? 0,
            created_at: new Date(),
          })
          .returningAll()
          .executeTakeFirstOrThrow()
        mutationCount += 1
        outputs.push({ type: 'strategy_theme.create.result', strategy_theme: created })
        systemActions.push({
          type: 'strategy_theme.created',
          entity_type: 'strategy_theme',
          entity_id: created.id,
          summary: `Created strategy theme "${created.name}"`,
        })
        break
      }
      case 'strategy_theme.update': {
        const db = getDatabase()
        const updated = await db
          .updateTable('strategy_theme')
          .set({
            ...(action.payload.name !== undefined ? { name: action.payload.name } : {}),
            ...(action.payload.sort_order !== undefined
              ? { sort_order: action.payload.sort_order }
              : {}),
          })
          .where('id', '=', action.payload.strategy_theme_id)
          .where('tenant_id', '=', params.context.tenant_id)
          .returningAll()
          .executeTakeFirst()
        if (!updated) {
          throw new OperationError('Strategy theme not found', 'NOT_FOUND', 404)
        }
        mutationCount += 1
        outputs.push({ type: 'strategy_theme.update.result', strategy_theme: updated })
        systemActions.push({
          type: 'strategy_theme.updated',
          entity_type: 'strategy_theme',
          entity_id: updated.id,
          summary: `Updated strategy theme "${updated.name}"`,
        })
        break
      }
      case 'strategy_theme.delete': {
        const db = getDatabase()
        await db
          .updateTable('initiative')
          .set({ strategic_theme_id: null, updated_at: new Date() })
          .where('tenant_id', '=', params.context.tenant_id)
          .where('strategic_theme_id', '=', action.payload.strategy_theme_id)
          .execute()
        await db
          .deleteFrom('strategy_theme')
          .where('id', '=', action.payload.strategy_theme_id)
          .where('tenant_id', '=', params.context.tenant_id)
          .execute()
        mutationCount += 1
        outputs.push({
          type: 'strategy_theme.delete.result',
          strategy_theme_id: action.payload.strategy_theme_id,
        })
        systemActions.push({
          type: 'strategy_theme.deleted',
          entity_type: 'strategy_theme',
          entity_id: action.payload.strategy_theme_id,
          summary: 'Deleted strategy theme',
        })
        break
      }
      case 'metric_registry.create': {
        const db = getDatabase()
        const created = await db
          .insertInto('metric_registry')
          .values({
            id: crypto.randomUUID(),
            tenant_id: params.context.tenant_id,
            key: action.payload.key,
            label: action.payload.label,
            unit: action.payload.unit ?? null,
            value_type: action.payload.value_type,
            source: action.payload.source ?? null,
            created_at: new Date(),
          })
          .onConflict((oc) =>
            oc.columns(['tenant_id', 'key']).doUpdateSet({
              label: action.payload.label,
              unit: action.payload.unit ?? null,
              value_type: action.payload.value_type,
              source: action.payload.source ?? null,
            })
          )
          .returningAll()
          .executeTakeFirstOrThrow()
        mutationCount += 1
        outputs.push({ type: 'metric_registry.create.result', metric: created })
        systemActions.push({
          type: 'metric_registry.created',
          entity_type: 'metric_registry',
          entity_id: created.id,
          summary: `Created metric "${created.label}"`,
        })
        break
      }
      case 'metric_registry.update': {
        const db = getDatabase()
        const updated = await db
          .updateTable('metric_registry')
          .set({
            ...(action.payload.key !== undefined ? { key: action.payload.key } : {}),
            ...(action.payload.label !== undefined ? { label: action.payload.label } : {}),
            ...(action.payload.unit !== undefined ? { unit: action.payload.unit } : {}),
            ...(action.payload.value_type !== undefined
              ? { value_type: action.payload.value_type }
              : {}),
            ...(action.payload.source !== undefined ? { source: action.payload.source } : {}),
          })
          .where('id', '=', action.payload.metric_id)
          .where('tenant_id', '=', params.context.tenant_id)
          .returningAll()
          .executeTakeFirst()
        if (!updated) {
          throw new OperationError('Metric not found', 'NOT_FOUND', 404)
        }
        mutationCount += 1
        outputs.push({ type: 'metric_registry.update.result', metric: updated })
        systemActions.push({
          type: 'metric_registry.updated',
          entity_type: 'metric_registry',
          entity_id: updated.id,
          summary: `Updated metric "${updated.label}"`,
        })
        break
      }
      case 'metric_registry.delete': {
        const db = getDatabase()
        const inUse = await db
          .selectFrom('initiative_goal')
          .select(({ fn }) => fn.countAll<number>().as('count'))
          .where('tenant_id', '=', params.context.tenant_id)
          .where('metric_id', '=', action.payload.metric_id)
          .where('archived_at', 'is', null)
          .executeTakeFirst()

        const goalCount = Number(inUse?.count ?? 0)
        if (goalCount > 0) {
          throw new OperationError(
            'Metric is used by one or more active goals and cannot be deleted',
            'METRIC_IN_USE',
            409
          )
        }

        await db
          .deleteFrom('metric_registry')
          .where('id', '=', action.payload.metric_id)
          .where('tenant_id', '=', params.context.tenant_id)
          .execute()

        mutationCount += 1
        outputs.push({
          type: 'metric_registry.delete.result',
          metric_id: action.payload.metric_id,
        })
        systemActions.push({
          type: 'metric_registry.deleted',
          entity_type: 'metric_registry',
          entity_id: action.payload.metric_id,
          summary: 'Deleted metric',
        })
        break
      }
      case 'task.move_status': {
        const moved = []
        for (const taskId of action.payload.task_ids) {
          const task = await taskService.moveTask(
            taskId,
            action.payload.status,
            actorContext,
            params.context.tenant_id,
            {
              expectedUpdatedAt: action.payload.expected_updated_at ?? null,
              statusId: action.payload.status_id,
              waitingReason: action.payload.waiting_reason,
            }
          )
          moved.push(task)
          mutationCount += 1
          links.push({
            type: 'task',
            id: task.id,
            url: `/tasks/${task.id}`,
          })
          systemActions.push({
            type: 'task.status_moved',
            entity_type: 'task',
            entity_id: task.id,
            summary: `Moved task "${task.title}" to ${task.status_label ?? task.status}`,
            details: {
              status: task.status,
            },
          })
        }
        outputs.push({
          type: 'task.move_status.result',
          count: moved.length,
          items: moved,
        })
        break
      }
      case 'tasks.interaction.ask_human': {
        const created = await taskService.createComment({
          taskId: action.payload.task_id,
          tenantId: params.context.tenant_id,
          userId: params.context.actor.type === 'user' ? params.context.actor.id : null,
          authorAgentId: params.context.actor.type === 'agent' ? params.context.actor.id : null,
          body: action.payload.question,
          mentions: [],
          expectedTaskUpdatedAt: action.payload.expected_task_updated_at ?? null,
        })
        mutationCount += 1
        outputs.push({
          type: 'tasks.interaction.ask_human.result',
          comment: created,
        })
        links.push({
          type: 'task',
          id: action.payload.task_id,
          url: `/tasks/${action.payload.task_id}`,
        })
        systemActions.push({
          type: 'task.comment_created',
          entity_type: 'task',
          entity_id: action.payload.task_id,
          summary: 'Asked human for input',
          details: {
            comment_id: created.id,
          },
        })
        break
      }
      case 'tasks.interaction.wait_for_dependency': {
        const created = await taskService.createComment({
          taskId: action.payload.task_id,
          tenantId: params.context.tenant_id,
          userId: params.context.actor.type === 'user' ? params.context.actor.id : null,
          authorAgentId: params.context.actor.type === 'agent' ? params.context.actor.id : null,
          body:
            action.payload.reason?.trim() ||
            'Waiting for an upstream dependency to complete before continuing.',
          mentions: [],
          expectedTaskUpdatedAt: action.payload.expected_task_updated_at ?? null,
        })
        mutationCount += 1
        outputs.push({
          type: 'tasks.interaction.wait_for_dependency.result',
          comment: created,
          dependency_task_id: action.payload.dependency_task_id ?? null,
          dependency_subtask_id: action.payload.dependency_subtask_id ?? null,
        })
        links.push({
          type: 'task',
          id: action.payload.task_id,
          url: `/tasks/${action.payload.task_id}`,
        })
        systemActions.push({
          type: 'task.comment_created',
          entity_type: 'task',
          entity_id: action.payload.task_id,
          summary: 'Waited on dependency',
          details: {
            comment_id: created.id,
            dependency_task_id: action.payload.dependency_task_id ?? null,
            dependency_subtask_id: action.payload.dependency_subtask_id ?? null,
          },
        })
        break
      }
      case 'proposal.create': {
        const created = await proposalService.create({
          tenant_id: params.context.tenant_id,
          interaction_id: action.payload.interaction_id,
          agent_id: action.payload.agent_id,
          contact_id: action.payload.contact_id ?? undefined,
          project_id: action.payload.project_id ?? undefined,
          company_id: action.payload.company_id ?? undefined,
          hat_id: action.payload.hat_id ?? undefined,
          type: action.payload.type,
          title: action.payload.title ?? null,
          summary: action.payload.summary ?? null,
          original_text: action.payload.original_text,
          actions: action.payload.actions,
          plan: action.payload.plan,
          performance_metrics: {
            ...(action.payload.source_feature
              ? { source_feature: action.payload.source_feature }
              : {}),
            ...(action.payload.source_route ? { source_route: action.payload.source_route } : {}),
            ...(action.payload.source_entity_type
              ? { source_entity_type: action.payload.source_entity_type }
              : {}),
            ...(action.payload.source_entity_id
              ? { source_entity_id: action.payload.source_entity_id }
              : {}),
          },
        })
        mutationCount += 1
        outputs.push({
          type: 'proposal.create.result',
          proposal: created,
        })
        links.push({
          type: 'proposal',
          id: created.id,
          url: `/proposals/${created.id}`,
        })
        systemActions.push({
          type: 'proposal.created',
          entity_type: 'proposal',
          entity_id: created.id,
          summary: 'Created proposal',
        })
        break
      }
      case 'proposal.accept': {
        const florence = await acceptFlorenceEmailFollowup({
          proposalId: action.payload.proposal_id,
          tenantId: params.context.tenant_id,
          userId: params.context.actor.id,
          reviewerUserId:
            params.context.actor.type === 'user' ? params.context.actor.id : undefined,
          actorContext,
        })
        const accepted = florence?.handled
          ? florence.proposal
          : await proposalService.accept(
              action.payload.proposal_id,
              params.context.actor.type === 'user' ? params.context.actor.id : undefined,
              params.context.tenant_id,
              actorContext
            )
        mutationCount += florence?.handled
          ? Number(florence.newlyAccepted) + Number(florence.taskCreated)
          : accepted
            ? 1
            : 0
        outputs.push({
          type: 'proposal.accept.result',
          proposal: accepted,
          ...(florence?.handled ? { task: florence.task } : {}),
        })
        if (accepted) {
          links.push({
            type: 'proposal',
            id: accepted.id,
            url: `/proposals/${accepted.id}`,
          })
          if (!florence.handled || florence.newlyAccepted) {
            systemActions.push({
              type: 'proposal.accepted',
              entity_type: 'proposal',
              entity_id: accepted.id,
              summary: 'Accepted proposal',
            })
          }
          if (florence?.task) {
            links.push({
              type: 'task',
              id: florence.task.id,
              url: `/tasks/${florence.task.id}`,
            })
            if (florence.taskCreated) {
              systemActions.push({
                type: 'task.created',
                entity_type: 'task',
                entity_id: florence.task.id,
                summary: 'Created reviewed email follow-up Task',
              })
            }
          }
        }
        break
      }
      case 'proposal.reject': {
        const rejected = await proposalService.reject(
          action.payload.proposal_id,
          action.payload.reason ?? undefined,
          params.context.actor.type === 'user' ? params.context.actor.id : undefined,
          params.context.tenant_id
        )
        mutationCount += rejected ? 1 : 0
        outputs.push({
          type: 'proposal.reject.result',
          proposal: rejected,
        })
        if (rejected) {
          links.push({
            type: 'proposal',
            id: rejected.id,
            url: `/proposals/${rejected.id}`,
          })
          systemActions.push({
            type: 'proposal.rejected',
            entity_type: 'proposal',
            entity_id: rejected.id,
            summary: 'Rejected proposal',
          })
        }
        break
      }
      case 'proposal.execute': {
        const executed = await proposalService.execute(
          action.payload.proposal_id,
          params.context.tenant_id,
          actorContext
        )
        mutationCount += executed ? 1 : 0
        outputs.push({
          type: 'proposal.execute.result',
          proposal: executed,
        })
        if (executed) {
          links.push({
            type: 'proposal',
            id: executed.id,
            url: `/proposals/${executed.id}`,
          })
          systemActions.push({
            type: 'proposal.executed',
            entity_type: 'proposal',
            entity_id: executed.id,
            summary: 'Executed proposal',
          })
        }
        break
      }
      case 'tool_broker.controlled_write.execute': {
        if (params.context.principal.type !== 'human') {
          throw new OperationError(
            'A human principal must execute a confirmed controlled write.',
            'WRITE_HUMAN_CONFIRMATION_REQUIRED',
            403
          )
        }
        const controlledWriteAction =
          params.controlledWriteAction ??
          (await import('./ToolBrokerControlledWriteAction')).toolBrokerControlledWriteAction
        const executed = await controlledWriteAction.execute({
          tenantId: params.context.tenant_id,
          proposalId: action.payload.proposal_id,
          expectedProposalHash: action.payload.expected_proposal_hash,
          expectedCommandId: action.payload.expected_command_id,
          executionActor: { type: 'human', id: params.context.principal.id },
          hatId: params.context.hat_id,
        })
        mutationCount += executed.mutation_count
        outputs.push({
          type: 'tool_broker.controlled_write.execute.result',
          controlled_write: executed,
        })
        systemActions.push({
          type: `tool_broker.write.${executed.proposal_status}`,
          entity_type: 'tool_broker_write_proposal',
          entity_id: executed.proposal_id,
          summary: `Controlled write ${executed.proposal_status}`,
          details: {
            command_id: executed.command_id,
            command_status: executed.command_status,
          },
        })
        break
      }
      case 'proposals.update': {
        const updated = await proposalService.update(
          action.payload.proposal_id,
          {
            title: action.payload.title,
            summary: action.payload.summary,
            final_text: action.payload.final_text,
            was_edited: action.payload.was_edited,
            feedback_notes: action.payload.feedback_notes,
            status: action.payload.status,
            hat_id: action.payload.hat_id,
            actions: action.payload.actions,
            plan: action.payload.plan,
            auto_execute: action.payload.auto_execute,
          },
          params.context.actor.type === 'user' ? params.context.actor.id : undefined,
          params.context.tenant_id
        )
        if (!updated) {
          throw new Error('Proposal not found')
        }
        mutationCount += 1
        outputs.push({
          type: 'proposals.update.result',
          proposal: updated,
        })
        links.push({
          type: 'proposal',
          id: updated.id,
          url: `/proposals/${updated.id}`,
        })
        systemActions.push({
          type: 'proposal.updated',
          entity_type: 'proposal',
          entity_id: updated.id,
          summary: 'Updated proposal',
        })
        break
      }
      case 'proposals.cancel': {
        const cancelled = await proposalService.cancel(
          action.payload.proposal_id,
          action.payload.reason,
          actorContext.principalUserId ?? undefined,
          params.context.tenant_id
        )
        if (!cancelled) {
          throw new Error('Proposal not found')
        }
        mutationCount += 1
        outputs.push({
          type: 'proposals.cancel.result',
          proposal: cancelled,
        })
        links.push({
          type: 'proposal',
          id: cancelled.id,
          url: `/proposals/${cancelled.id}`,
        })
        systemActions.push({
          type: 'proposal.cancelled',
          entity_type: 'proposal',
          entity_id: cancelled.id,
          summary: 'Cancelled proposal',
        })
        break
      }
      case 'proposals.feedback': {
        const updated = await proposalService.addFeedback(
          action.payload.proposal_id,
          action.payload.feedback,
          actorContext.principalUserId ?? undefined,
          params.context.tenant_id
        )
        if (!updated) {
          throw new Error('Proposal not found')
        }
        mutationCount += 1
        outputs.push({
          type: 'proposals.feedback.result',
          proposal: updated,
        })
        links.push({
          type: 'proposal',
          id: updated.id,
          url: `/proposals/${updated.id}`,
        })
        systemActions.push({
          type: 'proposal.feedback_added',
          entity_type: 'proposal',
          entity_id: updated.id,
          summary: 'Added proposal feedback',
        })
        break
      }
      case 'proposals.delete': {
        await proposalService.delete(action.payload.proposal_id, params.context.tenant_id, actorContext.principalUserId)
        mutationCount += 1
        outputs.push({
          type: 'proposals.delete.result',
          proposal_id: action.payload.proposal_id,
        })
        systemActions.push({
          type: 'proposal.deleted',
          entity_type: 'proposal',
          entity_id: action.payload.proposal_id,
          summary: 'Deleted proposal',
        })
        break
      }
      case 'automations.create': {
        const created = await automationService.create(
          params.context.tenant_id,
          params.context.actor.id,
          {
            name: action.payload.name,
            description: action.payload.description ?? null,
            dry_run_only: action.payload.dry_run_only,
            enable_writes: action.payload.enable_writes,
            trigger: action.payload.trigger as any,
            filters: action.payload.filters as any,
            aggregation: action.payload.aggregation as any,
            actions: action.payload.actions as any,
            destinations: action.payload.destinations as any,
            guards: action.payload.guards as any,
          }
        )

        const finalAutomation =
          action.payload.is_enabled === true
            ? (
                await automationService.setEnabled(
                  params.context.tenant_id,
                  created.id,
                  params.context.actor.id,
                  true
                )
              )?.automation || created
            : created

        mutationCount += 1
        outputs.push({
          type: 'automations.create.result',
          automation: finalAutomation,
        })
        links.push({
          type: 'automation',
          id: finalAutomation.id,
          url: '/automations',
        })
        systemActions.push({
          type: 'automation.created',
          entity_type: 'automation',
          entity_id: finalAutomation.id,
          summary: `Created automation "${finalAutomation.name}"`,
        })
        break
      }
      case 'automations.update': {
        // A state-only PATCH must not issue an edit or compile the graph before disabling it.
        const stopOnly = action.payload.is_enabled === false && Object.entries(action.payload).every(
          ([key, value]) => value === undefined || key === 'automation_id' || key === 'is_enabled'
        )
        const updated = stopOnly ? (await automationService.setEnabled(
          params.context.tenant_id, action.payload.automation_id, params.context.actor.id, false
        )).automation : await automationService.update(
          params.context.tenant_id,
          action.payload.automation_id,
          params.context.actor.id,
          {
            name: action.payload.name,
            description: action.payload.description,
            dry_run_only: action.payload.dry_run_only,
            enable_writes: action.payload.enable_writes,
            trigger: action.payload.trigger as any,
            filters: action.payload.filters as any,
            aggregation: action.payload.aggregation as any,
            actions: action.payload.actions as any,
            destinations: action.payload.destinations as any,
            guards: action.payload.guards as any,
          }
        )
        if (!updated) {
          throw new Error('Automation not found')
        }

        const finalAutomation =
          !stopOnly && typeof action.payload.is_enabled === 'boolean'
            ? (
                await automationService.setEnabled(
                  params.context.tenant_id,
                  action.payload.automation_id,
                  params.context.actor.id,
                  action.payload.is_enabled
                )
              )?.automation || updated
            : updated

        mutationCount += 1
        outputs.push({
          type: 'automations.update.result',
          automation: finalAutomation,
        })
        links.push({
          type: 'automation',
          id: finalAutomation.id,
          url: '/automations',
        })
        systemActions.push({
          type: 'automation.updated',
          entity_type: 'automation',
          entity_id: finalAutomation.id,
          summary: `Updated automation "${finalAutomation.name}"`,
        })
        break
      }
      case 'automations.set_enabled': {
        const result = await automationService.setEnabled(
          params.context.tenant_id,
          action.payload.automation_id,
          params.context.actor.id,
          action.payload.is_enabled
        )
        mutationCount += 1
        outputs.push({
          type: 'automations.set_enabled.result',
          result,
        })
        links.push({
          type: 'automation',
          id: action.payload.automation_id,
          url: '/automations',
        })
        systemActions.push({
          type: 'automation.status_changed',
          entity_type: 'automation',
          entity_id: action.payload.automation_id,
          summary: action.payload.is_enabled ? 'Enabled automation' : 'Disabled automation',
        })
        break
      }
      case 'automations.run_now': {
        const result = await automationService.runNow(
          params.context.tenant_id,
          action.payload.automation_id,
          params.context.actor.id,
          action.payload.dry_run_override
        )
        mutationCount += 1
        outputs.push({
          type: 'automations.run_now.result',
          result,
        })
        links.push({
          type: 'automation',
          id: action.payload.automation_id,
          url: '/automations',
        })
        systemActions.push({
          type: 'automation.run_triggered',
          entity_type: 'automation',
          entity_id: action.payload.automation_id,
          summary: 'Triggered automation run',
        })
        break
      }
      case 'automations.import': {
        const result = await automationService.importAutomation(
          params.context.tenant_id,
          params.context.actor.id,
          {
            payload: action.payload.payload as any,
            overwriteAutomationId: action.payload.overwrite_automation_id,
            enableAfterImport: action.payload.enable_after_import,
          }
        )
        mutationCount += 1
        outputs.push({
          type: 'automations.import.result',
          result,
        })
        links.push({
          type: 'automation',
          id: result.automation.id,
          url: '/automations',
        })
        systemActions.push({
          type: 'automation.imported',
          entity_type: 'automation',
          entity_id: result.automation.id,
          summary: `Imported automation "${result.automation.name}"`,
        })
        break
      }
      case 'agents.create': {
        const created = await agentService.create({
          tenant_id: params.context.tenant_id,
          name: action.payload.name,
          prompt_fragment: action.payload.prompt_fragment ?? null,
          display_name: action.payload.display_name ?? action.payload.name,
          status: action.payload.status ?? 'active',
          role: action.payload.role ?? 'assistant',
          role_name: action.payload.role_name ?? null,
          department: action.payload.department ?? null,
          reports_to_role_name: action.payload.reports_to_role_name ?? null,
          default_role_id: action.payload.default_role_id ?? null,
          policy_id: action.payload.policy_id ?? null,
          personality_profile_id: action.payload.personality_profile_id ?? null,
          llm_profile_id: action.payload.llm_profile_id ?? null,
          created_by: 'user',
          hat_id: action.payload.hat_id ?? null,
          capabilities: action.payload.capabilities ?? {},
          active_projects: action.payload.active_projects ?? [],
          avatar_storage_bucket: null,
          avatar_storage_path: null,
          avatar_content_type: null,
          avatar_uploaded_at: null,
        })
        mutationCount += 1
        outputs.push({
          type: 'agents.create.result',
          agent: created,
        })
        links.push({
          type: 'agent',
          id: created.id,
          url: `/employees/${created.id}`,
        })
        systemActions.push({
          type: 'agent.created',
          entity_type: 'agent',
          entity_id: created.id,
          summary: `Created agent "${created.name}"`,
        })
        await emitTeamRewired({
          tenant_id: params.context.tenant_id,
          reason: 'agent.updated',
          changed_entities: ['agent'],
        })
        break
      }
      case 'agents.update': {
        const updated = await agentService.update(action.payload.agent_id, {
          prompt_fragment: action.payload.prompt_fragment,
          name: action.payload.name,
          display_name: action.payload.display_name ?? undefined,
          status: action.payload.status,
          role: action.payload.role,
          role_name: action.payload.role_name,
          department: action.payload.department,
          reports_to_role_name: action.payload.reports_to_role_name,
          default_role_id: action.payload.default_role_id,
          policy_id: action.payload.policy_id,
          personality_profile_id: action.payload.personality_profile_id,
          llm_profile_id: action.payload.llm_profile_id,
          hat_id: action.payload.hat_id,
          capabilities: action.payload.capabilities,
          active_projects: action.payload.active_projects,
        })
        mutationCount += 1
        outputs.push({
          type: 'agents.update.result',
          agent: updated,
        })
        links.push({
          type: 'agent',
          id: updated.id,
          url: `/employees/${updated.id}`,
        })
        systemActions.push({
          type: 'agent.updated',
          entity_type: 'agent',
          entity_id: updated.id,
          summary: `Updated agent "${updated.name}"`,
        })
        await emitTeamRewired({
          tenant_id: params.context.tenant_id,
          reason: 'agent.updated',
          changed_entities: ['agent'],
        })
        break
      }
      case 'agents.archive': {
        await agentService.delete(action.payload.agent_id)
        mutationCount += 1
        outputs.push({
          type: 'agents.archive.result',
          agent_id: action.payload.agent_id,
        })
        links.push({
          type: 'agent',
          id: action.payload.agent_id,
          url: `/employees/${action.payload.agent_id}`,
        })
        systemActions.push({
          type: 'agent.archived',
          entity_type: 'agent',
          entity_id: action.payload.agent_id,
          summary: 'Archived agent',
        })
        await emitTeamRewired({
          tenant_id: params.context.tenant_id,
          reason: 'agent.updated',
          changed_entities: ['agent'],
        })
        break
      }
      case 'work_items.create': {
        const item = await workItemService.create({
          projectId: action.payload.project_id,
          assignedAgentId: action.payload.assigned_agent_id,
          sourceThreadId: action.payload.source_thread_id,
          requiredSkills: action.payload.required_skills ?? [],
          requiredTools: action.payload.required_tools ?? [],
        })
        mutationCount += 1
        outputs.push({
          type: 'work_items.create.result',
          work_item: item,
        })
        if (item?.id) {
          links.push({
            type: 'work_item',
            id: item.id,
          })
          systemActions.push({
            type: 'work_item.created',
            entity_type: 'work_item',
            entity_id: item.id,
            summary: 'Created work item',
          })
        }
        break
      }
      case 'work_items.start': {
        const item = await workItemService.start(action.payload.work_item_id)
        mutationCount += 1
        outputs.push({
          type: 'work_items.start.result',
          work_item: item,
        })
        systemActions.push({
          type: 'work_item.started',
          entity_type: 'work_item',
          entity_id: action.payload.work_item_id,
          summary: 'Started work item',
        })
        break
      }
      case 'work_items.block': {
        const item = await workItemService.block(action.payload.work_item_id, action.payload.reason)
        mutationCount += 1
        outputs.push({
          type: 'work_items.block.result',
          work_item: item,
        })
        systemActions.push({
          type: 'work_item.blocked',
          entity_type: 'work_item',
          entity_id: action.payload.work_item_id,
          summary: 'Blocked work item',
          details: {
            reason: action.payload.reason,
          },
        })
        break
      }
      case 'work_items.complete': {
        const item = await workItemService.complete(
          action.payload.work_item_id,
          action.payload.final_post_id
        )
        mutationCount += 1
        outputs.push({
          type: 'work_items.complete.result',
          work_item: item,
        })
        systemActions.push({
          type: 'work_item.completed',
          entity_type: 'work_item',
          entity_id: action.payload.work_item_id,
          summary: 'Completed work item',
        })
        break
      }
      case 'approvals.create': {
        const approval = await approvalService.requestApproval({
          workItemId: action.payload.work_item_id,
          requestedByAgentId: action.payload.requested_by_agent_id,
          reason: action.payload.reason,
        })
        mutationCount += 1
        outputs.push({
          type: 'approvals.create.result',
          approval,
        })
        if (approval?.id) {
          systemActions.push({
            type: 'approval.created',
            entity_type: 'approval_request',
            entity_id: approval.id,
            summary: 'Created approval request',
          })
        }
        break
      }
      case 'approvals.approve': {
        const approval = await approvalService.approve(
          action.payload.approval_id,
          action.payload.approver_id
        )
        mutationCount += 1
        outputs.push({
          type: 'approvals.approve.result',
          approval,
        })
        systemActions.push({
          type: 'approval.approved',
          entity_type: 'approval_request',
          entity_id: action.payload.approval_id,
          summary: 'Approved request',
        })
        break
      }
      case 'approvals.reject': {
        const approval = await approvalService.reject(
          action.payload.approval_id,
          action.payload.approver_id,
          action.payload.reason
        )
        mutationCount += 1
        outputs.push({
          type: 'approvals.reject.result',
          approval,
        })
        systemActions.push({
          type: 'approval.rejected',
          entity_type: 'approval_request',
          entity_id: action.payload.approval_id,
          summary: 'Rejected request',
        })
        break
      }
      case 'capability.side_effect.preview': {
        throw new Error(
          'Generic capability side-effect previews cannot execute live. Use dry-run preview and record-only user acceptance until a concrete CoreEngine executor exists.'
        )
      }
      case 'system.ask_user': {
        outputs.push({
          type: 'system.ask_user.result',
          question: action.payload.question,
          options: action.payload.options ?? [],
          timeout_ms: action.payload.timeout_ms ?? null,
        })
        systemActions.push({
          type: 'system.ask_user',
          entity_type: 'agent_run',
          summary: action.payload.question,
          details: {
            options: action.payload.options ?? [],
            timeout_ms: action.payload.timeout_ms ?? null,
          },
        })
        assistantTextOverride = action.payload.question
        break
      }
      case 'boards.import_manifest': {
        const principal = params.boardManifestPrincipalContext
        if (
          !principal ||
          principal.id !== params.context.principal.id ||
          params.context.actor.type !== 'user' ||
          params.context.actor.id !== principal.id
        ) {
          throw new OperationError(
            'Manifest Apply requires the current authenticated tenant principal.',
            'FORBIDDEN',
            403
          )
        }
        const result = await boardManifestApplyService.apply({
          tenantId: params.context.tenant_id,
          actor: { type: params.context.actor.type, id: params.context.actor.id },
          principal,
          traceId: params.traceId,
          target: action.payload.target,
          manifest: action.payload.manifest,
          expectedCurrentHash: action.payload.expected_current_hash,
        })
        outputs.push({ type: 'boards.import_manifest.result', ...result })
        if (result.status === 'applied') mutationCount += 1
        if (result.status === 'conflict' || result.status === 'unavailable') executionFailed = true
        break
      }
      default: {
        const actionType =
          action && typeof action === 'object' && 'type' in action
            ? String((action as { type?: unknown }).type)
            : 'unknown'
        throw new Error(`Unhandled core action type: ${actionType}`)
      }
    }
  }

  return {
    execution: {
      status: executionFailed ? 'error' : mutationCount > 0 ? 'executed' : 'noop',
      mutation_count: mutationCount,
    },
    system_actions: systemActions,
    links,
    data: outputs,
    assistant_text: assistantTextOverride,
    ...(runtimeAuthority ? { runtime_authority: runtimeAuthority } : {}),
  }
}
