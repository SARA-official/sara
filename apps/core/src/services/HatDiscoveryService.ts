import type { ThinkingProfileFields } from '../ai-runtime/capabilities/thinkingLevel'
import crypto from 'crypto'
import { STATUS_TRANSLATION_KEY } from '@sara/contracts'
import { sql } from 'kysely'
import { getDatabase } from '../config/database'
import { persistentAIWorkloadResolver } from '../ai-runtime/workloads'
import { createAIService } from './AIService'
import { getSupabaseServiceClient } from '../lib/auth'

type SuggestionWindow = '6m' | '1y' | '2y' | '3y' | 'all'
type AccountScope = 'primary' | 'all'
type ProviderScope = 'google' | 'microsoft' | 'both'
type SignalMode = 'sent_inbound' | 'sent_only'
type AiMode = 'hybrid' | 'deterministic'

const HAT_DISCOVERY_STAGE_DISPLAY = {
  initializing: {
    label: 'Preparing analysis',
    key: 'employees.discovery.stage.preparingAnalysis',
  },
  resolving_accounts: {
    label: 'Checking connected mailbox accounts',
    key: 'employees.discovery.stage.checkingConnectedMailboxAccounts',
  },
  loading_messages: {
    label: 'Loading imported messages for this analysis',
    key: 'employees.discovery.stage.loadingImportedMessages',
  },
  bundling: {
    label: 'Grouping emails into conversations',
    key: 'employees.discovery.stage.groupingEmails',
  },
  scoring_bundles: {
    label: 'Scoring conversations for business relevance',
    key: 'employees.discovery.stage.scoringConversations',
  },
  adjudicating_suspicious_bundles: {
    label: 'Reviewing borderline conversations',
    key: 'employees.discovery.stage.reviewingBorderlineConversations',
  },
  persisting_bundles: {
    label: 'Saving retained conversation bundles',
    key: 'employees.discovery.stage.savingConversationBundles',
  },
  clustering: {
    label: 'Finding communication communities',
    key: 'employees.discovery.stage.findingCommunicationCommunities',
  },
  ai_refinement: {
    label: 'Refining hat names and ownership',
    key: 'employees.discovery.stage.refiningHatNamesAndOwnership',
  },
  persisting_candidates: {
    label: 'Saving hat suggestions',
    key: 'employees.discovery.stage.savingHatSuggestions',
  },
  completed: { label: 'Finished', key: STATUS_TRANSLATION_KEY.completed },
  failed: { label: 'Failed', key: STATUS_TRANSLATION_KEY.failed },
} as const

const HAT_DISCOVERY_SUBSTAGE_KEY = {
  'Loading run context': 'employees.discovery.substage.loadingRunContext',
  'Reviewing borderline conversations':
    'employees.discovery.substage.reviewingBorderlineConversations',
  'Checking possible tool and system noise':
    'employees.discovery.substage.checkingToolAndSystemNoise',
  'Keeping real work conversations': 'employees.discovery.substage.keepingRealWorkConversations',
  'Refining suggested hat names': 'employees.discovery.substage.refiningSuggestedHatNames',
  'Checking organizational ownership':
    'employees.discovery.substage.checkingOrganizationalOwnership',
  'Improving ambiguous candidates': 'employees.discovery.substage.improvingAmbiguousCandidates',
} as const

export function hatDiscoveryStageDisplay(stage: string): {
  label: string
  key: string
  params: Record<string, string>
} {
  if (stage === 'queued') {
    return { label: 'Queued', key: STATUS_TRANSLATION_KEY.queued, params: {} }
  }
  const display = HAT_DISCOVERY_STAGE_DISPLAY[stage as keyof typeof HAT_DISCOVERY_STAGE_DISPLAY]
  return display
    ? { ...display, params: {} }
    : {
        label: stage,
        key: 'employees.discovery.stage.other',
        params: { stage },
      }
}

export function hatDiscoverySubstageDisplay(substage: string): {
  label: string
  key: string
  params: Record<string, string>
} {
  const key = HAT_DISCOVERY_SUBSTAGE_KEY[substage as keyof typeof HAT_DISCOVERY_SUBSTAGE_KEY]
  return key
    ? { label: substage, key, params: {} }
    : {
        label: substage,
        key: 'employees.discovery.substage.other',
        params: { substage },
      }
}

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

type BundleType =
  | 'human_dialog'
  | 'human_single_shot'
  | 'workflow_notification'
  | 'automation_receipt'
  | 'marketing_bulk'
  | 'system_notification'
  | 'unknown'

type RoleClass =
  | 'business_context'
  | 'infrastructure'
  | 'payment'
  | 'marketing'
  | 'service_tool'
  | 'ambiguous'

type NameQuality = 'exact' | 'good' | 'weak'
type CandidateSeedType =
  | 'communication_community'
  | 'outbound_partner_cluster'
  | 'anchor_fallback'
  | 'residual'
type SupportView = 'graph' | 'anchor' | 'behavior' | 'temporal'
type SuspicionClass =
  | 'vendor_like'
  | 'payment_like'
  | 'infra_like'
  | 'system_like'
  | 'marketing_like'
  | 'generic_like'
  | 'ambiguous'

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

type SuggestionApplyMode = 'existing' | 'new' | 'private'

type ApplyCandidateInput = {
  tenantId: string
  userId: string
  candidateId: string
  target_mode: SuggestionApplyMode
  existing_hat_id?: string | null
  new_hat_payload?: {
    name?: string | null
    description?: string | null
    icon?: string | null
    color?: string | null
  } | null
  filter_profile?: Partial<FilterProfile> | null
}

type RejectCandidateInput = {
  tenantId: string
  userId: string
  candidateId: string
  reason?: string | null
}

type PreflightInput = {
  tenantId: string
  userId: string
  window: SuggestionWindow
  account_scope: AccountScope
  provider_scope: ProviderScope
  signal_mode: SignalMode
}

type MailAccountRow = {
  id: string
  provider: 'google' | 'microsoft'
  account_email: string | null
  is_primary: boolean
  enabled_products: unknown
  status: string
  updated_at: Date
}

type HatDiscoveryPreflightAccount = {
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
}

type MessageRow = {
  id: string
  thread_id: string | null
  source_account_id: string
  direction: string | null
  from_addr: unknown
  to_addrs: unknown
  cc_addrs: unknown
  bcc_addrs: unknown
  subject: string | null
  snippet: string | null
  body_text: string | null
  sent_at: Date | null
  received_at: Date | null
  in_reply_to: string | null
  references: string[] | null
  rspamd_action: string | null
  rspamd_score: number | null
  rspamd_symbols: unknown
  raw_headers: unknown
}

type BundleAccumulator = {
  id: string
  run_id: string
  tenant_id: string
  user_id: string
  thread_id: string | null
  fallback_group_key: string | null
  message_count: number
  inbound_count: number
  outbound_count: number
  first_relevant_at: Date | null
  last_relevant_at: Date | null
  participants: Map<string, number>
  domains: Map<string, number>
  counterparties: Set<string>
  anchor_phrases: Map<string, number>
  subject_terms: Map<string, number>
  sender_role_votes: Map<RoleClass, number>
  domain_role_votes: Map<RoleClass, number>
  message_lengths_total: number
  message_lengths_count: number
  timestamps: Date[]
  reply_link_count: number
  spam_hits: number
  automation_hits: number
  user_initiated: boolean
  user_replied: boolean
  sample_subjects: string[]
  sample_snippets: string[]
  spam_noise_score: number
  automation_score: number
  human_exchange_score: number
  outbound_strength_score: number
  reply_depth_score: number
  recurrence_score: number
  entity_signal_score: number
  sender_reputation_score: number
  infra_penalty_score: number
  bundle_relevance_score: number
  automation_ratio: number
  one_way_ratio: number
  template_similarity_score: number
  bundle_type: BundleType
  domain_role_class: RoleClass
  sender_role_class: RoleClass
  retained_for_discovery: boolean
  exclusion_reasons: string[]
  retention_reasons: string[]
  unique_counterparties_count: number
  unique_domains_count: number
  avg_message_length: number
  avg_reply_delay: number | null
  outbound_partner_score: number
  relationship_density_score: number
  human_counterparty_count: number
  replied_counterparty_count: number
  recurring_counterparty_score: number
  co_participant_density: number
  thread_reply_pair_count: number
  suspicion_flags: SuspicionClass[]
  likely_real_work_bundle: boolean | null
  ai_bundle_adjudication_json: Record<string, unknown> | null
  communication_labels: Map<string, number>
  communication_context_preview: string[]
  communication_support_score: number
}

type ThreadIntelligence = {
  thread_summary: string | null
  cohort_topics: string[]
  workstream_titles: string[]
  workstream_purposes: string[]
  cohort_relationship_strength: number | null
  cohort_business_stage: string | null
  workstream_stage: string | null
  workstream_stage_confidence: number | null
  workstream_active_state: string | null
}

type CandidateDraft = {
  id: string
  run_id: string
  tenant_id: string
  user_id: string
  proposed_name: string
  confidence_band: 'high' | 'medium' | 'low'
  bundle_count: number
  bundle_share: number
  key_entities_json: Array<{ value: string; count: number }>
  key_counterparties_json: Array<{ value: string; count: number }>
  key_anchor_phrases_json: Array<{ value: string; count: number }>
  rationale: string
  ambiguity_notes_json: string[]
  candidate_quality_score: number
  relationship_coherence_score: number
  anchor_stability_score: number
  temporal_coherence_score: number
  automation_contamination_score: number
  existing_hat_alignment_score: number
  ambiguity_level: 'low' | 'medium' | 'high'
  name_quality: NameQuality
  naming_source: string
  genericity_warning: boolean
  overlapping_existing_hat_ids_json: string[]
  residual_reason_json: string[]
  residual_flag: boolean
  communication_community_score: number
  seed_type: CandidateSeedType
  primary_support_view: SupportView
  dominant_domain_ratio: number
  dominant_counterparty_ratio: number
  outbound_continuity_score: number
  graph_node_count: number
  graph_edge_count_proxy: number
  suppression_notes_json: string[]
  contamination_notes_json: string[]
  organizational_owner_candidate: string | null
  organizational_owner_confidence: number
  suspicion_class: SuspicionClass | null
  shared_counterparty_overlap_score: number
  multi_hat_support_notes_json: string[]
  ai_candidate_adjudication_json: Record<string, unknown> | null
  ai_owner_extraction_json: Record<string, unknown> | null
  language_hint: 'de' | 'en' | 'unknown'
}

type StageBudgetUsage = {
  stage: string
  budget_requested: number
  budget_available_before: number
  budget_used: number
  budget_remaining_after: number
  model: string | null
  provider_name: string | null
  calls?: number
  provisional?: boolean
}

type UserNoiseProfile = {
  own_emails: Set<string>
  own_email_locals: Set<string>
  own_name_tokens: Set<string>
  own_name_phrases: Set<string>
  signature_terms: Set<string>
}

type SenderReputation = {
  sender: string
  inbound_count: number
  outbound_count: number
  distinct_threads: number
  months_active: number
  one_way_ratio: number
  automation_ratio: number
  ever_replied_to_by_user: boolean
  replied_to_by_user_count: number
  distinct_threads_replied_to: number
  relationship_score: number
  sender_reputation_score: number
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

class StepNotAvailableError extends Error {
  readonly code = 'STEP_NOT_AVAILABLE'
}

const HAT_DISCOVERY_PROCESS_BOOT_AT = new Date()
const HAT_DISCOVERY_AI_TIMEOUT_MS = 15_000
const HAT_DISCOVERY_MAX_AI_STAGE_MS = 300_000

const GENERIC_DOMAIN_STOPLIST = new Set([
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
  'paypal.com',
  'paypal.at',
])

const GENERIC_NAME_BLOCKLIST = new Set([
  'inbox',
  'invoice',
  'support',
  'updates',
  'newsletter',
  'notification',
  'notifications',
  'updates',
  'support',
  'receipt',
  'receipts',
  'payments',
  'payment',
  'invoices',
  'invoice',
  'system',
  'automation',
  'notification',
  'alert',
  'security alert',
  'payment receipt',
  'website',
  'credit',
  'innovation',
  'zoom',
  'communication',
  'topic',
  'domain',
  'domains',
  'hosting',
  'webhosting',
  'mailbox',
  'email',
  'security',
  'alerts',
])

const AUTOMATION_LOCAL_PART_TOKENS = [
  'noreply',
  'no-reply',
  'donotreply',
  'do-not-reply',
  'mailer-daemon',
  'postmaster',
  'notification',
  'notifications',
  'newsletter',
  'alert',
  'alerts',
  'receipt',
  'billing',
  'invoice',
  'daemon',
]

const MARKETING_HEADER_KEYS = ['list-id', 'list-unsubscribe', 'precedence', 'auto-submitted']
const PAYMENT_TERMS = [
  'invoice',
  'receipt',
  'payment',
  'billing',
  'paid',
  'transaction',
  'refund',
  'charge',
]
const SYSTEM_TERMS = [
  'security',
  'password',
  'alert',
  'notice',
  'account',
  'verification',
  'sign-in',
  'signin',
  'reset',
]
const WORKFLOW_TERMS = [
  'lead',
  'pipeline',
  'stage',
  'opportunity',
  'task',
  'workflow',
  'assignment',
  'review',
]
const INFRA_DOMAIN_TOKENS = [
  'google',
  'microsoft',
  'amazonaws',
  'digitalocean',
  'cloudflare',
  'github',
  'gitlab',
  'notion',
  'slack',
  'atlassian',
]
const PAYMENT_DOMAIN_TOKENS = ['paypal', 'stripe', 'klarna', 'adyen', 'sumup', 'wise']
const SERVICE_TOOL_DOMAIN_TOKENS = [
  'hubspot',
  'mailchimp',
  'sendgrid',
  'brevo',
  'mailgun',
  'meta',
  'facebook',
  'linkedin',
]
const PROVIDER_OR_PLATFORM_DOMAIN_TOKENS = [
  'google',
  'microsoft',
  'paypal',
  'meta',
  'facebook',
  'godaddy',
  'aws',
  'amazonaws',
  'cloudflare',
  'github',
  'gitlab',
  'notion',
  'slack',
  'atlassian',
  'linkedin',
  'yahoo',
  'hotmail',
  'outlook',
  'gmx',
]
const LOW_VALUE_GENERIC_TERMS = new Set(['zoom', 'berufung', 'innovation', 'website', 'credit'])
const WEAK_ANCHOR_CONNECTOR_TOKENS = new Set([
  'and',
  'und',
  'for',
  'für',
  'with',
  'mit',
  'von',
  'from',
  'to',
  'an',
  'im',
  'am',
  'on',
  'in',
  'bei',
])
const GENERIC_FRAGMENT_TOKENS = new Set([
  'anfang',
  'anfrage',
  'benötigte',
  'message',
  'mail',
  'nachricht',
  'originalnachricht',
  'reply',
  'requested',
  'request',
  'weitergeleiteten',
  'wrote',
])
const MAIL_TRANSPORT_NOISE_PATTERNS = [
  /^>+/i,
  /^[-_]{2,}\s*(originalnachricht|ursprüngliche nachricht|forwarded message|begin forwarded message)/i,
  /^anfang weitergeleiteten nachricht/i,
  /^(from|sent|to|cc|bcc|subject|date)\s*:/i,
  /^(von|gesendet|an|betreff|datum)\s*:/i,
  /^(on\s.+wrote:|am\s.+schrieb)/i,
  /^sent from my /i,
  /^gesendet von meinem /i,
]
const NON_OWNER_ANCHOR_TERMS = new Set([
  'kickoff',
  'meeting',
  'call',
  'bulk',
  'newsletter',
  'update',
  'report',
  'status',
  'strategie',
  'strategy',
  'pressemitteilung',
  'unterwegs',
  'sehr',
  'geehrte',
  'geehrter',
  'hello',
  'hallo',
  'thanks',
  'danke',
  'invoice',
  'receipt',
  'notification',
  'alert',
  'domain',
  'domains',
  'hosting',
  'webhosting',
  'mailbox',
  'email',
  'originalnachricht',
  'weitergeleiteten',
  'nachricht',
  'anfang',
  'message',
  'reply',
])

const ORGANIZATION_HINT_TOKENS = new Set([
  'gmbh',
  'ag',
  'kg',
  'ug',
  'llc',
  'ltd',
  'inc',
  'corp',
  'company',
  'co',
  'group',
  'holding',
  'partners',
  'partner',
  'advisory',
  'advisors',
  'consulting',
  'beratung',
  'solutions',
  'solution',
  'systems',
  'ventures',
  'venture',
  'labs',
  'lab',
  'studio',
  'media',
  'agency',
  'capital',
  'foundation',
  'association',
  'verein',
  'cooperative',
  'coop',
  'network',
  'platform',
  'marketplace',
  'services',
  'service',
  'team',
  'collective',
  'enterprise',
  'enterprises',
  'technologies',
  'technology',
  'digital',
  'eu',
  'srl',
  'oy',
  'ab',
  'sas',
  'plc',
  'limited',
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
  'meeting',
  'mail',
  'email',
  'reply',
  'project',
])

const MIN_BUNDLES_PER_CANDIDATE = 3

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  return {}
}

function normalizeEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const v = value.trim().toLowerCase()
  return v.length > 0 ? v : null
}

function extractDomain(email: string | null): string | null {
  if (!email) return null
  const idx = email.lastIndexOf('@')
  if (idx <= 0 || idx === email.length - 1) return null
  return email.slice(idx + 1)
}

function extractAddress(value: unknown): { email: string | null; name: string | null } {
  if (!value) return { email: null, name: null }

  if (typeof value === 'string') {
    const trimmed = value.trim()
    const match = trimmed.match(/^(.*)<([^>]+)>$/)
    if (match) {
      return {
        name: match[1].trim().replace(/^"|"$/g, '') || null,
        email: normalizeEmail(match[2]),
      }
    }
    return { email: normalizeEmail(trimmed.replace(/^"|"$/g, '')), name: null }
  }

  if (Array.isArray(value)) {
    for (const row of value) {
      const parsed = extractAddress(row)
      if (parsed.email) return parsed
    }
    return { email: null, name: null }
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

function extractAddressList(value: unknown): Array<{ email: string; name: string | null }> {
  if (!value) return []

  if (Array.isArray(value)) {
    const dedupe = new Set<string>()
    const out: Array<{ email: string; name: string | null }> = []
    for (const item of value) {
      const parsed = extractAddress(item)
      if (!parsed.email || dedupe.has(parsed.email)) continue
      dedupe.add(parsed.email)
      out.push({ email: parsed.email, name: parsed.name })
    }
    return out
  }

  const single = extractAddress(value)
  return single.email ? [{ email: single.email, name: single.name }] : []
}

function parseKeywordArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    const out = value.flatMap((item) => parseKeywordArray(item))
    return Array.from(new Set(out))
  }
  if (typeof value === 'string') {
    const out = value
      .split(/[\n,;]+/g)
      .map((item) => item.trim())
      .map((item) => item.toLowerCase())
      .filter((item) => item.length > 0)
    return Array.from(new Set(out))
  }
  return []
}

function parseEmailArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    const out = value.flatMap((item) => parseEmailArray(item))
    return Array.from(new Set(out))
  }
  if (typeof value === 'string') {
    const out = value
      .split(/[\n,;]+/g)
      .map((item) => normalizeEmail(item))
      .filter((item): item is string => Boolean(item))
    return Array.from(new Set(out))
  }
  return []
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

function sinceDateForWindow(window: SuggestionWindow): Date | null {
  if (window === 'all') return null
  const now = new Date()
  const d = new Date(now)
  if (window === '6m') d.setMonth(d.getMonth() - 6)
  if (window === '1y') d.setFullYear(d.getFullYear() - 1)
  if (window === '2y') d.setFullYear(d.getFullYear() - 2)
  if (window === '3y') d.setFullYear(d.getFullYear() - 3)
  return d
}

function sanitizeKeyword(value: string): string {
  return (value || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}@._\-\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function normalizeSubject(value: string | null): string {
  const raw = sanitizeKeyword(value || '')
  return raw
    .replace(/^(re|fw|fwd|aw|wg)\s*:?\s*/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function toTitleCase(value: string): string {
  return value
    .split(/\s+/g)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join(' ')
}

function normalizeDomainOwnerLabel(domain: string | null): string | null {
  if (!domain) return null
  const root = (domain.split('.')[0] || '').replace(/[-_]+/g, ' ').trim()
  if (!root) return null
  return toTitleCase(root)
}

function isWeakSingleTokenLabel(value: string): boolean {
  const norm = sanitizeKeyword(value).replace(/\s+/g, ' ').trim()
  if (!norm) return true
  const tokens = norm.split(' ')
  if (tokens.length !== 1) return false
  const token = tokens[0]
  if (token.length <= 3) return true
  if (/^\d+$/.test(token)) return true
  const vowelCount = (token.match(/[aeiouäöü]/g) || []).length
  if (vowelCount === 0) return true
  return false
}

function isLikelyOwnerAnchorPhrase(value: string): boolean {
  const norm = sanitizeKeyword(value).replace(/\s+/g, ' ').trim()
  if (!norm) return false
  const tokens = norm.split(' ').filter(Boolean)
  if (tokens.length === 0) return false
  if (tokens.some((token) => NON_OWNER_ANCHOR_TERMS.has(token))) return false
  if (tokens.some((token) => /^\d+[a-z]*$/i.test(token))) return false
  if (tokens.filter((token) => token.length <= 1).length > 0) return false
  if (tokens.length >= 2 && tokens.every((token) => token.length <= 3)) return false
  return true
}

function hasOrganizationHint(value: string): boolean {
  const norm = sanitizeKeyword(value).replace(/\s+/g, ' ').trim()
  if (!norm) return false
  const tokens = norm.split(' ').filter(Boolean)
  if (tokens.some((token) => ORGANIZATION_HINT_TOKENS.has(token))) return true
  if (value.includes('&')) return true
  return false
}

function isLikelyContactLabel(value: string): boolean {
  const norm = sanitizeKeyword(value).replace(/\s+/g, ' ').trim()
  if (!norm) return false
  const tokens = norm.split(' ').filter(Boolean)
  if (tokens.length < 2 || tokens.length > 3) return false
  if (hasOrganizationHint(norm)) return false
  if (tokens.some((token) => token.length < 2 || token.length > 24)) return false
  if (tokens.some((token) => /\d/.test(token))) return false
  if (tokens.some((token) => NON_OWNER_ANCHOR_TERMS.has(token))) return false
  if (tokens.some((token) => LOW_VALUE_GENERIC_TERMS.has(token))) return false
  if (!tokens.every((token) => /^[\p{L}]+$/u.test(token))) return false
  return true
}

function estimateTokenCount(value: unknown): number {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  return Math.max(1, Math.ceil((text?.length ?? 0) / 4))
}

function createEmptyNoiseProfile(ownEmails?: Iterable<string>): UserNoiseProfile {
  return {
    own_emails: new Set(ownEmails ? Array.from(ownEmails) : []),
    own_email_locals: new Set<string>(),
    own_name_tokens: new Set<string>(),
    own_name_phrases: new Set<string>(),
    signature_terms: new Set<string>(),
  }
}

function localPart(email: string): string {
  return email.split('@')[0] || ''
}

function normalizedPhrase(value: string | null | undefined): string {
  return sanitizeKeyword(value || '')
    .replace(/\s+/g, ' ')
    .trim()
}

function buildUserNoiseProfile(input: {
  displayName?: string | null
  firstName?: string | null
  lastName?: string | null
  signatureTemplate?: string | null
  ownEmails: Set<string>
}): UserNoiseProfile {
  const profile = createEmptyNoiseProfile(input.ownEmails)
  for (const email of input.ownEmails) {
    const local = normalizedPhrase(localPart(email))
    if (local.length > 1) {
      profile.own_email_locals.add(local)
      for (const token of local.split(/\s+/g)) {
        if (token.length > 1) profile.own_name_tokens.add(token)
      }
    }
  }

  const rawNames = new Set<string>()
  const display = normalizedPhrase(input.displayName)
  const first = normalizedPhrase(input.firstName)
  const last = normalizedPhrase(input.lastName)
  if (display) rawNames.add(display)
  if (first && last) {
    rawNames.add(`${first} ${last}`)
    rawNames.add(`${last} ${first}`)
  }
  if (first) rawNames.add(first)
  if (last) rawNames.add(last)

  for (const value of rawNames) {
    if (!value) continue
    profile.own_name_phrases.add(value)
    const compact = value.replace(/\s+/g, '')
    if (compact.length > 2) profile.own_name_phrases.add(compact)
    for (const token of value.split(/\s+/g)) {
      if (token.length > 1) profile.own_name_tokens.add(token)
    }
  }

  const signature = input.signatureTemplate || ''
  for (const line of signature.split(/\r?\n/g)) {
    const normalized = normalizedPhrase(line)
    if (!normalized) continue
    if (normalized.length <= 80) profile.signature_terms.add(normalized)
    for (const token of normalized.split(/\s+/g)) {
      if (token.length > 3) profile.signature_terms.add(token)
    }
  }

  return profile
}

function stripMailTransportNoise(text: string, profile: UserNoiseProfile): string {
  if (!text.trim()) return ''
  const lines = text.split(/\r?\n/g)
  const cleaned: string[] = []
  let dropRemainingQuotedBlock = false
  for (const rawLine of lines) {
    const line = rawLine.trim()
    const normalized = normalizedPhrase(line)
    if (!line) {
      if (!dropRemainingQuotedBlock) cleaned.push('')
      continue
    }
    if (MAIL_TRANSPORT_NOISE_PATTERNS.some((pattern) => pattern.test(line))) {
      dropRemainingQuotedBlock = true
      continue
    }
    if (dropRemainingQuotedBlock) continue
    if (profile.signature_terms.has(normalized)) continue
    cleaned.push(line)
  }
  return cleaned
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function isTimeLikeNoisePhrase(value: string): boolean {
  const norm = normalizedPhrase(value)
  if (!norm) return true
  if (/^\d{1,2}(am|pm)( \d{1,2}(am|pm))?$/i.test(norm)) return true
  if (/^\d{1,2}[:.]\d{2}( \d{1,2}[:.]\d{2})?$/.test(norm)) return true
  return false
}

function isClearlyNoiseAnchorPhrase(value: string, profile: UserNoiseProfile): boolean {
  const norm = normalizedPhrase(value)
  if (!norm) return true
  if (isTimeLikeNoisePhrase(norm)) return true
  if (MAIL_TRANSPORT_NOISE_PATTERNS.some((pattern) => pattern.test(value.trim()))) return true
  if (profile.signature_terms.has(norm)) return true
  if (profile.own_name_phrases.has(norm)) return true

  const tokens = norm.split(/\s+/g).filter(Boolean)
  if (tokens.length === 0) return true
  if (tokens.every((token) => /^\d+[a-z]*$/i.test(token))) return true
  if (tokens.some((token) => profile.own_email_locals.has(token))) return true
  if (tokens.some((token) => GENERIC_FRAGMENT_TOKENS.has(token))) return true
  if (tokens.length <= 3 && WEAK_ANCHOR_CONNECTOR_TOKENS.has(tokens[tokens.length - 1])) {
    return true
  }

  const ownTokenHits = tokens.filter((token) => profile.own_name_tokens.has(token))
  if (ownTokenHits.length === tokens.length) return true
  if (ownTokenHits.length > 0) {
    const remaining = tokens.filter((token) => !profile.own_name_tokens.has(token))
    if (
      remaining.length === 0 ||
      remaining.every(
        (token) =>
          token.length <= 3 ||
          GENERIC_FRAGMENT_TOKENS.has(token) ||
          WEAK_ANCHOR_CONNECTOR_TOKENS.has(token) ||
          LOW_VALUE_GENERIC_TERMS.has(token)
      )
    ) {
      return true
    }
  }

  return false
}

function isLikelyAutomatedAddress(email: string | null): boolean {
  if (!email) return false
  const local = email.split('@')[0] || ''
  return AUTOMATION_LOCAL_PART_TOKENS.some((token) => local.includes(token))
}

function hasListHeaders(rawHeaders: unknown): boolean {
  const row = asRecord(rawHeaders)
  const keys = Object.keys(row).map((k) => k.toLowerCase())
  if (keys.some((key) => MARKETING_HEADER_KEYS.includes(key))) return true
  const values = Object.values(row)
    .map((v) => (typeof v === 'string' ? v.toLowerCase() : ''))
    .join(' ')
  return values.includes('list-unsubscribe') || values.includes('list-id')
}

function containsAny(text: string, terms: string[]): boolean {
  const normalized = (text || '').toLowerCase()
  return terms.some((term) => normalized.includes(term))
}

function addCount<K>(map: Map<K, number>, key: K, amount = 1): void {
  map.set(key, (map.get(key) ?? 0) + amount)
}

function monthBucket(ts: Date | null): string | null {
  if (!ts || Number.isNaN(ts.getTime())) return null
  return `${ts.getUTCFullYear()}-${String(ts.getUTCMonth() + 1).padStart(2, '0')}`
}

function isProviderOrPlatformDomain(domain: string | null): boolean {
  if (!domain) return false
  return containsAny(domain.toLowerCase(), PROVIDER_OR_PLATFORM_DOMAIN_TOKENS)
}

function detectLanguage(input: string): 'de' | 'en' | 'unknown' {
  const text = (input || '').toLowerCase()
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
    'grüße',
    'danke',
  ]
  const enSignals = [
    ' and ',
    ' the ',
    ' please ',
    'request',
    'invoice',
    'offer',
    'meeting',
    'thanks',
    'regards',
  ]
  const deScore =
    deSignals.filter((signal) => text.includes(signal)).length + (/[äöüß]/.test(text) ? 2 : 0)
  const enScore = enSignals.filter((signal) => text.includes(signal)).length
  if (deScore === 0 && enScore === 0) return 'unknown'
  return deScore >= enScore ? 'de' : 'en'
}

function dominantLanguage(values: Array<'de' | 'en' | 'unknown'>): 'de' | 'en' | 'unknown' {
  const counts = new Map<'de' | 'en' | 'unknown', number>([
    ['de', 0],
    ['en', 0],
    ['unknown', 0],
  ])
  for (const value of values) {
    counts.set(value, (counts.get(value) ?? 0) + 1)
  }
  const ranked = Array.from(counts.entries()).sort((a, b) => b[1] - a[1])
  return (ranked[0]?.[0] as 'de' | 'en' | 'unknown') || 'unknown'
}

function domainRoleClassFromDomain(domain: string | null): RoleClass {
  if (!domain) return 'ambiguous'
  const value = domain.toLowerCase()
  if (containsAny(value, PAYMENT_DOMAIN_TOKENS)) return 'payment'
  if (containsAny(value, INFRA_DOMAIN_TOKENS)) return 'infrastructure'
  if (containsAny(value, SERVICE_TOOL_DOMAIN_TOKENS)) return 'service_tool'
  if (GENERIC_DOMAIN_STOPLIST.has(value)) return 'marketing'
  return 'business_context'
}

function senderRoleClassFromSignals(input: {
  sender: string | null
  subject: string
  body: string
  hasListHeaders: boolean
  automationLike: boolean
}): RoleClass {
  const combined = `${input.subject} ${input.body}`.toLowerCase()
  const senderDomain = extractDomain(input.sender)
  const fromDomainClass = domainRoleClassFromDomain(senderDomain)
  if (fromDomainClass === 'payment' || containsAny(combined, PAYMENT_TERMS)) return 'payment'
  if (input.hasListHeaders) return 'marketing'
  if (containsAny(combined, SYSTEM_TERMS) || input.automationLike) return 'infrastructure'
  if (containsAny(combined, WORKFLOW_TERMS)) return 'service_tool'
  return fromDomainClass === 'ambiguous' ? 'business_context' : fromDomainClass
}

function topMapEntries(
  map: Map<string, number>,
  limit: number
): Array<{ value: string; count: number }> {
  return Array.from(map.entries())
    .map(([value, count]) => ({ value, count }))
    .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value))
    .slice(0, limit)
}

function addTermCounts(
  map: Map<string, number>,
  text: string,
  maxTerms = 32,
  noiseProfile?: UserNoiseProfile
): void {
  const tokens = sanitizeKeyword(text)
    .split(/\s+/g)
    .filter(
      (token) =>
        token.length > 2 &&
        token.length < 40 &&
        !WORD_STOPLIST.has(token) &&
        !(noiseProfile && noiseProfile.own_name_tokens.has(token)) &&
        !(noiseProfile && noiseProfile.own_email_locals.has(token))
    )
  for (const token of tokens.slice(0, maxTerms)) {
    map.set(token, (map.get(token) ?? 0) + 1)
  }
}

function extractAnchorPhrases(text: string, noiseProfile?: UserNoiseProfile): string[] {
  const tokens = sanitizeKeyword(text)
    .split(/\s+/g)
    .filter((token) => token.length > 2 && token.length < 40 && !WORD_STOPLIST.has(token))
  const phrases = new Set<string>()
  for (let i = 0; i < tokens.length - 1; i += 1) {
    const bi = `${tokens[i]} ${tokens[i + 1]}`
    if (bi.length >= 7 && !(noiseProfile && isClearlyNoiseAnchorPhrase(bi, noiseProfile))) {
      phrases.add(bi)
    }
    if (i + 2 < tokens.length) {
      const tri = `${tokens[i]} ${tokens[i + 1]} ${tokens[i + 2]}`
      if (tri.length >= 10 && !(noiseProfile && isClearlyNoiseAnchorPhrase(tri, noiseProfile))) {
        phrases.add(tri)
      }
    }
  }
  return Array.from(phrases).slice(0, 24)
}

function toIsoOrNull(value: Date | null): string | null {
  return value ? value.toISOString() : null
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  timeoutLabel: string
): Promise<T> {
  let timeoutHandle: ReturnType<typeof setTimeout> | null = null
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timeoutHandle = setTimeout(() => reject(new Error(timeoutLabel)), timeoutMs)
      }),
    ])
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle)
  }
}

function parseSyncError(errorValue: unknown): string | null {
  if (!errorValue) return null
  if (typeof errorValue === 'string') return errorValue
  const row = asRecord(errorValue)
  if (typeof row.message === 'string' && row.message.trim().length > 0) {
    return row.message
  }
  if (Array.isArray(row.errors)) {
    const first = row.errors.find((entry) => typeof entry === 'string')
    if (typeof first === 'string' && first.trim().length > 0) return first
  }
  return null
}

export class HatDiscoveryService {
  private readonly db = getDatabase()
  private static staleRunSweepDone = false

  private async reconcileInterruptedRuns(): Promise<void> {
    if (HatDiscoveryService.staleRunSweepDone) return
    HatDiscoveryService.staleRunSweepDone = true

    const staleRuns = await this.db
      .selectFrom('hat_discovery_run')
      .select(['id', 'tenant_id', 'diagnostics_json'])
      .where('status', 'in', ['queued', 'running'])
      .where('finished_at', 'is', null)
      .where('updated_at', '<', HAT_DISCOVERY_PROCESS_BOOT_AT)
      .execute()

    if (staleRuns.length === 0) return

    const now = new Date()
    const nowIso = now.toISOString()
    for (const run of staleRuns) {
      const diagnostics = asRecord(run.diagnostics_json)
      const patchedDiagnostics: Record<string, unknown> = {
        ...diagnostics,
        stage: 'failed',
        stage_index: 10,
        stage_total: 10,
        progress_percent: 100,
        interrupted_by_restart: true,
        error: 'Run interrupted by service restart. Please run analysis again.',
        updated_at: nowIso,
        finished_at: nowIso,
      }
      await this.db
        .updateTable('hat_discovery_run')
        .set({
          status: 'failed',
          diagnostics_json: patchedDiagnostics as any,
          updated_at: now,
          finished_at: now,
        })
        .where('id', '=', run.id)
        .where('tenant_id', '=', run.tenant_id)
        .execute()
    }
  }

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
    accounts: HatDiscoveryPreflightAccount[]
  }> {
    const since = sinceDateForWindow(input.window)
    const accountScopeResult = await this.resolveMailAccounts({
      tenantId: input.tenantId,
      userId: input.userId,
      accountScope: input.account_scope,
      providerScope: input.provider_scope,
    })

    if (accountScopeResult.selected.length === 0) {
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

    const selectedAccountIds = accountScopeResult.selected.map((row) => row.id)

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
    if (input.signal_mode === 'sent_only') {
      groupedQuery = groupedQuery.where('em.direction', '=', 'outbound')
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

    const latestSyncByAccount = new Map<string, (typeof latestSyncRows)[number]>()
    for (const row of latestSyncRows) {
      if (!latestSyncByAccount.has(row.integration_account_id)) {
        latestSyncByAccount.set(row.integration_account_id, row)
      }
    }

    const accounts: HatDiscoveryPreflightAccount[] = accountScopeResult.selected.map((account) => {
      const counts = countByAccount.get(account.id) || {
        total: 0,
        outbound: 0,
        inbound: 0,
        eligible: 0,
      }
      const sync = latestSyncByAccount.get(account.id)
      const countersRecord = asRecord(sync?.counters)
      const fetchedRaw = countersRecord.fetched
      const upsertedRaw = countersRecord.upserted
      const processed =
        Number.isFinite(Number(upsertedRaw)) && Number(upsertedRaw) > 0
          ? Number(upsertedRaw)
          : Number.isFinite(Number(fetchedRaw))
            ? Number(fetchedRaw)
            : 0
      const fetchedTotal = Number.isFinite(Number(fetchedRaw)) ? Number(fetchedRaw) : null
      const syncError = parseSyncError(sync?.error)

      return {
        id: account.id,
        provider: account.provider,
        email: account.account_email,
        is_primary: account.is_primary,
        messages_total: counts.total,
        messages_outbound: counts.outbound,
        messages_inbound: counts.inbound,
        messages_eligible: counts.eligible,
        sync_status: sync
          ? sync.status === 'success'
            ? 'success'
            : sync.status === 'partial'
              ? 'partial'
              : sync.status === 'error'
                ? 'error'
                : 'unknown'
          : ('unknown' as const),
        sync_run_id: sync?.id || null,
        sync_processed_items: processed,
        sync_fetched_total: fetchedTotal,
        last_sync_started_at: toIsoOrNull(sync?.started_at || null),
        last_sync_finished_at: toIsoOrNull(sync?.finished_at || null),
        sync_error: syncError,
      }
    })

    const summary = accounts.reduce(
      (acc, account) => {
        acc.selected_accounts += 1
        acc.messages_total += account.messages_total
        acc.messages_outbound += account.messages_outbound
        acc.messages_inbound += account.messages_inbound
        acc.messages_eligible += account.messages_eligible
        return acc
      },
      {
        selected_accounts: 0,
        messages_total: 0,
        messages_outbound: 0,
        messages_inbound: 0,
        messages_eligible: 0,
      }
    )

    const hasSyncErrors = accounts.some(
      (account) => account.sync_status === 'error' || !!account.sync_error
    )
    const canRun = summary.messages_eligible > 0

    const blockingReason = canRun
      ? null
      : hasSyncErrors
        ? 'no_messages_in_scope_with_sync_errors'
        : 'no_messages_in_scope'

    return {
      generated_at: new Date().toISOString(),
      window: input.window,
      account_scope: input.account_scope,
      provider_scope: input.provider_scope,
      signal_mode: input.signal_mode,
      can_run: canRun,
      blocking_reason: blockingReason,
      summary,
      accounts,
    }
  }

  async analyzeMailboxSuggestions(input: AnalyzeInput): Promise<{
    run_id: string
    status: 'queued' | 'running' | 'success' | 'partial' | 'failed'
    diagnostics: Record<string, unknown>
  }> {
    await this.reconcileInterruptedRuns()

    const runId = crypto.randomUUID()
    const now = new Date()
    const normalizedTokenBudget = clamp(Math.floor(input.token_budget || 12000), 1000, 2000000)
    const queuedDisplay = hatDiscoveryStageDisplay('queued')
    const diagnostics: Record<string, unknown> = {
      stage: 'queued',
      stage_label: 'Queued',
      stage_key: queuedDisplay.key,
      stage_params: queuedDisplay.params,
      stage_index: 1,
      stage_total: 10,
      progress_percent: 3,
      started_at: now.toISOString(),
      updated_at: now.toISOString(),
      window_mode: input.window,
      account_scope: input.account_scope,
      provider_scope: input.provider_scope,
      signal_mode: input.signal_mode,
      ai_mode: input.ai_mode,
      token_budget: normalizedTokenBudget,
      budget: {
        total: normalizedTokenBudget,
        used_total: 0,
        remaining: normalizedTokenBudget,
        stage_breakdown: [],
        strict_enforced: true,
      },
      token_usage: {
        configured_budget: normalizedTokenBudget,
        used_total: 0,
        remaining: normalizedTokenBudget,
        stage_breakdown: [],
      },
      ai_token_usage: {
        configured_budget: normalizedTokenBudget,
        used_total: 0,
        remaining: normalizedTokenBudget,
        stage_breakdown: [],
      },
    }

    await this.db
      .insertInto('hat_discovery_run')
      .values({
        id: runId,
        tenant_id: input.tenantId,
        user_id: input.userId,
        status: 'queued',
        window_mode: input.window,
        account_scope: input.account_scope,
        provider_scope: input.provider_scope,
        signal_mode: input.signal_mode,
        ai_mode: input.ai_mode,
        token_budget: normalizedTokenBudget,
        raw_message_count: 0,
        raw_thread_count: 0,
        retained_bundle_count: 0,
        excluded_bundle_count: 0,
        diagnostics_json: diagnostics as any,
        created_at: now,
        updated_at: now,
        finished_at: null,
      })
      .execute()

    setImmediate(() => {
      void this.processAnalyzeMailboxSuggestions({
        runId,
        input,
        startedAtIso: now.toISOString(),
      })
    })

    return {
      run_id: runId,
      status: 'queued',
      diagnostics,
    }
  }

  private async processAnalyzeMailboxSuggestions(params: {
    runId: string
    input: AnalyzeInput
    startedAtIso: string
  }): Promise<void> {
    const { runId, input } = params
    const since = sinceDateForWindow(input.window)
    const normalizedTokenBudget = clamp(Math.floor(input.token_budget || 12000), 1000, 2000000)
    let remainingTokenBudget = normalizedTokenBudget
    const stageBudgetUsage: StageBudgetUsage[] = []
    const initializingDisplay = hatDiscoveryStageDisplay('initializing')
    const loadingContextDisplay = hatDiscoverySubstageDisplay('Loading run context')
    const diagnostics: Record<string, unknown> = {
      stage: 'initializing',
      stage_label: 'Preparing analysis',
      stage_key: initializingDisplay.key,
      stage_params: initializingDisplay.params,
      substage_label: 'Loading run context',
      substage_key: loadingContextDisplay.key,
      substage_params: loadingContextDisplay.params,
      stage_index: 1,
      stage_total: 10,
      progress_percent: 5,
      started_at: params.startedAtIso,
      updated_at: new Date().toISOString(),
      window_mode: input.window,
      account_scope: input.account_scope,
      provider_scope: input.provider_scope,
      signal_mode: input.signal_mode,
      ai_mode: input.ai_mode,
      token_budget: normalizedTokenBudget,
      budget: {
        total: normalizedTokenBudget,
        used_total: 0,
        remaining: normalizedTokenBudget,
        stage_breakdown: stageBudgetUsage,
        strict_enforced: true,
      },
    }

    const syncTokenUsage = (preview?: {
      stage: string
      used: number
      model: string | null
      providerName: string | null
      calls?: number
    }) => {
      const previewUsed = Math.max(0, Math.floor(preview?.used || 0))
      const usedTotal = normalizedTokenBudget - remainingTokenBudget + previewUsed
      const remaining = Math.max(0, normalizedTokenBudget - usedTotal)
      const stageBreakdown = preview
        ? [
            ...stageBudgetUsage,
            {
              stage: preview.stage,
              budget_requested: Math.max(0, remainingTokenBudget),
              budget_available_before: Math.max(0, remainingTokenBudget),
              budget_used: previewUsed,
              budget_remaining_after: remaining,
              model: preview.model,
              provider_name: preview.providerName,
              calls: preview.calls || 0,
              provisional: true,
            },
          ]
        : [...stageBudgetUsage]
      const tokenUsage = {
        configured_budget: normalizedTokenBudget,
        used_total: usedTotal,
        remaining,
        stage_breakdown: stageBreakdown,
        provider_name: preview?.providerName || null,
        model: preview?.model || null,
      }
      diagnostics.token_usage = tokenUsage
      diagnostics.budget = {
        total: normalizedTokenBudget,
        used_total: usedTotal,
        remaining,
        stage_breakdown: stageBreakdown,
        strict_enforced: true,
      }
      diagnostics.ai_token_usage = tokenUsage
    }

    syncTokenUsage()

    const registerStageBudgetUsage = (inputUsage: {
      stage: string
      budgetRequested: number
      budgetUsed: number
      model: string | null
      providerName: string | null
      calls?: number
    }) => {
      const budgetRequested = Math.max(0, Math.floor(inputUsage.budgetRequested))
      const budgetUsed = Math.max(0, Math.floor(inputUsage.budgetUsed))
      const availableBefore = remainingTokenBudget
      remainingTokenBudget = Math.max(0, remainingTokenBudget - budgetUsed)
      stageBudgetUsage.push({
        stage: inputUsage.stage,
        budget_requested: budgetRequested,
        budget_available_before: availableBefore,
        budget_used: budgetUsed,
        budget_remaining_after: remainingTokenBudget,
        model: inputUsage.model,
        provider_name: inputUsage.providerName,
        calls: inputUsage.calls || 0,
      })
      syncTokenUsage()
    }

    const setStage = async (
      stage: string,
      stageIndex: number,
      progressPercent: number,
      extra?: Record<string, unknown>,
      tokenPreview?: {
        stage: string
        used: number
        model: string | null
        providerName: string | null
        calls?: number
      }
    ) => {
      const stageDisplay = hatDiscoveryStageDisplay(stage)
      diagnostics.stage = stage
      diagnostics.stage_label = stageDisplay.label
      diagnostics.stage_key = stageDisplay.key
      diagnostics.stage_params = stageDisplay.params
      diagnostics.stage_index = stageIndex
      diagnostics.stage_total = 10
      diagnostics.progress_percent = progressPercent
      diagnostics.updated_at = new Date().toISOString()
      if (extra) Object.assign(diagnostics, extra)
      syncTokenUsage(tokenPreview)
      if (typeof diagnostics.estimated_total_seconds === 'number') {
        const total = Number(diagnostics.estimated_total_seconds)
        diagnostics.estimated_remaining_seconds = Math.max(
          0,
          Math.round(total * (1 - progressPercent / 100))
        )
      }
      await this.updateRunState({
        runId,
        tenantId: input.tenantId,
        status: 'running',
        diagnostics,
      })
    }

    try {
      await setStage('resolving_accounts', 2, 10)
      const accountScopeResult = await this.resolveMailAccounts({
        tenantId: input.tenantId,
        userId: input.userId,
        accountScope: input.account_scope,
        providerScope: input.provider_scope,
      })

      if (accountScopeResult.selected.length === 0) {
        throw new Error('No active mail integration accounts available for discovery.')
      }

      const selectedAccounts = accountScopeResult.selected
      await setStage('loading_messages', 3, 20, {
        selected_accounts: selectedAccounts.map((row) => ({
          id: row.id,
          provider: row.provider,
          email: row.account_email,
          is_primary: row.is_primary,
        })),
      })

      const selectedAccountIds = selectedAccounts.map((row) => row.id)
      const ownEmails = new Set(
        selectedAccounts
          .map((row) => normalizeEmail(row.account_email))
          .filter((value): value is string => Boolean(value))
      )
      const userNoiseProfile = await this.loadUserNoiseProfile(input.userId, ownEmails)

      let query = this.db
        .selectFrom('email_message as em')
        .select([
          'em.id',
          'em.thread_id',
          'em.source_account_id',
          'em.direction',
          'em.from_addr',
          'em.to_addrs',
          'em.cc_addrs',
          'em.bcc_addrs',
          sql<string | null>`COALESCE(em.subject_normalized, em.subject)`.as('subject'),
          'em.snippet',
          sql<string | null>`COALESCE(em.body_clean_text, em.body_text, em.snippet)`.as(
            'body_text'
          ),
          'em.sent_at',
          'em.received_at',
          'em.in_reply_to',
          'em.references',
          'em.rspamd_action',
          'em.rspamd_score',
          'em.rspamd_symbols',
          'em.raw_headers',
        ])
        .where('em.tenant_id', '=', input.tenantId)
        .where('em.user_id', '=', input.userId)
        .where('em.deleted_at', 'is', null)
        .where('em.source_account_id', 'in', selectedAccountIds)

      if (since) {
        query = query.where(
          sql<boolean>`COALESCE(em.sent_at, em.received_at, em.ingested_at, em.updated_at) >= ${since}`
        )
      }

      if (input.signal_mode === 'sent_only') {
        query = query.where('em.direction', '=', 'outbound')
      }

      const rows = (await query
        .orderBy(sql`COALESCE(em.sent_at, em.received_at, em.ingested_at, em.updated_at)`, 'desc')
        .execute()) as MessageRow[]
      const threadIntelligence = await this.loadThreadIntelligence(
        input.tenantId,
        Array.from(
          new Set(
            rows.map((row) => row.thread_id).filter((value): value is string => Boolean(value))
          )
        )
      )
      const senderReputationMap = this.computeSenderReputation(rows, ownEmails)
      const runtimeAuth =
        input.ai_mode === 'hybrid'
          ? await this.resolveModelRuntimeAuth(input.userId, input.tenantId)
          : null

      const rawMessageCount = rows.length
      const mailScanCoverage = {
        included: rawMessageCount, available: rawMessageCount, omitted: 0, truncated: false,
        scope: { selected_account_count: selectedAccountIds.length, since: since?.toISOString() ?? null, signal_mode: input.signal_mode },
        read_path: 'workspace_read domain=email search, constrained to these selected accounts/time/signal filters; follow page next for all original messages. Scan counts describe the inventory, not complete bodies in adjudication summaries.',
      }
      const rawThreadCount = new Set(rows.map((row) => row.thread_id).filter(Boolean)).size
      const estimatedTotalSeconds = Math.max(8, Math.min(1800, Math.round(rawMessageCount / 320)))

      await setStage('bundling', 4, 35, {
        raw_message_count: rawMessageCount,
        messages_scanned: rawMessageCount,
        mail_scan_coverage: mailScanCoverage,
        raw_thread_count: rawThreadCount,
        estimated_total_seconds: estimatedTotalSeconds,
      })

      const bundles = this.buildBundles({
        runId,
        tenantId: input.tenantId,
        userId: input.userId,
        ownEmails,
        noiseProfile: userNoiseProfile,
        rows,
        threadIntelligence,
      })

      await setStage('scoring_bundles', 5, 50)
      const recurrenceMap = this.computeCrossBundleRecurrence(bundles)
      for (const bundle of bundles.values()) {
        this.scoreBundle(bundle, recurrenceMap, senderReputationMap)
      }

      await setStage('adjudicating_suspicious_bundles', 6, 59)
      const step0BudgetRequest = remainingTokenBudget
      const bundleAi = await this.adjudicateSuspiciousBundles({
        tenantId: input.tenantId,
        userId: input.userId,
        aiMode: input.ai_mode,
        runtimeAuth,
        tokenBudget: step0BudgetRequest,
        mailScanCoverage,
        bundles: Array.from(bundles.values()),
        onProgress: async ({ processed, total, usedTokens, calls }) => {
          const ratio = processed / Math.max(1, total)
          const progress = Math.min(66, 59 + Math.floor((processed / Math.max(1, total)) * 7))
          const substageIndex = ratio < 0.34 ? 1 : ratio < 0.67 ? 2 : 3
          const substageLabel =
            substageIndex === 1
              ? 'Reviewing borderline conversations'
              : substageIndex === 2
                ? 'Checking possible tool and system noise'
                : 'Keeping real work conversations'
          const substageDisplay = hatDiscoverySubstageDisplay(substageLabel)
          await setStage(
            'adjudicating_suspicious_bundles',
            6,
            progress,
            {
              suspicious_bundle_processed: processed,
              suspicious_bundle_total: total,
              substage_label: substageLabel,
              substage_key: substageDisplay.key,
              substage_params: substageDisplay.params,
              substage_index: substageIndex,
              substage_total: 3,
              substage_progress_percent: clamp(
                Math.round((ratio - (substageIndex - 1) / 3) * 300),
                0,
                100
              ),
            },
            {
              stage: 'adjudicating_suspicious_bundles',
              used: usedTokens,
              model: runtimeAuth?.model || null,
              providerName: runtimeAuth?.providerName || null,
              calls,
            }
          )
        },
      })
      registerStageBudgetUsage({
        stage: 'adjudicating_suspicious_bundles',
        budgetRequested: step0BudgetRequest,
        budgetUsed: Number((bundleAi as Record<string, unknown>).estimated_tokens_used || 0),
        model:
          typeof (bundleAi as Record<string, unknown>).model === 'string'
            ? String((bundleAi as Record<string, unknown>).model)
            : runtimeAuth?.model || null,
        providerName:
          typeof (bundleAi as Record<string, unknown>).provider_name === 'string'
            ? String((bundleAi as Record<string, unknown>).provider_name)
            : runtimeAuth?.providerName || null,
        calls: Number((bundleAi as Record<string, unknown>).adjudicated_bundle_count || 0),
      })

      const persistedBundles = Array.from(bundles.values())
      const retainedBundles = persistedBundles.filter((bundle) => bundle.retained_for_discovery)
      const excludedBundles = persistedBundles.filter((bundle) => !bundle.retained_for_discovery)

      await setStage('persisting_bundles', 7, 67, {
        retained_bundle_count: retainedBundles.length,
        excluded_bundle_count: excludedBundles.length,
      })

      if (persistedBundles.length > 0) {
        const bundleRows = persistedBundles.map((bundle) => ({
          id: bundle.id,
          run_id: bundle.run_id,
          tenant_id: bundle.tenant_id,
          user_id: bundle.user_id,
          thread_id: bundle.thread_id,
          fallback_group_key: bundle.fallback_group_key,
          unique_counterparties_count: bundle.unique_counterparties_count,
          unique_domains_count: bundle.unique_domains_count,
          avg_message_length: Number(bundle.avg_message_length.toFixed(2)),
          avg_reply_delay:
            bundle.avg_reply_delay === null ? null : Number(bundle.avg_reply_delay.toFixed(2)),
          outbound_partner_score: Number(bundle.outbound_partner_score.toFixed(2)),
          relationship_density_score: Number(bundle.relationship_density_score.toFixed(2)),
          human_counterparty_count: bundle.human_counterparty_count,
          replied_counterparty_count: bundle.replied_counterparty_count,
          recurring_counterparty_score: Number(bundle.recurring_counterparty_score.toFixed(2)),
          co_participant_density: Number(bundle.co_participant_density.toFixed(4)),
          thread_reply_pair_count: bundle.thread_reply_pair_count,
          retention_reasons_json: JSON.stringify(bundle.retention_reasons),
          suspicion_flags_json: JSON.stringify(bundle.suspicion_flags),
          likely_real_work_bundle: bundle.likely_real_work_bundle,
          ai_bundle_adjudication_json: JSON.stringify(bundle.ai_bundle_adjudication_json || {}),
          bundle_type: bundle.bundle_type,
          sender_reputation_score: Number(bundle.sender_reputation_score.toFixed(2)),
          infra_penalty_score: Number(bundle.infra_penalty_score.toFixed(2)),
          automation_ratio: Number(bundle.automation_ratio.toFixed(4)),
          one_way_ratio: Number(bundle.one_way_ratio.toFixed(4)),
          template_similarity_score: Number(bundle.template_similarity_score.toFixed(2)),
          domain_role_class: bundle.domain_role_class,
          sender_role_class: bundle.sender_role_class,
          spam_noise_score: Number(bundle.spam_noise_score.toFixed(2)),
          automation_score: Number(bundle.automation_score.toFixed(2)),
          human_exchange_score: Number(bundle.human_exchange_score.toFixed(2)),
          outbound_strength_score: Number(bundle.outbound_strength_score.toFixed(2)),
          reply_depth_score: Number(bundle.reply_depth_score.toFixed(2)),
          recurrence_score: Number(bundle.recurrence_score.toFixed(2)),
          entity_signal_score: Number(bundle.entity_signal_score.toFixed(2)),
          bundle_relevance_score: Number(bundle.bundle_relevance_score.toFixed(2)),
          retained_for_discovery: bundle.retained_for_discovery,
          exclusion_reasons_json: JSON.stringify(bundle.exclusion_reasons),
          participant_summary_json: JSON.stringify({
            participants: topMapEntries(bundle.participants, 12),
            counterparties: Array.from(bundle.counterparties).slice(0, 30),
            unique_counterparties_count: bundle.unique_counterparties_count,
            replied_counterparty_count: bundle.replied_counterparty_count,
            human_counterparty_count: bundle.human_counterparty_count,
            retention_reasons: bundle.retention_reasons.slice(0, 8),
          }),
          domain_summary_json: JSON.stringify({
            domains: topMapEntries(bundle.domains, 10),
            unique_domains_count: bundle.unique_domains_count,
            anchor_phrases: topMapEntries(bundle.anchor_phrases, 10),
            recurring_counterparty_score: Number(bundle.recurring_counterparty_score.toFixed(2)),
            co_participant_density: Number(bundle.co_participant_density.toFixed(4)),
          }),
          text_summary: this.buildTextSummary(bundle),
          first_relevant_at: bundle.first_relevant_at,
          last_relevant_at: bundle.last_relevant_at,
          created_at: new Date(),
        }))
        await this.insertDiscoveryBundleRows(bundleRows)
      }

      await setStage('clustering', 8, 75)
      const hats = await this.db
        .selectFrom('hats')
        .select(['id', 'name', 'description'])
        .where('tenant_id', '=', input.tenantId)
        .where('is_system', '=', false)
        .execute()

      const discovery = this.discoverCandidates({
        runId,
        tenantId: input.tenantId,
        userId: input.userId,
        retainedBundles,
        noiseProfile: userNoiseProfile,
        knownHats: hats.map((hat) => ({
          id: hat.id,
          name: hat.name,
          aliases: this.expandHatAliases(hat.name),
        })),
      })
      let candidates = discovery.candidates

      const dominantRunLanguage = dominantLanguage(
        retainedBundles
          .slice(0, 120)
          .map((bundle) =>
            detectLanguage(
              `${bundle.sample_subjects.join(' ')} ${bundle.sample_snippets.join(' ')}`
            )
          )
      )

      await setStage('ai_refinement', 9, 86, { candidate_count_pre_refine: candidates.length })
      const step1BudgetRequest = remainingTokenBudget
      const ai = await this.adjudicateCandidatesWithAi({
        tenantId: input.tenantId,
        userId: input.userId,
        aiMode: input.ai_mode,
        runtimeAuth,
        tokenBudget: step1BudgetRequest,
        mailScanCoverage,
        candidates,
        languageHint: dominantRunLanguage,
        onProgress: async ({ processed, total, usedTokens, calls }) => {
          const ratio = processed / Math.max(1, total)
          const progress = Math.min(93, 86 + Math.floor((processed / Math.max(1, total)) * 7))
          const substageIndex = ratio < 0.34 ? 1 : ratio < 0.67 ? 2 : 3
          const substageLabel =
            substageIndex === 1
              ? 'Refining suggested hat names'
              : substageIndex === 2
                ? 'Checking organizational ownership'
                : 'Improving ambiguous candidates'
          const substageDisplay = hatDiscoverySubstageDisplay(substageLabel)
          await setStage(
            'ai_refinement',
            9,
            progress,
            {
              suspicious_candidate_processed: processed,
              suspicious_candidate_total: total,
              substage_label: substageLabel,
              substage_key: substageDisplay.key,
              substage_params: substageDisplay.params,
              substage_index: substageIndex,
              substage_total: 3,
              substage_progress_percent: clamp(
                Math.round((ratio - (substageIndex - 1) / 3) * 300),
                0,
                100
              ),
            },
            {
              stage: 'ai_refinement',
              used: usedTokens,
              model: runtimeAuth?.model || null,
              providerName: runtimeAuth?.providerName || null,
              calls,
            }
          )
        },
      })
      registerStageBudgetUsage({
        stage: 'ai_refinement',
        budgetRequested: step1BudgetRequest,
        budgetUsed: Number((ai as Record<string, unknown>).estimated_tokens_used || 0),
        model:
          typeof (ai as Record<string, unknown>).model === 'string'
            ? String((ai as Record<string, unknown>).model)
            : runtimeAuth?.model || null,
        providerName:
          typeof (ai as Record<string, unknown>).provider_name === 'string'
            ? String((ai as Record<string, unknown>).provider_name)
            : runtimeAuth?.providerName || null,
        calls: Number((ai as Record<string, unknown>).adjudicated_candidates || 0),
      })
      candidates = ai.candidates.map((candidate) => {
        const resolved = this.resolveCandidateVisibleName(candidate)
        if (
          resolved.name &&
          !this.isGenericName(resolved.name) &&
          this.isGenericName(candidate.proposed_name)
        ) {
          candidate.proposed_name = resolved.name
          candidate.naming_source =
            candidate.naming_source === 'fallback'
              ? `resolved_${resolved.source}`
              : candidate.naming_source
          candidate.genericity_warning = false
          if (candidate.name_quality === 'weak') candidate.name_quality = 'good'
        }
        candidate.ai_owner_extraction_json = {
          ...(candidate.ai_owner_extraction_json || {}),
          resolved_name: resolved.name,
          resolved_name_source: resolved.source,
        }
        return candidate
      })
      const aiMeta: Record<string, unknown> = { ...ai }
      delete aiMeta.candidates
      candidates = candidates.sort((a, b) => {
        if (b.candidate_quality_score !== a.candidate_quality_score) {
          return b.candidate_quality_score - a.candidate_quality_score
        }
        return b.communication_community_score - a.communication_community_score
      })

      const overflowCount = Math.max(0, candidates.length - 12)
      if (overflowCount > 0) candidates = candidates.slice(0, 12)

      await setStage('persisting_candidates', 10, 94, { candidate_count: candidates.length })
      if (candidates.length > 0) {
        const candidateRows = candidates.map((candidate) => ({
          ...(this.resolveCandidateVisibleName(candidate)
            ? {
                display_name: this.resolveCandidateVisibleName(candidate).name,
                name_source: this.resolveCandidateVisibleName(candidate).source,
                rename_reason: this.resolveCandidateVisibleName(candidate).reason,
              }
            : {}),
          id: candidate.id,
          run_id: candidate.run_id,
          tenant_id: candidate.tenant_id,
          user_id: candidate.user_id,
          proposed_name: candidate.proposed_name,
          confidence_band: candidate.confidence_band,
          bundle_count: candidate.bundle_count,
          bundle_share: Number(candidate.bundle_share.toFixed(5)),
          key_entities_json: JSON.stringify(candidate.key_entities_json),
          key_counterparties_json: JSON.stringify(candidate.key_counterparties_json),
          key_anchor_phrases_json: JSON.stringify(candidate.key_anchor_phrases_json),
          rationale: candidate.rationale,
          ambiguity_notes_json: JSON.stringify(candidate.ambiguity_notes_json),
          candidate_quality_score: Number(candidate.candidate_quality_score.toFixed(2)),
          relationship_coherence_score: Number(candidate.relationship_coherence_score.toFixed(2)),
          anchor_stability_score: Number(candidate.anchor_stability_score.toFixed(2)),
          temporal_coherence_score: Number(candidate.temporal_coherence_score.toFixed(2)),
          automation_contamination_score: Number(
            candidate.automation_contamination_score.toFixed(2)
          ),
          existing_hat_alignment_score: Number(candidate.existing_hat_alignment_score.toFixed(2)),
          ambiguity_level: candidate.ambiguity_level,
          name_quality: candidate.name_quality,
          naming_source: candidate.naming_source,
          genericity_warning: candidate.genericity_warning,
          overlapping_existing_hat_ids_json: JSON.stringify(
            candidate.overlapping_existing_hat_ids_json
          ),
          residual_reason_json: JSON.stringify(candidate.residual_reason_json),
          residual_flag: candidate.residual_flag,
          communication_community_score: Number(candidate.communication_community_score.toFixed(2)),
          seed_type: candidate.seed_type,
          primary_support_view: candidate.primary_support_view,
          dominant_domain_ratio: Number(candidate.dominant_domain_ratio.toFixed(4)),
          dominant_counterparty_ratio: Number(candidate.dominant_counterparty_ratio.toFixed(4)),
          outbound_continuity_score: Number(candidate.outbound_continuity_score.toFixed(2)),
          graph_node_count: candidate.graph_node_count,
          graph_edge_count_proxy: Number(candidate.graph_edge_count_proxy.toFixed(4)),
          organizational_owner_candidate: candidate.organizational_owner_candidate,
          organizational_owner_confidence: Number(
            candidate.organizational_owner_confidence.toFixed(2)
          ),
          suspicion_class: candidate.suspicion_class,
          shared_counterparty_overlap_score: Number(
            candidate.shared_counterparty_overlap_score.toFixed(2)
          ),
          multi_hat_support_notes_json: JSON.stringify(candidate.multi_hat_support_notes_json),
          ai_candidate_adjudication_json: JSON.stringify(
            candidate.ai_candidate_adjudication_json || {}
          ),
          ai_owner_extraction_json: JSON.stringify(candidate.ai_owner_extraction_json || {}),
          suppression_notes_json: JSON.stringify(candidate.suppression_notes_json),
          contamination_notes_json: JSON.stringify(candidate.contamination_notes_json),
          status: 'proposed',
          applied_mode: null,
          applied_hat_id: null,
          applied_by: null,
          applied_at: null,
          apply_notes_json: sql`'{}'::jsonb` as any,
          created_at: new Date(),
          updated_at: new Date(),
        }))
        await this.insertDiscoveryCandidateRows(candidateRows)
      }

      const exclusionReasonCounts = new Map<string, number>()
      const retentionReasonCounts = new Map<string, number>()
      const retainedByType = new Map<string, number>()
      const excludedByType = new Map<string, number>()
      for (const bundle of excludedBundles) {
        excludedByType.set(bundle.bundle_type, (excludedByType.get(bundle.bundle_type) ?? 0) + 1)
        for (const reason of bundle.exclusion_reasons) {
          exclusionReasonCounts.set(reason, (exclusionReasonCounts.get(reason) ?? 0) + 1)
        }
      }
      for (const bundle of retainedBundles) {
        retainedByType.set(bundle.bundle_type, (retainedByType.get(bundle.bundle_type) ?? 0) + 1)
        for (const reason of bundle.retention_reasons) {
          retentionReasonCounts.set(reason, (retentionReasonCounts.get(reason) ?? 0) + 1)
        }
      }

      const confidenceDistribution = {
        high: candidates.filter((candidate) => candidate.confidence_band === 'high').length,
        medium: candidates.filter((candidate) => candidate.confidence_band === 'medium').length,
        low: candidates.filter((candidate) => candidate.confidence_band === 'low').length,
      }
      const avgCandidateQuality =
        candidates.length > 0
          ? candidates.reduce((sum, candidate) => sum + candidate.candidate_quality_score, 0) /
            candidates.length
          : 0
      const ownerSourceCounts = new Map<string, number>()
      for (const candidate of candidates) {
        const source = candidate.naming_source.startsWith('owner_')
          ? candidate.naming_source.replace(/^owner_/, '')
          : candidate.organizational_owner_candidate
            ? 'inferred_non_owner_name'
            : 'none'
        ownerSourceCounts.set(source, (ownerSourceCounts.get(source) ?? 0) + 1)
      }
      const avgDominantDomainRatio =
        candidates.length > 0
          ? candidates.reduce((sum, candidate) => sum + candidate.dominant_domain_ratio, 0) /
            candidates.length
          : 0
      const avgDominantCounterpartyRatio =
        candidates.length > 0
          ? candidates.reduce((sum, candidate) => sum + candidate.dominant_counterparty_ratio, 0) /
            candidates.length
          : 0
      const avgCommunityPurity =
        candidates.length > 0
          ? candidates.reduce(
              (sum, candidate) =>
                sum +
                clamp(
                  100 -
                    candidate.automation_contamination_score * 0.55 -
                    candidate.dominant_domain_ratio * 32 -
                    candidate.dominant_counterparty_ratio * 28,
                  0,
                  100
                ),
              0
            ) / candidates.length
          : 0

      const completedDisplay = hatDiscoveryStageDisplay('completed')
      const finalDiagnostics: Record<string, unknown> = {
        ...diagnostics,
        stage: 'completed',
        stage_label: 'Finished',
        stage_key: completedDisplay.key,
        stage_params: completedDisplay.params,
        substage_label: null,
        substage_key: null,
        substage_params: {},
        stage_index: 10,
        stage_total: 10,
        progress_percent: 100,
        estimated_remaining_seconds: 0,
        finished_at: new Date().toISOString(),
        raw_message_count: rawMessageCount,
        messages_scanned: rawMessageCount,
        mail_scan_coverage: mailScanCoverage,
        raw_thread_count: rawThreadCount,
        retained_bundle_count: retainedBundles.length,
        excluded_bundle_count: excludedBundles.length,
        top_exclusion_reasons: topMapEntries(exclusionReasonCounts, 10),
        top_retained_reasons: topMapEntries(retentionReasonCounts, 10),
        retained_bundle_count_by_type: Object.fromEntries(retainedByType.entries()),
        excluded_bundle_count_by_type: Object.fromEntries(excludedByType.entries()),
        sender_reputation_summary: this.buildSenderReputationSummary(senderReputationMap),
        suppression_counts: {
          infra_or_tool: persistedBundles.filter(
            (bundle) =>
              bundle.domain_role_class === 'infrastructure' ||
              bundle.domain_role_class === 'service_tool' ||
              bundle.sender_role_class === 'infrastructure' ||
              bundle.sender_role_class === 'service_tool'
          ).length,
          payment: persistedBundles.filter(
            (bundle) =>
              bundle.domain_role_class === 'payment' || bundle.sender_role_class === 'payment'
          ).length,
          marketing: persistedBundles.filter(
            (bundle) =>
              bundle.bundle_type === 'marketing_bulk' ||
              bundle.domain_role_class === 'marketing' ||
              bundle.sender_role_class === 'marketing'
          ).length,
          suspicious_bundles: persistedBundles.filter((bundle) => bundle.suspicion_flags.length > 0)
            .length,
        },
        candidate_count: candidates.length,
        candidates_generated: candidates.length,
        confidence_distribution: confidenceDistribution,
        avg_candidate_quality_score: Number(avgCandidateQuality.toFixed(2)),
        owner_extraction_source_breakdown: Object.fromEntries(ownerSourceCounts.entries()),
        naming_rejection_count: Number(
          (discovery.diagnostics as Record<string, unknown>).naming_rejection_count || 0
        ),
        domain_dominance_suppression_count: Number(
          (discovery.diagnostics as Record<string, unknown>).domain_dominance_suppression_count || 0
        ),
        mega_cluster_split_count: Number(
          (discovery.diagnostics as Record<string, unknown>).mega_cluster_split_count || 0
        ),
        candidate_purity_metrics: {
          avg_community_purity_score: Number(avgCommunityPurity.toFixed(2)),
          avg_dominant_domain_ratio: Number(avgDominantDomainRatio.toFixed(4)),
          avg_dominant_counterparty_ratio: Number(avgDominantCounterpartyRatio.toFixed(4)),
        },
        discovery_failure_signal: candidates.length > 12,
        discovery_candidate_overflow: overflowCount,
        community_graph: discovery.diagnostics,
        step0_ai_adjudication: bundleAi,
        ai: aiMeta,
        token_usage: {
          configured_budget: normalizedTokenBudget,
          used_total: normalizedTokenBudget - remainingTokenBudget,
          remaining: remainingTokenBudget,
          stage_breakdown: stageBudgetUsage,
        },
        ai_token_usage: {
          configured_budget: normalizedTokenBudget,
          used_total: normalizedTokenBudget - remainingTokenBudget,
          remaining: remainingTokenBudget,
          stage_breakdown: stageBudgetUsage,
        },
      }

      let status: 'success' | 'partial' = candidates.length > 0 ? 'success' : 'partial'
      if (overflowCount > 0) status = 'partial'
      if (retainedBundles.length === 0) status = 'partial'

      await this.updateRunState({
        runId,
        tenantId: input.tenantId,
        status,
        diagnostics: finalDiagnostics,
        rawMessageCount,
        rawThreadCount,
        retainedBundleCount: retainedBundles.length,
        excludedBundleCount: excludedBundles.length,
        finished: true,
      })
    } catch (error) {
      const failedDisplay = hatDiscoveryStageDisplay('failed')
      const failedDiagnostics: Record<string, unknown> = {
        ...diagnostics,
        stage: 'failed',
        stage_label: 'Failed',
        stage_key: failedDisplay.key,
        stage_params: failedDisplay.params,
        stage_index: 10,
        stage_total: 10,
        progress_percent: 100,
        error: error instanceof Error ? error.message : String(error),
        finished_at: new Date().toISOString(),
        token_usage: diagnostics.token_usage,
      }
      await this.updateRunState({
        runId,
        tenantId: input.tenantId,
        status: 'failed',
        diagnostics: failedDiagnostics,
        finished: true,
      })
    }
  }

  private async updateRunState(input: {
    runId: string
    tenantId: string
    status: 'queued' | 'running' | 'success' | 'partial' | 'failed'
    diagnostics: Record<string, unknown>
    rawMessageCount?: number
    rawThreadCount?: number
    retainedBundleCount?: number
    excludedBundleCount?: number
    finished?: boolean
  }): Promise<void> {
    const patch: Record<string, unknown> = {
      status: input.status,
      diagnostics_json: input.diagnostics as any,
      updated_at: new Date(),
    }
    if (typeof input.rawMessageCount === 'number') patch.raw_message_count = input.rawMessageCount
    if (typeof input.rawThreadCount === 'number') patch.raw_thread_count = input.rawThreadCount
    if (typeof input.retainedBundleCount === 'number')
      patch.retained_bundle_count = input.retainedBundleCount
    if (typeof input.excludedBundleCount === 'number')
      patch.excluded_bundle_count = input.excludedBundleCount
    if (input.finished) patch.finished_at = new Date()

    await this.db
      .updateTable('hat_discovery_run')
      .set(patch as any)
      .where('id', '=', input.runId)
      .where('tenant_id', '=', input.tenantId)
      .execute()
  }

  private async insertDiscoveryBundleRows(rows: Array<Record<string, unknown>>): Promise<void> {
    // Keep insert chunks small to avoid large bind payload edge-cases in pg wire protocol.
    const CHUNK_SIZE = 25
    for (let i = 0; i < rows.length; i += CHUNK_SIZE) {
      await this.db
        .insertInto('hat_discovery_bundle')
        .values(rows.slice(i, i + CHUNK_SIZE) as any)
        .execute()
    }
  }

  private async insertDiscoveryCandidateRows(rows: Array<Record<string, unknown>>): Promise<void> {
    // Candidate rows are smaller, but keep chunks bounded for stability under load.
    const CHUNK_SIZE = 50
    for (let i = 0; i < rows.length; i += CHUNK_SIZE) {
      await this.db
        .insertInto('hat_discovery_candidate')
        .values(rows.slice(i, i + CHUNK_SIZE) as any)
        .execute()
    }
  }

  async getRun(tenantId: string, userId: string, runId: string) {
    await this.reconcileInterruptedRuns()
    return this.db
      .selectFrom('hat_discovery_run')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', userId)
      .where('id', '=', runId)
      .executeTakeFirst()
  }

  async listRuns(input: { tenantId: string; userId: string; limit: number }) {
    await this.reconcileInterruptedRuns()
    return this.db
      .selectFrom('hat_discovery_run')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .orderBy('created_at', 'desc')
      .limit(clamp(input.limit, 1, 50))
      .execute()
  }

  async listRunCandidates(input: {
    tenantId: string
    userId: string
    runId: string
    limit: number
    offset: number
    minConfidence: number | null
    status: string | null
  }) {
    let query = this.db
      .selectFrom('hat_discovery_candidate')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('run_id', '=', input.runId)

    if (input.status) {
      if (input.status === 'proposed') {
        query = query.where((eb) =>
          eb.or([eb('status', 'is', null), eb('status', '=', 'proposed')])
        )
      } else if (input.status === 'applied') {
        query = query.where((eb) =>
          eb.or([
            eb('status', '=', 'applied'),
            eb('status', '=', 'applied_existing'),
            eb('status', '=', 'applied_new'),
            eb('status', '=', 'applied_private'),
          ])
        )
      } else if (input.status === 'rejected') {
        query = query.where('status', '=', 'rejected')
      }
    }

    if (typeof input.minConfidence === 'number' && Number.isFinite(input.minConfidence)) {
      if (input.minConfidence >= 80) {
        query = query.where('confidence_band', '=', 'high')
      } else if (input.minConfidence >= 55) {
        query = query.where('confidence_band', 'in', ['high', 'medium'])
      }
    }

    return query
      .orderBy('candidate_quality_score', 'desc')
      .orderBy('communication_community_score', 'desc')
      .orderBy('organizational_owner_confidence', 'desc')
      .orderBy('bundle_share', 'desc')
      .orderBy('bundle_count', 'desc')
      .limit(clamp(input.limit, 1, 100))
      .offset(Math.max(0, input.offset || 0))
      .execute()
  }

  async listSuggestionsForHat(input: {
    tenantId: string
    userId: string
    hatId: string
    status: string | null
    limit: number
  }) {
    const hat = await this.db
      .selectFrom('hats')
      .select(['id', 'name'])
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.hatId)
      .executeTakeFirst()
    if (!hat) return []

    return this.db
      .selectFrom('hat_discovery_candidate as c')
      .innerJoin('hat_discovery_run as r', 'r.id', 'c.run_id')
      .selectAll('c')
      .where('c.tenant_id', '=', input.tenantId)
      .where('c.user_id', '=', input.userId)
      .where(sql<boolean>`LOWER(c.proposed_name) = LOWER(${hat.name})`)
      .where('r.status', 'in', ['success', 'partial'])
      .orderBy('c.updated_at', 'desc')
      .limit(clamp(input.limit, 1, 100))
      .execute()
  }

  private async ensureUniqueHatName(tenantId: string, preferredName: string): Promise<string> {
    const base = preferredName.trim().slice(0, 100) || 'Untitled Hat'
    const exact = await this.db
      .selectFrom('hats')
      .select(['id'])
      .where('tenant_id', '=', tenantId)
      .where(sql<boolean>`LOWER(name) = LOWER(${base})`)
      .executeTakeFirst()
    if (!exact) return base

    for (let idx = 2; idx <= 1000; idx += 1) {
      const suffix = ` (${idx})`
      const candidateName = `${base.slice(0, Math.max(1, 100 - suffix.length))}${suffix}`
      const exists = await this.db
        .selectFrom('hats')
        .select(['id'])
        .where('tenant_id', '=', tenantId)
        .where(sql<boolean>`LOWER(name) = LOWER(${candidateName})`)
        .executeTakeFirst()
      if (!exists) return candidateName
    }
    return `${base.slice(0, 92)} (${crypto.randomUUID().slice(0, 6)})`
  }

  private async loadUserNoiseProfile(
    userId: string,
    ownEmails: Set<string>
  ): Promise<UserNoiseProfile> {
    const supabase = getSupabaseServiceClient()
    const { data } = await supabase
      .from('user_profiles')
      .select('display_name, first_name, last_name, default_signature_template')
      .eq('user_id', userId)
      .maybeSingle()
    return buildUserNoiseProfile({
      displayName: data?.display_name ?? null,
      firstName: data?.first_name ?? null,
      lastName: data?.last_name ?? null,
      signatureTemplate: data?.default_signature_template ?? null,
      ownEmails,
    })
  }

  private async loadThreadIntelligence(
    tenantId: string,
    threadIds: string[]
  ): Promise<Map<string, ThreadIntelligence>> {
    const result = new Map<string, ThreadIntelligence>()
    if (threadIds.length === 0) return result

    const threadRows = await this.db
      .selectFrom('email_thread')
      .select(['id', 'ai_summary'])
      .where('tenant_id', '=', tenantId)
      .where('id', 'in', threadIds)
      .execute()

    for (const row of threadRows) {
      result.set(row.id, {
        thread_summary: row.ai_summary || null,
        cohort_topics: [],
        workstream_titles: [],
        workstream_purposes: [],
        cohort_relationship_strength: null,
        cohort_business_stage: null,
        workstream_stage: null,
        workstream_stage_confidence: null,
        workstream_active_state: null,
      })
    }

    const threadIdSql = sql.join(threadIds.map((id) => sql`${id}`))

    const cohortRows = await this.db
      .selectFrom('communication_cohort')
      .select(['thread_ids', 'dominant_topics', 'relationship_strength', 'dominant_business_stage'])
      .where('tenant_id', '=', tenantId)
      .where(
        sql<boolean>`EXISTS (
          SELECT 1
          FROM jsonb_array_elements_text(communication_cohort.thread_ids) AS tid
          WHERE tid IN (${threadIdSql})
        )`
      )
      .execute()

    for (const row of cohortRows) {
      const topics = Array.isArray(row.dominant_topics)
        ? row.dominant_topics.map((value) => String(value)).filter(Boolean)
        : []
      const ids = Array.isArray(row.thread_ids) ? row.thread_ids.map(String) : []
      for (const threadId of ids) {
        if (!result.has(threadId)) continue
        const current = result.get(threadId)!
        current.cohort_topics = Array.from(new Set([...current.cohort_topics, ...topics])).slice(
          0,
          6
        )
        current.cohort_relationship_strength = Math.max(
          Number(current.cohort_relationship_strength || 0),
          Number(row.relationship_strength || 0)
        )
        if (!current.cohort_business_stage && typeof row.dominant_business_stage === 'string') {
          current.cohort_business_stage = row.dominant_business_stage
        }
      }
    }

    const workstreamRows = await this.db
      .selectFrom('communication_workstream')
      .select([
        'thread_ids',
        'title',
        'purpose_label',
        'business_stage',
        'stage_confidence',
        'active_state',
      ])
      .where('tenant_id', '=', tenantId)
      .where(
        sql<boolean>`EXISTS (
          SELECT 1
          FROM jsonb_array_elements_text(communication_workstream.thread_ids) AS tid
          WHERE tid IN (${threadIdSql})
        )`
      )
      .execute()

    for (const row of workstreamRows) {
      const ids = Array.isArray(row.thread_ids) ? row.thread_ids.map(String) : []
      for (const threadId of ids) {
        if (!result.has(threadId)) continue
        const current = result.get(threadId)!
        if (row.title && row.title.trim().length > 0) {
          current.workstream_titles = Array.from(
            new Set([...current.workstream_titles, row.title.trim()])
          ).slice(0, 6)
        }
        if (row.purpose_label && row.purpose_label.trim().length > 0) {
          current.workstream_purposes = Array.from(
            new Set([...current.workstream_purposes, row.purpose_label.trim()])
          ).slice(0, 6)
        }
        if (!current.workstream_stage && typeof row.business_stage === 'string') {
          current.workstream_stage = row.business_stage
        }
        current.workstream_stage_confidence = Math.max(
          Number(current.workstream_stage_confidence || 0),
          Number(row.stage_confidence || 0)
        )
        if (!current.workstream_active_state && typeof row.active_state === 'string') {
          current.workstream_active_state = row.active_state
        }
      }
    }

    return result
  }

  private parseEntryList(value: unknown, limit = 8): Array<{ value: string; count: number }> {
    if (!Array.isArray(value)) return []
    return value
      .map((entry) => {
        const row = asRecord(entry)
        const label =
          typeof row.value === 'string'
            ? row.value.trim()
            : typeof row.label === 'string'
              ? row.label.trim()
              : ''
        const count = Number(row.count || 0)
        return {
          value: label,
          count: Number.isFinite(count) ? count : 0,
        }
      })
      .filter((entry) => entry.value.length > 0)
      .slice(0, limit)
  }

  private resolveCandidateVisibleName(candidate: {
    proposed_name?: string | null
    organizational_owner_candidate?: string | null
    key_entities_json?: unknown
  }): { name: string; source: string; reason: string | null } {
    const proposed =
      typeof candidate.proposed_name === 'string' ? candidate.proposed_name.trim() : ''
    const owner =
      typeof candidate.organizational_owner_candidate === 'string'
        ? candidate.organizational_owner_candidate.trim()
        : ''
    if (proposed && !this.isGenericName(proposed)) {
      return { name: proposed, source: 'proposed_name', reason: null }
    }
    if (owner && !this.isGenericName(owner)) {
      return {
        name: owner,
        source: 'organizational_owner_candidate',
        reason: 'Used resolved owner instead of generic fallback name.',
      }
    }
    const entity = this.parseEntryList(candidate.key_entities_json, 4).find(
      (entry) => !this.isGenericName(entry.value)
    )
    if (entity) {
      return {
        name: entity.value,
        source: 'entity_fallback',
        reason: 'Used strongest non-generic entity because generated name stayed generic.',
      }
    }
    return { name: proposed || owner || 'Work Context', source: 'fallback', reason: null }
  }

  private deriveInitiativeHintsFromCandidate(candidate: {
    key_entities_json?: unknown
    key_anchor_phrases_json?: unknown
    ai_candidate_adjudication_json?: unknown
  }): Array<{ label: string; source: 'anchor' | 'entity' | 'ai'; rationale: string }> {
    const hints: Array<{ label: string; source: 'anchor' | 'entity' | 'ai'; rationale: string }> =
      []
    const aiMeta = asRecord(candidate.ai_candidate_adjudication_json)
    const aiHints = Array.isArray(aiMeta.initiative_hints) ? aiMeta.initiative_hints : []
    for (const value of aiHints) {
      if (typeof value !== 'string' || value.trim().length === 0) continue
      hints.push({
        label: value.trim().slice(0, 120),
        source: 'ai',
        rationale: 'AI flagged this as a likely reusable workstream hint.',
      })
      if (hints.length >= 4) return hints
    }
    for (const entry of this.parseEntryList(candidate.key_anchor_phrases_json, 6)) {
      if (this.isGenericName(entry.value) || isWeakSingleTokenLabel(entry.value)) continue
      hints.push({
        label: entry.value,
        source: 'anchor',
        rationale: 'Recurring anchor phrase retained from accepted onboarding candidate.',
      })
      if (hints.length >= 4) return hints
    }
    for (const entry of this.parseEntryList(candidate.key_entities_json, 6)) {
      if (this.isGenericName(entry.value) || isWeakSingleTokenLabel(entry.value)) continue
      hints.push({
        label: entry.value,
        source: 'entity',
        rationale: 'Recurring entity retained as a possible initiative or workstream hint.',
      })
      if (hints.length >= 4) return hints
    }
    return hints
  }

  private deriveFilterProfileFromCandidate(input: {
    candidate: Record<string, any>
    run: { window_mode: SuggestionWindow; account_scope: AccountScope }
  }): FilterProfile {
    const counterparties = this.parseEntryList(input.candidate.key_counterparties_json, 8).map(
      (entry) => entry.value
    )
    const anchors = this.parseEntryList(input.candidate.key_anchor_phrases_json, 6)
      .map((entry) => entry.value)
      .filter((value) => !this.isGenericName(value))
    const entities = this.parseEntryList(input.candidate.key_entities_json, 6)
      .map((entry) => entry.value)
      .filter((value) => !this.isGenericName(value))
    const visibleName = this.resolveCandidateVisibleName(input.candidate).name
    return normalizeFilterProfile(
      {
        window_default: input.run.window_mode,
        account_scope_default: input.run.account_scope,
        sender_include: counterparties.slice(0, 8),
        subject_include: Array.from(new Set([visibleName, ...anchors])).slice(0, 8),
        content_include: Array.from(new Set([...entities, ...anchors])).slice(0, 8),
      },
      buildDefaultFilterProfile({
        window: input.run.window_mode,
        accountScope: input.run.account_scope,
      })
    )
  }

  private async latestHatMetaJson(
    tenantId: string,
    hatId: string,
    key: string
  ): Promise<Record<string, unknown> | null> {
    const row = await this.db
      .selectFrom('hat_meta')
      .select(['value_json'])
      .where('tenant_id', '=', tenantId)
      .where('hat_id', '=', hatId)
      .where('key', '=', key)
      .orderBy('created_at', 'desc')
      .executeTakeFirst()
    if (!row) return null
    return asRecord(row.value_json)
  }

  private async persistHatOnboardingMemory(input: {
    tenantId: string
    userId: string
    hatId: string
    targetHatName: string
    runId: string
    candidate: Record<string, any>
    filterProfile: FilterProfile
    mode: SuggestionApplyMode
  }): Promise<Record<string, unknown>> {
    const prior =
      (await this.latestHatMetaJson(input.tenantId, input.hatId, 'onboarding.memory.v1')) ?? {}
    const visibleName = this.resolveCandidateVisibleName(input.candidate).name
    const entities = this.parseEntryList(input.candidate.key_entities_json, 8).map(
      (entry) => entry.value
    )
    const counterparties = this.parseEntryList(input.candidate.key_counterparties_json, 8).map(
      (entry) => entry.value
    )
    const anchors = this.parseEntryList(input.candidate.key_anchor_phrases_json, 8).map(
      (entry) => entry.value
    )
    const initiativeHints = this.deriveInitiativeHintsFromCandidate(input.candidate)
    const dedupe = (values: string[]) => Array.from(new Set(values.filter(Boolean))).slice(0, 20)
    const priorSignals = asRecord(prior.accepted_signals)
    const summary = {
      version: 1,
      target_hat_id: input.hatId,
      target_hat_name: input.targetHatName,
      target_mode: input.mode,
      source_run_ids: dedupe([
        ...(Array.isArray(prior.source_run_ids) ? prior.source_run_ids.map(String) : []),
        input.runId,
      ]),
      source_candidate_ids: dedupe([
        ...(Array.isArray(prior.source_candidate_ids)
          ? prior.source_candidate_ids.map(String)
          : []),
        String(input.candidate.id || ''),
      ]),
      applied_candidate_count: Math.max(1, Number(prior.applied_candidate_count || 0) + 1),
      updated_at: new Date().toISOString(),
      accepted_signals: {
        organizations: dedupe([
          ...(Array.isArray(priorSignals.organizations)
            ? priorSignals.organizations.map(String)
            : []),
          visibleName,
          typeof input.candidate.organizational_owner_candidate === 'string'
            ? input.candidate.organizational_owner_candidate
            : '',
        ]),
        entities: dedupe([
          ...(Array.isArray(priorSignals.entities) ? priorSignals.entities.map(String) : []),
          ...entities,
        ]),
        counterparties: dedupe([
          ...(Array.isArray(priorSignals.counterparties)
            ? priorSignals.counterparties.map(String)
            : []),
          ...counterparties,
        ]),
        anchor_phrases: dedupe([
          ...(Array.isArray(priorSignals.anchor_phrases)
            ? priorSignals.anchor_phrases.map(String)
            : []),
          ...anchors,
        ]),
      },
      initiative_hints: (() => {
        const priorHints = Array.isArray(prior.initiative_hints) ? prior.initiative_hints : []
        const merged = [...priorHints, ...initiativeHints].filter(
          (value, index, list) =>
            index ===
            list.findIndex(
              (row) =>
                asRecord(row).label &&
                String(asRecord(row).label).toLowerCase() ===
                  String(asRecord(value).label || '').toLowerCase()
            )
        )
        return merged.slice(0, 8)
      })(),
      reuse_summary: {
        future_mailbox_prefilters_active: true,
        explanation:
          'Accepted onboarding signals are reused as future mailbox defaults for this hat.',
      },
    }

    await this.db
      .insertInto('hat_meta')
      .values({
        id: crypto.randomUUID(),
        tenant_id: input.tenantId,
        hat_id: input.hatId,
        key: 'onboarding.memory.v1',
        value_json: summary as any,
        source: 'ai',
        proposal_id: null,
        created_at: new Date(),
      })
      .execute()

    return { ...summary, effective_filter_profile: input.filterProfile }
  }

  async applyCandidate(input: ApplyCandidateInput) {
    const normalizedInput = input
    const candidate = await this.db
      .selectFrom('hat_discovery_candidate')
      .selectAll()
      .where('tenant_id', '=', normalizedInput.tenantId)
      .where('user_id', '=', normalizedInput.userId)
      .where('id', '=', normalizedInput.candidateId)
      .executeTakeFirst()

    if (!candidate) {
      throw new Error('Suggestion candidate not found')
    }

    const run = await this.db
      .selectFrom('hat_discovery_run')
      .select(['id', 'window_mode', 'account_scope'])
      .where('tenant_id', '=', normalizedInput.tenantId)
      .where('user_id', '=', normalizedInput.userId)
      .where('id', '=', candidate.run_id)
      .executeTakeFirst()
    if (!run) {
      throw new Error('Suggestion run not found for candidate')
    }

    const mode = normalizedInput.target_mode
    if (mode !== 'existing' && mode !== 'new' && mode !== 'private') {
      throw new Error('Invalid target mode')
    }

    let targetHatId: string
    let targetHatName: string

    if (mode === 'existing') {
      const existingHatId = normalizedInput.existing_hat_id || null
      if (!existingHatId) {
        throw new Error('existing_hat_id is required for target_mode=existing')
      }
      const existing = await this.db
        .selectFrom('hats')
        .select(['id'])
        .where('tenant_id', '=', normalizedInput.tenantId)
        .where('id', '=', existingHatId)
        .executeTakeFirst()
      if (!existing) {
        throw new Error('Existing hat not found for tenant')
      }
      targetHatId = existing.id
      const targetHat = await this.db
        .selectFrom('hats')
        .select(['name'])
        .where('tenant_id', '=', normalizedInput.tenantId)
        .where('id', '=', existing.id)
        .executeTakeFirstOrThrow()
      targetHatName = targetHat.name
    } else {
      const payload = normalizedInput.new_hat_payload || {}
      const visibleName = this.resolveCandidateVisibleName(candidate).name
      const nameInput =
        typeof payload.name === 'string' && payload.name.trim().length > 0
          ? payload.name.trim()
          : candidate.organizational_owner_candidate ||
            visibleName ||
            candidate.proposed_name ||
            `Work Context ${crypto.randomUUID().slice(0, 4)}`
      const baseName = mode === 'private' ? `Private - ${nameInput}` : nameInput
      const uniqueName = await this.ensureUniqueHatName(normalizedInput.tenantId, baseName)
      const created = await this.db
        .insertInto('hats')
        .values({
          id: crypto.randomUUID(),
          tenant_id: normalizedInput.tenantId,
          name: uniqueName,
          description:
            typeof payload.description === 'string' && payload.description.trim().length > 0
              ? payload.description.trim().slice(0, 1000)
              : mode === 'private'
                ? 'Private onboarding stream hat.'
                : null,
          links: sql`'[]'::jsonb` as any,
          icon:
            typeof payload.icon === 'string' && payload.icon.trim().length > 0
              ? payload.icon.trim().slice(0, 50)
              : mode === 'private'
                ? 'Lock'
                : 'Briefcase',
          color:
            typeof payload.color === 'string' && payload.color.trim().length > 0
              ? payload.color.trim().slice(0, 32)
              : mode === 'private'
                ? 'slate'
                : 'blue',
          sort_order: 0,
          prompt_fragment: null,
          is_default: false,
          is_system: false,
          created_at: new Date(),
          updated_at: new Date(),
        })
        .returning(['id'])
        .executeTakeFirstOrThrow()
      targetHatId = created.id
      targetHatName = uniqueName
    }

    let mergedFilterPatch: Partial<FilterProfile> = this.deriveFilterProfileFromCandidate({
      candidate,
      run,
    })
    if (normalizedInput.filter_profile && typeof normalizedInput.filter_profile === 'object') {
      mergedFilterPatch = {
        ...mergedFilterPatch,
        ...normalizedInput.filter_profile,
      }
    } else if (mode === 'private') {
      mergedFilterPatch = {
        ...mergedFilterPatch,
        window_default: run.window_mode,
        account_scope_default: run.account_scope,
      }
    }
    const effectiveFilterProfile = await this.updateHatFilterProfile({
      tenantId: normalizedInput.tenantId,
      userId: normalizedInput.userId,
      hatId: targetHatId,
      patch: mergedFilterPatch,
    })
    const onboardingMemorySummary = await this.persistHatOnboardingMemory({
      tenantId: normalizedInput.tenantId,
      userId: normalizedInput.userId,
      hatId: targetHatId,
      targetHatName,
      runId: run.id,
      candidate,
      filterProfile: effectiveFilterProfile,
      mode,
    })

    const now = new Date()
    await this.db
      .updateTable('hat_discovery_candidate')
      .set({
        status:
          mode === 'existing'
            ? 'applied_existing'
            : mode === 'private'
              ? 'applied_private'
              : 'applied_new',
        applied_mode: mode,
        applied_hat_id: targetHatId,
        applied_by: normalizedInput.userId,
        applied_at: now,
        apply_notes_json: {
          target_mode: mode,
          requested_at: now.toISOString(),
          target_hat_id: targetHatId,
          target_hat_name: targetHatName,
          effective_filter_profile: effectiveFilterProfile,
          onboarding_memory_summary: onboardingMemorySummary,
        } as any,
        updated_at: now,
      })
      .where('tenant_id', '=', normalizedInput.tenantId)
      .where('user_id', '=', normalizedInput.userId)
      .where('id', '=', normalizedInput.candidateId)
      .executeTakeFirst()

    const updatedCandidate = await this.db
      .selectFrom('hat_discovery_candidate')
      .selectAll()
      .where('tenant_id', '=', normalizedInput.tenantId)
      .where('user_id', '=', normalizedInput.userId)
      .where('id', '=', normalizedInput.candidateId)
      .executeTakeFirst()
    if (!updatedCandidate) {
      throw new Error('Applied candidate could not be loaded')
    }
    return {
      candidate: updatedCandidate,
      target_hat_id: targetHatId,
      filter_profile: effectiveFilterProfile,
    }
  }

  async rejectCandidate(input: RejectCandidateInput) {
    const normalizedInput = input
    const candidate = await this.db
      .selectFrom('hat_discovery_candidate')
      .select(['id'])
      .where('tenant_id', '=', normalizedInput.tenantId)
      .where('user_id', '=', normalizedInput.userId)
      .where('id', '=', normalizedInput.candidateId)
      .executeTakeFirst()
    if (!candidate) {
      throw new Error('Suggestion candidate not found')
    }

    const now = new Date()
    await this.db
      .updateTable('hat_discovery_candidate')
      .set({
        status: 'rejected',
        apply_notes_json: {
          rejected_at: now.toISOString(),
          reason:
            typeof normalizedInput.reason === 'string' && normalizedInput.reason.trim().length > 0
              ? normalizedInput.reason.trim().slice(0, 500)
              : null,
        } as any,
        updated_at: now,
      })
      .where('tenant_id', '=', normalizedInput.tenantId)
      .where('user_id', '=', normalizedInput.userId)
      .where('id', '=', normalizedInput.candidateId)
      .executeTakeFirst()

    const updated = await this.db
      .selectFrom('hat_discovery_candidate')
      .selectAll()
      .where('tenant_id', '=', normalizedInput.tenantId)
      .where('user_id', '=', normalizedInput.userId)
      .where('id', '=', normalizedInput.candidateId)
      .executeTakeFirst()
    return { item: updated || null }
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
      return buildDefaultFilterProfile({ window: '6m', accountScope: 'primary' })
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

  private async resolveMailAccounts(input: {
    tenantId: string
    userId: string
    accountScope: AccountScope
    providerScope: ProviderScope
  }) {
    const accounts = (await this.db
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
      .execute()) as MailAccountRow[]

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
      return { selected: filtered }
    }

    const selected: MailAccountRow[] = []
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

    return { selected }
  }

  private buildBundles(input: {
    runId: string
    tenantId: string
    userId: string
    ownEmails: Set<string>
    noiseProfile: UserNoiseProfile
    rows: MessageRow[]
    threadIntelligence: Map<string, ThreadIntelligence>
  }): Map<string, BundleAccumulator> {
    const bundles = new Map<string, BundleAccumulator>()

    const ensureBundle = (
      bundleKey: string,
      threadId: string | null,
      fallbackKey: string | null
    ) => {
      const existing = bundles.get(bundleKey)
      if (existing) return existing
      const next: BundleAccumulator = {
        id: crypto.randomUUID(),
        run_id: input.runId,
        tenant_id: input.tenantId,
        user_id: input.userId,
        thread_id: threadId,
        fallback_group_key: fallbackKey,
        message_count: 0,
        inbound_count: 0,
        outbound_count: 0,
        first_relevant_at: null,
        last_relevant_at: null,
        participants: new Map<string, number>(),
        domains: new Map<string, number>(),
        counterparties: new Set<string>(),
        anchor_phrases: new Map<string, number>(),
        subject_terms: new Map<string, number>(),
        sender_role_votes: new Map<RoleClass, number>(),
        domain_role_votes: new Map<RoleClass, number>(),
        message_lengths_total: 0,
        message_lengths_count: 0,
        timestamps: [],
        reply_link_count: 0,
        spam_hits: 0,
        automation_hits: 0,
        user_initiated: false,
        user_replied: false,
        sample_subjects: [],
        sample_snippets: [],
        spam_noise_score: 0,
        automation_score: 0,
        human_exchange_score: 0,
        outbound_strength_score: 0,
        reply_depth_score: 0,
        recurrence_score: 0,
        entity_signal_score: 0,
        sender_reputation_score: 0,
        infra_penalty_score: 0,
        bundle_relevance_score: 0,
        automation_ratio: 0,
        one_way_ratio: 0,
        template_similarity_score: 0,
        bundle_type: 'unknown',
        domain_role_class: 'ambiguous',
        sender_role_class: 'ambiguous',
        retained_for_discovery: false,
        exclusion_reasons: [],
        retention_reasons: [],
        unique_counterparties_count: 0,
        unique_domains_count: 0,
        avg_message_length: 0,
        avg_reply_delay: null,
        outbound_partner_score: 0,
        relationship_density_score: 0,
        human_counterparty_count: 0,
        replied_counterparty_count: 0,
        recurring_counterparty_score: 0,
        co_participant_density: 0,
        thread_reply_pair_count: 0,
        suspicion_flags: [],
        likely_real_work_bundle: null,
        ai_bundle_adjudication_json: null,
        communication_labels: new Map<string, number>(),
        communication_context_preview: [],
        communication_support_score: 0,
      }
      const intelligence =
        threadId && input.threadIntelligence.has(threadId)
          ? input.threadIntelligence.get(threadId)!
          : null
      if (intelligence) {
        for (const label of [
          ...intelligence.cohort_topics,
          ...intelligence.workstream_titles,
          ...intelligence.workstream_purposes,
        ]) {
          const normalized = sanitizeKeyword(label).replace(/\s+/g, ' ').trim()
          if (!normalized || isClearlyNoiseAnchorPhrase(normalized, input.noiseProfile)) continue
          next.communication_labels.set(
            normalized,
            (next.communication_labels.get(normalized) ?? 0) + 3
          )
          if (normalized.split(' ').length >= 2) {
            next.anchor_phrases.set(normalized, (next.anchor_phrases.get(normalized) ?? 0) + 2)
          }
        }
        for (const label of [intelligence.cohort_business_stage, intelligence.workstream_stage]) {
          const normalized = sanitizeKeyword(label || '')
            .replace(/\s+/g, ' ')
            .trim()
          if (!normalized) continue
          next.communication_labels.set(
            normalized,
            (next.communication_labels.get(normalized) ?? 0) + 1
          )
        }
        next.communication_support_score = clamp(
          Number(intelligence.cohort_relationship_strength || 0) * 0.24 +
            Number(intelligence.workstream_stage_confidence || 0) * 0.18 +
            (intelligence.workstream_active_state === 'active'
              ? 8
              : intelligence.workstream_active_state === 'dormant'
                ? -4
                : 0),
          0,
          40
        )
        if (intelligence.thread_summary) {
          next.communication_context_preview.push(intelligence.thread_summary.slice(0, 240))
        }
        if (intelligence.workstream_stage) {
          next.communication_context_preview.push(`stage: ${intelligence.workstream_stage}`)
        }
      }
      bundles.set(bundleKey, next)
      return next
    }

    for (const row of input.rows) {
      const sender = extractAddress(row.from_addr).email
      const recipients = [
        ...extractAddressList(row.to_addrs),
        ...extractAddressList(row.cc_addrs),
        ...extractAddressList(row.bcc_addrs),
      ]
      const participantEmails = [sender, ...recipients.map((entry) => entry.email)].filter(
        (value): value is string => Boolean(value)
      )
      const nonOwnParticipants = Array.from(
        new Set(participantEmails.filter((email) => !input.ownEmails.has(email)))
      )

      const timestamp = row.sent_at || row.received_at || new Date()
      const subjectNorm = normalizeSubject(row.subject)
      const timeBucket = `${timestamp.getUTCFullYear()}-${String(
        timestamp.getUTCMonth() + 1
      ).padStart(2, '0')}`
      const counterpartyHash = crypto
        .createHash('sha1')
        .update(nonOwnParticipants.slice(0, 6).sort().join('|'))
        .digest('hex')
        .slice(0, 12)

      const fallbackKey = `${subjectNorm || 'no-subject'}|${counterpartyHash}|${timeBucket}`
      const bundleKey = row.thread_id ? `thread:${row.thread_id}` : `fallback:${fallbackKey}`
      const bundle = ensureBundle(
        bundleKey,
        row.thread_id || null,
        row.thread_id ? null : fallbackKey
      )

      const inferredDirection =
        row.direction === 'outbound' || row.direction === 'inbound'
          ? row.direction
          : sender && input.ownEmails.has(sender)
            ? 'outbound'
            : 'inbound'

      bundle.message_count += 1
      if (inferredDirection === 'outbound') bundle.outbound_count += 1
      if (inferredDirection === 'inbound') bundle.inbound_count += 1

      for (const participant of nonOwnParticipants) {
        bundle.participants.set(participant, (bundle.participants.get(participant) ?? 0) + 1)
        bundle.counterparties.add(participant)
        const domain = extractDomain(participant)
        if (domain) {
          bundle.domains.set(domain, (bundle.domains.get(domain) ?? 0) + 1)
        }
      }

      const rawBody = (row.body_text || row.snippet || '').trim()
      const body = stripMailTransportNoise(rawBody, input.noiseProfile)
      if (body.length > 0) {
        bundle.message_lengths_total += body.length
        bundle.message_lengths_count += 1
      }

      if (bundle.sample_subjects.length < 8 && subjectNorm.length > 0) {
        bundle.sample_subjects.push(subjectNorm)
      }
      if (bundle.sample_snippets.length < 8 && body.length > 0) {
        bundle.sample_snippets.push(body.slice(0, 220))
      }
      if (bundle.communication_context_preview.length > 0 && bundle.sample_snippets.length < 8) {
        for (const item of bundle.communication_context_preview) {
          if (bundle.sample_snippets.length >= 8) break
          if (!bundle.sample_snippets.includes(item)) bundle.sample_snippets.push(item)
        }
      }

      addTermCounts(bundle.subject_terms, subjectNorm, 28, input.noiseProfile)
      for (const phrase of extractAnchorPhrases(
        `${subjectNorm} ${body.slice(0, 1000)}`,
        input.noiseProfile
      )) {
        bundle.anchor_phrases.set(phrase, (bundle.anchor_phrases.get(phrase) ?? 0) + 1)
      }

      bundle.timestamps.push(timestamp)
      if (!bundle.first_relevant_at || timestamp < bundle.first_relevant_at) {
        bundle.first_relevant_at = timestamp
      }
      if (!bundle.last_relevant_at || timestamp > bundle.last_relevant_at) {
        bundle.last_relevant_at = timestamp
      }

      if (row.in_reply_to || (Array.isArray(row.references) && row.references.length > 0)) {
        bundle.reply_link_count += 1
      }
      if (inferredDirection === 'outbound' && row.in_reply_to) {
        bundle.user_replied = true
      }

      if (bundle.message_count === 1 && inferredDirection === 'outbound') {
        bundle.user_initiated = true
      }

      const senderAutomated = isLikelyAutomatedAddress(sender)
      const subjectAutomated =
        /newsletter|invoice|receipt|notification|alert|reminder|automated|do not reply|noreply/i.test(
          subjectNorm
        )
      const listHeaders = hasListHeaders(row.raw_headers)
      const senderRoleClass = senderRoleClassFromSignals({
        sender,
        subject: subjectNorm,
        body: body.slice(0, 1200),
        hasListHeaders: listHeaders,
        automationLike: senderAutomated || subjectAutomated,
      })
      bundle.sender_role_votes.set(
        senderRoleClass,
        (bundle.sender_role_votes.get(senderRoleClass) ?? 0) + 1
      )

      for (const participant of nonOwnParticipants) {
        const roleClass = domainRoleClassFromDomain(extractDomain(participant))
        bundle.domain_role_votes.set(roleClass, (bundle.domain_role_votes.get(roleClass) ?? 0) + 1)
      }

      if (senderAutomated || subjectAutomated || listHeaders) {
        bundle.automation_hits += 1
      }

      const rspamdAction = (row.rspamd_action || '').toLowerCase()
      const rspamdSpam = ['reject', 'soft reject', 'add header', 'greylist'].some((value) =>
        rspamdAction.includes(value)
      )
      const rspamdHighScore = Number(row.rspamd_score || 0) >= 8
      if (rspamdSpam || rspamdHighScore) {
        bundle.spam_hits += 1
      }
    }

    return bundles
  }

  private computeCrossBundleRecurrence(
    bundles: Map<string, BundleAccumulator>
  ): Map<string, number> {
    const recurrence = new Map<string, number>()
    for (const bundle of bundles.values()) {
      for (const counterparty of bundle.counterparties) {
        recurrence.set(counterparty, (recurrence.get(counterparty) ?? 0) + 1)
      }
    }
    return recurrence
  }

  private computeSenderReputation(
    rows: MessageRow[],
    ownEmails: Set<string>
  ): Map<string, SenderReputation> {
    type SenderStats = {
      inboundSeen: number
      outboundSeen: number
      automationHits: number
      threads: Set<string>
      repliedThreads: Set<string>
      repliedCount: number
      months: Set<string>
      initiatedThreads: Set<string>
    }

    const bySender = new Map<string, SenderStats>()

    const ensure = (sender: string): SenderStats => {
      const existing = bySender.get(sender)
      if (existing) return existing
      const created: SenderStats = {
        inboundSeen: 0,
        outboundSeen: 0,
        automationHits: 0,
        threads: new Set<string>(),
        repliedThreads: new Set<string>(),
        repliedCount: 0,
        months: new Set<string>(),
        initiatedThreads: new Set<string>(),
      }
      bySender.set(sender, created)
      return created
    }

    for (const row of rows) {
      const sender = extractAddress(row.from_addr).email
      const recipients = [
        ...extractAddressList(row.to_addrs),
        ...extractAddressList(row.cc_addrs),
        ...extractAddressList(row.bcc_addrs),
      ]
      const inferredDirection =
        row.direction === 'outbound' || row.direction === 'inbound'
          ? row.direction
          : sender && ownEmails.has(sender)
            ? 'outbound'
            : 'inbound'

      const senderEmail = sender && !ownEmails.has(sender) ? sender : null
      const threadKey =
        row.thread_id || `${normalizeSubject(row.subject)}::${row.source_account_id}`
      const timestamp = row.sent_at || row.received_at || new Date()
      const month = monthBucket(timestamp)

      if (senderEmail) {
        const stats = ensure(senderEmail)
        if (inferredDirection === 'inbound') {
          stats.inboundSeen += 1
        } else {
          stats.outboundSeen += 1
        }
        stats.threads.add(threadKey)
        if (month) stats.months.add(month)
        if (
          isLikelyAutomatedAddress(senderEmail) ||
          hasListHeaders(row.raw_headers) ||
          /receipt|invoice|notification|alert|newsletter|no[\s-]?reply/i.test(
            normalizeSubject(row.subject)
          )
        ) {
          stats.automationHits += 1
        }
      }

      // Outbound replies to counterparties are strong discovery-value prior.
      if (inferredDirection === 'outbound') {
        const repliedSet = new Set<string>()
        for (const recipient of recipients) {
          if (!recipient.email || ownEmails.has(recipient.email)) continue
          repliedSet.add(recipient.email)
        }
        for (const recipient of repliedSet) {
          const stats = ensure(recipient)
          stats.outboundSeen += 1
          stats.repliedCount += 1
          stats.repliedThreads.add(threadKey)
          stats.threads.add(threadKey)
          if (month) stats.months.add(month)
          if (!row.in_reply_to) stats.initiatedThreads.add(threadKey)
        }
      }
    }

    const result = new Map<string, SenderReputation>()
    for (const [sender, stats] of bySender.entries()) {
      const totalTouches = stats.inboundSeen + stats.outboundSeen
      const oneWayRatio = totalTouches > 0 ? stats.inboundSeen / totalTouches : 1
      const automationRatio = stats.inboundSeen > 0 ? stats.automationHits / stats.inboundSeen : 0
      const replied = stats.repliedCount > 0 || stats.repliedThreads.size > 0
      const relationshipScore = clamp(
        clamp(stats.outboundSeen * 4, 0, 34) +
          clamp(stats.repliedThreads.size * 8, 0, 28) +
          clamp(stats.months.size * 5, 0, 20) +
          clamp(stats.threads.size * 2, 0, 14) +
          clamp(stats.initiatedThreads.size * 6, 0, 24) -
          clamp(oneWayRatio * 20, 0, 20) -
          clamp(automationRatio * 26, 0, 26),
        0,
        100
      )
      const score = clamp(
        (replied ? 30 : 0) +
          relationshipScore * 0.7 +
          clamp((1 - oneWayRatio) * 18, 0, 18) -
          clamp(automationRatio * 16, 0, 16),
        0,
        100
      )

      result.set(sender, {
        sender,
        inbound_count: stats.inboundSeen,
        outbound_count: stats.outboundSeen,
        distinct_threads: stats.threads.size,
        months_active: stats.months.size,
        one_way_ratio: Number(oneWayRatio.toFixed(4)),
        automation_ratio: Number(automationRatio.toFixed(4)),
        ever_replied_to_by_user: replied,
        replied_to_by_user_count: stats.repliedCount,
        distinct_threads_replied_to: stats.repliedThreads.size,
        relationship_score: Number(relationshipScore.toFixed(2)),
        sender_reputation_score: Number(score.toFixed(2)),
      })
    }

    return result
  }

  private scoreBundle(
    bundle: BundleAccumulator,
    recurrenceMap: Map<string, number>,
    senderReputationMap: Map<string, SenderReputation>
  ): void {
    const sortedTs = bundle.timestamps
      .filter((value) => value instanceof Date && !Number.isNaN(value.getTime()))
      .sort((a, b) => a.getTime() - b.getTime())

    let totalDelay = 0
    let delayCount = 0
    for (let i = 1; i < sortedTs.length; i += 1) {
      const diffMin = (sortedTs[i].getTime() - sortedTs[i - 1].getTime()) / 60000
      if (diffMin > 0 && diffMin < 60 * 24 * 30) {
        totalDelay += diffMin
        delayCount += 1
      }
    }

    bundle.unique_counterparties_count = bundle.counterparties.size
    bundle.unique_domains_count = bundle.domains.size
    bundle.avg_message_length =
      bundle.message_lengths_count > 0
        ? bundle.message_lengths_total / bundle.message_lengths_count
        : 0
    bundle.avg_reply_delay = delayCount > 0 ? totalDelay / delayCount : null
    bundle.thread_reply_pair_count = bundle.reply_link_count

    const oneWayInbound = bundle.inbound_count > 0 && bundle.outbound_count === 0
    const outboundRatio = bundle.outbound_count / Math.max(1, bundle.message_count)
    const messageOneWayRatio = oneWayInbound
      ? 1
      : Number((bundle.inbound_count / Math.max(1, bundle.message_count)).toFixed(4))
    bundle.one_way_ratio = messageOneWayRatio

    const subjectUniq = new Set(bundle.sample_subjects.map((item) => normalizeSubject(item))).size
    const snippetUniq = new Set(
      bundle.sample_snippets.map((item) => sanitizeKeyword(item).slice(0, 120))
    ).size
    const subjectDupRatio =
      bundle.sample_subjects.length > 0
        ? 1 - subjectUniq / Math.max(1, bundle.sample_subjects.length)
        : 0
    const snippetDupRatio =
      bundle.sample_snippets.length > 0
        ? 1 - snippetUniq / Math.max(1, bundle.sample_snippets.length)
        : 0
    bundle.template_similarity_score = clamp(subjectDupRatio * 70 + snippetDupRatio * 30, 0, 100)

    const replyDepthRaw =
      (bundle.reply_link_count / Math.max(1, bundle.message_count)) * 100 +
      (bundle.message_count >= 4 ? 15 : 0)
    bundle.reply_depth_score = clamp(replyDepthRaw, 0, 100)

    const humanRaw =
      (bundle.outbound_count > 0 && bundle.inbound_count > 0
        ? 38
        : bundle.outbound_count > 0
          ? 18
          : 5) +
      clamp(bundle.message_count * 7, 0, 28) +
      clamp(bundle.avg_message_length / 18, 0, 24) +
      clamp(bundle.reply_depth_score * 0.2, 0, 10)
    bundle.human_exchange_score = clamp(humanRaw, 0, 100)

    const outboundRaw =
      clamp(outboundRatio * 65, 0, 65) +
      (bundle.user_initiated ? 15 : 0) +
      (bundle.user_replied ? 15 : 0) +
      (bundle.outbound_count >= 2 ? 10 : 0)
    bundle.outbound_strength_score = clamp(outboundRaw, 0, 100)

    const recurrenceVals = Array.from(bundle.counterparties).map(
      (counterparty) => recurrenceMap.get(counterparty) ?? 1
    )
    const avgRecurrence =
      recurrenceVals.length > 0
        ? recurrenceVals.reduce((sum, value) => sum + value, 0) / recurrenceVals.length
        : 0
    bundle.recurring_counterparty_score = clamp(avgRecurrence * 20, 0, 100)
    bundle.recurrence_score = clamp(
      avgRecurrence * 18 + Math.log2(bundle.message_count + 1) * 12,
      0,
      100
    )

    const strongDomains = topMapEntries(bundle.domains, 5).filter(
      (entry) => !GENERIC_DOMAIN_STOPLIST.has(entry.value)
    )
    const anchorStrength = topMapEntries(bundle.anchor_phrases, 8).filter(
      (entry) => entry.value.split(' ').length >= 2
    )
    bundle.entity_signal_score = clamp(
      strongDomains.length * 18 +
        anchorStrength.length * 8 +
        bundle.communication_support_score * 0.45,
      0,
      100
    )

    const spamRaw =
      bundle.spam_hits * 26 + (oneWayInbound ? 8 : 0) + (bundle.avg_message_length < 80 ? 8 : 0)
    bundle.spam_noise_score = clamp(spamRaw, 0, 100)

    const automationRaw =
      bundle.automation_hits * 22 + (oneWayInbound ? 25 : 0) + (outboundRatio < 0.15 ? 12 : 0)
    bundle.automation_score = clamp(automationRaw, 0, 100)
    bundle.automation_ratio = Number(
      (bundle.automation_hits / Math.max(1, bundle.message_count)).toFixed(4)
    )

    const senderRepValues = Array.from(bundle.counterparties)
      .map((sender) => senderReputationMap.get(sender))
      .filter((value): value is SenderReputation => Boolean(value))
    const avgSenderOneWayRatio =
      senderRepValues.length > 0
        ? senderRepValues.reduce((sum, row) => sum + row.one_way_ratio, 0) / senderRepValues.length
        : messageOneWayRatio
    bundle.one_way_ratio = Number(
      clamp(messageOneWayRatio * 0.45 + avgSenderOneWayRatio * 0.55, 0, 1).toFixed(4)
    )
    bundle.sender_reputation_score =
      senderRepValues.length > 0
        ? Number(
            (
              senderRepValues.reduce((sum, row) => sum + row.sender_reputation_score, 0) /
              senderRepValues.length
            ).toFixed(2)
          )
        : 0
    bundle.replied_counterparty_count = senderRepValues.filter(
      (row) => row.ever_replied_to_by_user
    ).length
    bundle.human_counterparty_count =
      senderRepValues.filter(
        (row) => row.sender_reputation_score >= 35 || row.ever_replied_to_by_user
      ).length ||
      Array.from(bundle.counterparties).filter((email) => {
        const domain = extractDomain(email)
        return !isLikelyAutomatedAddress(email) && !isProviderOrPlatformDomain(domain)
      }).length

    const uniqueMonths = new Set(sortedTs.map((ts) => monthBucket(ts)).filter(Boolean))
    bundle.outbound_partner_score = clamp(
      (bundle.user_initiated ? 16 : 0) +
        (bundle.user_replied ? 22 : 0) +
        clamp(outboundRatio * 36, 0, 36) +
        clamp(bundle.replied_counterparty_count * 8, 0, 18) +
        clamp(uniqueMonths.size * 5, 0, 20) +
        clamp(bundle.recurring_counterparty_score * 0.28, 0, 20) +
        clamp(bundle.communication_support_score * 0.22, 0, 8),
      0,
      100
    )

    const coParticipantRatio =
      bundle.participants.size <= 1
        ? 0
        : (bundle.participants.size - 1) / Math.max(1, bundle.participants.size)
    bundle.co_participant_density = Number(
      (coParticipantRatio * Math.min(1, bundle.message_count / 4)).toFixed(4)
    )
    bundle.relationship_density_score = clamp(
      bundle.human_counterparty_count * 11 +
        bundle.replied_counterparty_count * 13 +
        bundle.reply_depth_score * 0.2 +
        bundle.recurring_counterparty_score * 0.34 +
        bundle.outbound_partner_score * 0.28 +
        bundle.co_participant_density * 24 +
        bundle.communication_support_score * 0.75,
      0,
      100
    )

    const topDomainRole = topMapEntries(bundle.domain_role_votes, 1)[0]?.value || 'ambiguous'
    const topSenderRole = topMapEntries(bundle.sender_role_votes, 1)[0]?.value || 'ambiguous'
    bundle.domain_role_class = (topDomainRole as RoleClass) || 'ambiguous'
    bundle.sender_role_class = (topSenderRole as RoleClass) || 'ambiguous'

    const combinedText = `${bundle.sample_subjects.join(' ')} ${bundle.sample_snippets.join(' ')}`
    const paymentLike = containsAny(combinedText, PAYMENT_TERMS)
    const systemLike = containsAny(combinedText, SYSTEM_TERMS)
    const workflowLike = containsAny(combinedText, WORKFLOW_TERMS)
    const marketingLike = /newsletter|campaign|promotion|promo|unsubscribe|digest/i.test(
      combinedText
    )

    const rolePenaltyBase =
      (bundle.domain_role_class === 'payment' ? 36 : 0) +
      (bundle.domain_role_class === 'infrastructure' ? 30 : 0) +
      (bundle.domain_role_class === 'service_tool' ? 22 : 0) +
      (bundle.domain_role_class === 'marketing' ? 40 : 0) +
      (bundle.sender_role_class === 'payment' ? 32 : 0) +
      (bundle.sender_role_class === 'infrastructure' ? 28 : 0) +
      (bundle.sender_role_class === 'service_tool' ? 18 : 0) +
      (bundle.sender_role_class === 'marketing' ? 34 : 0) +
      (paymentLike ? 14 : 0) +
      (systemLike ? 10 : 0)
    bundle.infra_penalty_score = clamp(rolePenaltyBase, 0, 100)

    const domainEntries = topMapEntries(bundle.domains, 10)
    const totalDomainHits = domainEntries.reduce((sum, entry) => sum + entry.count, 0)
    const dominantDomain = domainEntries[0]?.value || null
    const dominantDomainRatio =
      totalDomainHits > 0 ? (domainEntries[0]?.count ?? 0) / totalDomainHits : 0
    const providerDomainFlag = isProviderOrPlatformDomain(dominantDomain)
    const systemSenderRatio = clamp(
      bundle.automation_ratio * 0.7 + bundle.one_way_ratio * 0.3,
      0,
      1
    )
    const domainDominancePenalty =
      (dominantDomainRatio >= 0.62 &&
      bundle.human_counterparty_count <= 1 &&
      bundle.outbound_partner_score < 52
        ? 30
        : 0) +
      (providerDomainFlag ? 14 : 0) +
      (systemSenderRatio >= 0.62 ? 12 : 0)

    if (
      marketingLike ||
      (bundle.automation_ratio >= 0.7 && bundle.one_way_ratio >= 0.9) ||
      (bundle.spam_noise_score >= 70 && bundle.outbound_count === 0)
    ) {
      bundle.bundle_type = 'marketing_bulk'
    } else if (
      paymentLike &&
      (bundle.automation_ratio >= 0.4 || bundle.sender_role_class === 'payment')
    ) {
      bundle.bundle_type = 'automation_receipt'
    } else if (
      systemLike &&
      bundle.one_way_ratio >= 0.75 &&
      bundle.outbound_count <= 1 &&
      bundle.sender_reputation_score < 55
    ) {
      bundle.bundle_type = 'system_notification'
    } else if (
      bundle.inbound_count > 0 &&
      bundle.outbound_count > 0 &&
      bundle.reply_depth_score >= 30 &&
      bundle.user_replied
    ) {
      bundle.bundle_type = 'human_dialog'
    } else if (
      bundle.message_count <= 3 &&
      bundle.sender_reputation_score >= 52 &&
      bundle.entity_signal_score >= 20 &&
      bundle.outbound_count > 0
    ) {
      bundle.bundle_type = 'human_single_shot'
    } else if (
      workflowLike &&
      (bundle.sender_role_class === 'service_tool' || bundle.sender_reputation_score >= 45)
    ) {
      bundle.bundle_type = 'workflow_notification'
    } else {
      bundle.bundle_type = 'unknown'
    }

    const suspicionFlags: SuspicionClass[] = []
    if (bundle.domain_role_class === 'payment' || bundle.sender_role_class === 'payment') {
      suspicionFlags.push('payment_like')
    }
    if (
      bundle.domain_role_class === 'infrastructure' ||
      bundle.sender_role_class === 'infrastructure' ||
      (providerDomainFlag && bundle.automation_ratio >= 0.35)
    ) {
      suspicionFlags.push('infra_like')
    }
    if (
      bundle.domain_role_class === 'service_tool' ||
      bundle.sender_role_class === 'service_tool'
    ) {
      suspicionFlags.push('vendor_like')
    }
    if (bundle.bundle_type === 'system_notification') {
      suspicionFlags.push('system_like')
    }
    if (bundle.bundle_type === 'marketing_bulk') {
      suspicionFlags.push('marketing_like')
    }
    const lowValueAnchorHits = topMapEntries(bundle.anchor_phrases, 20).filter((entry) => {
      const normalized = sanitizeKeyword(entry.value).trim()
      return LOW_VALUE_GENERIC_TERMS.has(normalized)
    }).length
    if (lowValueAnchorHits > 0 || bundle.entity_signal_score < 12) {
      suspicionFlags.push('generic_like')
    }
    if (suspicionFlags.length === 0 && bundle.bundle_type === 'unknown') {
      suspicionFlags.push('ambiguous')
    }
    bundle.suspicion_flags = Array.from(new Set(suspicionFlags))

    const weightedScore =
      bundle.human_exchange_score * 0.17 +
      bundle.outbound_strength_score * 0.16 +
      bundle.reply_depth_score * 0.1 +
      bundle.recurrence_score * 0.05 +
      bundle.entity_signal_score * 0.03 +
      bundle.sender_reputation_score * 0.14 +
      bundle.relationship_density_score * 0.21 +
      bundle.outbound_partner_score * 0.24 -
      bundle.spam_noise_score * 0.12 -
      bundle.automation_score * 0.18 -
      bundle.infra_penalty_score * 0.24 -
      domainDominancePenalty

    bundle.bundle_relevance_score = clamp(weightedScore + 24, 0, 100)
    bundle.exclusion_reasons = []
    bundle.retention_reasons = []

    if (bundle.user_replied) bundle.retention_reasons.push('user_replied')
    if (bundle.user_initiated) bundle.retention_reasons.push('user_initiated')
    if (bundle.reply_depth_score >= 35) bundle.retention_reasons.push('multi_turn_replies')
    if (bundle.sender_reputation_score >= 55)
      bundle.retention_reasons.push('strong_sender_reputation')
    if (bundle.entity_signal_score >= 35) bundle.retention_reasons.push('strong_entity_signals')
    if (bundle.recurrence_score >= 45) bundle.retention_reasons.push('recurring_relationship')
    if (bundle.relationship_density_score >= 56)
      bundle.retention_reasons.push('strong_relationship_density')
    if (bundle.outbound_partner_score >= 58)
      bundle.retention_reasons.push('strong_outbound_partner_continuity')
    if (bundle.communication_support_score >= 14)
      bundle.retention_reasons.push('communication_layer_support')

    const thresholdByType: Record<BundleType, number> = {
      human_dialog: 34,
      human_single_shot: 54,
      workflow_notification: 62,
      automation_receipt: 88,
      marketing_bulk: 101,
      system_notification: 86,
      unknown: 68,
    }

    const hardNegative =
      bundle.spam_noise_score >= 80 ||
      (bundle.bundle_type === 'marketing_bulk' && bundle.one_way_ratio >= 0.8) ||
      (bundle.bundle_type === 'automation_receipt' && bundle.sender_reputation_score < 72)

    const infraToolOrPaymentFamily =
      bundle.bundle_type === 'system_notification' ||
      bundle.bundle_type === 'automation_receipt' ||
      bundle.bundle_type === 'marketing_bulk' ||
      bundle.domain_role_class === 'infrastructure' ||
      bundle.domain_role_class === 'service_tool' ||
      bundle.domain_role_class === 'payment' ||
      bundle.sender_role_class === 'infrastructure' ||
      bundle.sender_role_class === 'service_tool' ||
      bundle.sender_role_class === 'payment'

    const infraFamilyException =
      (bundle.bundle_type === 'human_dialog' ||
        (bundle.bundle_type === 'workflow_notification' &&
          bundle.human_exchange_score >= 58 &&
          bundle.outbound_count > 0)) &&
      bundle.thread_reply_pair_count >= 1 &&
      bundle.unique_counterparties_count >= 2 &&
      bundle.sender_reputation_score >= 60 &&
      bundle.automation_ratio <= 0.35 &&
      bundle.relationship_density_score >= 55

    const relationshipGateScore =
      bundle.relationship_density_score * 0.5 +
      bundle.outbound_partner_score * 0.35 +
      bundle.human_exchange_score * 0.15
    const weakRelationship =
      relationshipGateScore < 40 ||
      (bundle.outbound_partner_score < 28 &&
        bundle.replied_counterparty_count === 0 &&
        bundle.human_counterparty_count <= 1)

    const unknownWithoutHumanContinuity =
      bundle.bundle_type === 'unknown' &&
      !bundle.user_replied &&
      bundle.outbound_partner_score < 45 &&
      bundle.relationship_density_score < 50

    const strongHumanOverride =
      bundle.bundle_type === 'human_dialog' &&
      bundle.sender_reputation_score >= 40 &&
      bundle.human_exchange_score >= 45 &&
      bundle.relationship_density_score >= 46

    bundle.retained_for_discovery =
      !hardNegative &&
      (!infraToolOrPaymentFamily || infraFamilyException) &&
      !weakRelationship &&
      !unknownWithoutHumanContinuity &&
      (strongHumanOverride || bundle.bundle_relevance_score >= thresholdByType[bundle.bundle_type])
    bundle.likely_real_work_bundle = bundle.retained_for_discovery ? true : null
    bundle.ai_bundle_adjudication_json = null

    if (!bundle.retained_for_discovery) {
      if (bundle.bundle_type === 'marketing_bulk')
        bundle.exclusion_reasons.push('bundle_type_marketing_bulk')
      if (bundle.bundle_type === 'automation_receipt')
        bundle.exclusion_reasons.push('bundle_type_automation_receipt')
      if (bundle.bundle_type === 'system_notification')
        bundle.exclusion_reasons.push('bundle_type_system_notification')
      if (bundle.infra_penalty_score >= 55) bundle.exclusion_reasons.push('high_infra_penalty')
      if (bundle.sender_reputation_score < 35)
        bundle.exclusion_reasons.push('low_sender_reputation')
      if (bundle.bundle_relevance_score < thresholdByType[bundle.bundle_type])
        bundle.exclusion_reasons.push('below_type_threshold')
      if (infraToolOrPaymentFamily && !infraFamilyException)
        bundle.exclusion_reasons.push('infra_tool_payment_suppressed')
      if (weakRelationship) bundle.exclusion_reasons.push('weak_relationship_gate')
      if (unknownWithoutHumanContinuity)
        bundle.exclusion_reasons.push('unknown_without_human_continuity')
      if (domainDominancePenalty >= 20) bundle.exclusion_reasons.push('domain_dominance_demoted')
      if (bundle.suspicion_flags.length > 0) bundle.exclusion_reasons.push('suspicion_gate')
      if (bundle.exclusion_reasons.length === 0)
        bundle.exclusion_reasons.push('low_relevance_score')
    }
  }

  private buildTextSummary(bundle: BundleAccumulator): string {
    const subject = bundle.sample_subjects.slice(0, 3).join(' | ')
    const snippet = bundle.sample_snippets.slice(0, 2).join(' | ')
    const chunks = [subject, snippet].filter((value) => value.trim().length > 0)
    return chunks.join(' || ').slice(0, 1000)
  }

  private expandHatAliases(name: string): string[] {
    const normalized = sanitizeKeyword(name)
      .replace(/["'`]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (!normalized) return []
    const aliases = new Set<string>([normalized])
    const withoutRolePrefix = normalized
      .replace(
        /\b(ceo|cfo|cto|coo|cmo|founder|owner|head|lead|director|manager|chair|president)\b/gi,
        ' '
      )
      .replace(/\s+/g, ' ')
      .trim()
    if (withoutRolePrefix) aliases.add(withoutRolePrefix)
    const withoutLegalSuffix = withoutRolePrefix
      .replace(/\b(gmbh|llc|ltd|inc|corp|company|co|ag|kg|ug|e u|eu|srl|oy|ab|sas|plc)\b/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (withoutLegalSuffix) aliases.add(withoutLegalSuffix)
    const withoutCommonSuffix = normalized
      .replace(/\b(operations|support|marketing|advisory|sales|payments)\b/gi, '')
      .replace(/\s+/g, ' ')
      .trim()
    if (withoutCommonSuffix) aliases.add(withoutCommonSuffix)
    const roleAndLegalStripped = withoutLegalSuffix
      .replace(/\b(operations|support|marketing|advisory|sales|payments)\b/gi, '')
      .replace(/\s+/g, ' ')
      .trim()
    if (roleAndLegalStripped) aliases.add(roleAndLegalStripped)
    const short = withoutCommonSuffix.split(' ').slice(0, 2).join(' ').trim()
    if (short) aliases.add(short)
    const shortRoleStripped = roleAndLegalStripped.split(' ').slice(0, 2).join(' ').trim()
    if (shortRoleStripped) aliases.add(shortRoleStripped)
    return Array.from(aliases).filter((item) => item.length > 1)
  }

  private buildSenderReputationSummary(
    map: Map<string, SenderReputation>
  ): Record<string, unknown> {
    const values = Array.from(map.values())
    if (values.length === 0) {
      return {
        senders_total: 0,
        senders_replied_to: 0,
        avg_sender_reputation_score: 0,
      }
    }
    const repliedCount = values.filter((item) => item.ever_replied_to_by_user).length
    const avgScore =
      values.reduce((sum, item) => sum + item.sender_reputation_score, 0) / values.length
    const avgOneWay = values.reduce((sum, item) => sum + item.one_way_ratio, 0) / values.length
    const avgAutomation =
      values.reduce((sum, item) => sum + item.automation_ratio, 0) / values.length
    const avgRelationship =
      values.reduce((sum, item) => sum + item.relationship_score, 0) / values.length

    return {
      senders_total: values.length,
      senders_replied_to: repliedCount,
      avg_sender_reputation_score: Number(avgScore.toFixed(2)),
      avg_true_one_way_ratio: Number(avgOneWay.toFixed(4)),
      avg_one_way_ratio: Number(avgOneWay.toFixed(4)),
      avg_automation_ratio: Number(avgAutomation.toFixed(4)),
      avg_relationship_score: Number(avgRelationship.toFixed(2)),
      top_senders: values
        .sort((a, b) => b.sender_reputation_score - a.sender_reputation_score)
        .slice(0, 10)
        .map((item) => ({
          sender: item.sender,
          sender_reputation_score: item.sender_reputation_score,
          relationship_score: item.relationship_score,
          inbound_count: item.inbound_count,
          outbound_count: item.outbound_count,
          distinct_threads: item.distinct_threads,
          months_active: item.months_active,
          replied_to_by_user_count: item.replied_to_by_user_count,
          distinct_threads_replied_to: item.distinct_threads_replied_to,
          one_way_ratio: item.one_way_ratio,
          automation_ratio: item.automation_ratio,
        })),
    }
  }

  private discoverCandidates(input: {
    runId: string
    tenantId: string
    userId: string
    retainedBundles: BundleAccumulator[]
    noiseProfile: UserNoiseProfile
    knownHats: Array<{ id: string; name: string; aliases: string[] }>
  }): { candidates: CandidateDraft[]; diagnostics: Record<string, unknown> } {
    if (input.retainedBundles.length === 0) {
      return {
        candidates: [],
        diagnostics: {
          communities_total: 0,
          communities_surfaced: 0,
          communities_suppressed: 0,
          suppressed_communities_preview: [],
        },
      }
    }

    type CommunityNode = {
      email: string
      bundleIds: Set<string>
      domains: Map<string, number>
      anchors: Map<string, number>
      months: Set<string>
      neighbors: Map<string, number>
      outboundTouches: number
      repliedTouches: number
      humanScoreTotal: number
      automationTotal: number
      relationshipTotal: number
      senderRepTotal: number
      toolLikeTouches: number
    }

    const bundleById = new Map(input.retainedBundles.map((bundle) => [bundle.id, bundle]))
    const nodeByEmail = new Map<string, CommunityNode>()

    const ensureNode = (email: string): CommunityNode => {
      const existing = nodeByEmail.get(email)
      if (existing) return existing
      const created: CommunityNode = {
        email,
        bundleIds: new Set<string>(),
        domains: new Map<string, number>(),
        anchors: new Map<string, number>(),
        months: new Set<string>(),
        neighbors: new Map<string, number>(),
        outboundTouches: 0,
        repliedTouches: 0,
        humanScoreTotal: 0,
        automationTotal: 0,
        relationshipTotal: 0,
        senderRepTotal: 0,
        toolLikeTouches: 0,
      }
      nodeByEmail.set(email, created)
      return created
    }

    for (const bundle of input.retainedBundles) {
      const counterparties = Array.from(bundle.counterparties)
      const dominantDomain = topMapEntries(bundle.domains, 1)[0]?.value || null
      const toolLikeBundle =
        bundle.bundle_type === 'automation_receipt' ||
        bundle.bundle_type === 'marketing_bulk' ||
        bundle.bundle_type === 'system_notification' ||
        bundle.domain_role_class !== 'business_context' ||
        bundle.sender_role_class !== 'business_context' ||
        isProviderOrPlatformDomain(dominantDomain)

      for (const counterparty of counterparties) {
        const node = ensureNode(counterparty)
        node.bundleIds.add(bundle.id)
        for (const entry of topMapEntries(bundle.domains, 8))
          addCount(node.domains, entry.value, entry.count)
        for (const entry of topMapEntries(bundle.anchor_phrases, 8))
          addCount(node.anchors, entry.value, entry.count)
        const firstMonth = monthBucket(bundle.first_relevant_at)
        const lastMonth = monthBucket(bundle.last_relevant_at)
        if (firstMonth) node.months.add(firstMonth)
        if (lastMonth) node.months.add(lastMonth)
        if (bundle.outbound_count > 0) node.outboundTouches += 1
        if (bundle.user_replied) node.repliedTouches += 1
        node.humanScoreTotal += bundle.human_exchange_score
        node.automationTotal += bundle.automation_ratio * 100
        node.relationshipTotal += bundle.relationship_density_score
        node.senderRepTotal += bundle.sender_reputation_score
        if (toolLikeBundle) node.toolLikeTouches += 1
      }

      const pairSet = counterparties
        .filter((email) => {
          const domain = extractDomain(email)
          if (!domain) return true
          if (!isProviderOrPlatformDomain(domain)) return true
          return bundle.user_replied || bundle.outbound_count > 0
        })
        .slice(0, 8)
      for (let i = 0; i < pairSet.length; i += 1) {
        for (let j = i + 1; j < pairSet.length; j += 1) {
          const a = ensureNode(pairSet[i])
          const b = ensureNode(pairSet[j])
          const domainA = extractDomain(a.email)
          const domainB = extractDomain(b.email)
          const sameDomain = domainA && domainB && domainA === domainB
          const bothBusiness =
            !isProviderOrPlatformDomain(domainA) && !isProviderOrPlatformDomain(domainB)
          const crowdPenalty = pairSet.length > 5 ? Math.min(0.32, (pairSet.length - 5) * 0.08) : 0
          const edgeWeight =
            0.75 +
            (bundle.user_replied ? 0.55 : 0) +
            (bundle.outbound_count > 0 ? 0.35 : 0) +
            clamp(bundle.reply_depth_score / 100, 0, 0.7) +
            clamp(bundle.relationship_density_score / 100, 0, 0.6) +
            (sameDomain ? 0.16 : 0) +
            (bothBusiness ? 0.2 : -0.12) -
            crowdPenalty
          addCount(a.neighbors, b.email, edgeWeight)
          addCount(b.neighbors, a.email, edgeWeight)
        }
      }
    }

    const eligibleNodes = new Set<string>()
    for (const node of nodeByEmail.values()) {
      const bundleCount = Math.max(1, node.bundleIds.size)
      const avgHuman = node.humanScoreTotal / bundleCount
      const avgAutomation = node.automationTotal / bundleCount
      const avgSenderRep = node.senderRepTotal / bundleCount
      const domain = extractDomain(node.email)
      const domainClass = domainRoleClassFromDomain(domain)
      const toolishDomain =
        domainClass === 'infrastructure' ||
        domainClass === 'payment' ||
        domainClass === 'service_tool' ||
        domainClass === 'marketing' ||
        isProviderOrPlatformDomain(domain) ||
        isLikelyAutomatedAddress(node.email)

      const baseEligible =
        avgHuman >= 34 ||
        node.repliedTouches > 0 ||
        node.outboundTouches >= 2 ||
        (bundleCount >= 3 && avgSenderRep >= 48)

      if (!baseEligible) continue
      if (avgAutomation >= 82 || avgSenderRep < 18) continue

      if (toolishDomain) {
        const strictPass =
          node.repliedTouches >= 2 &&
          node.outboundTouches >= 2 &&
          avgHuman >= 50 &&
          avgAutomation < 42 &&
          avgSenderRep >= 56
        if (!strictPass) continue
      }

      eligibleNodes.add(node.email)
    }

    const adjacencyThreshold = 1.75
    const visited = new Set<string>()
    const communities: Array<{ emails: string[] }> = []

    for (const email of eligibleNodes) {
      if (visited.has(email)) continue
      const queue = [email]
      const component: string[] = []
      visited.add(email)

      while (queue.length > 0) {
        const current = queue.shift() as string
        component.push(current)
        const node = nodeByEmail.get(current)
        if (!node) continue
        for (const [neighbor, weight] of node.neighbors.entries()) {
          if (weight < adjacencyThreshold) continue
          if (!eligibleNodes.has(neighbor) || visited.has(neighbor)) continue
          visited.add(neighbor)
          queue.push(neighbor)
        }
      }

      if (component.length > 1) {
        communities.push({ emails: component })
        continue
      }

      const node = nodeByEmail.get(component[0])
      if (!node) continue
      if (node.bundleIds.size >= MIN_BUNDLES_PER_CANDIDATE && node.outboundTouches >= 2) {
        communities.push({ emails: component })
      }
    }

    const retainedCount = input.retainedBundles.length
    const drafts: CandidateDraft[] = []
    const suppressedCommunities: Array<Record<string, unknown>> = []
    let fallbackIndex = 1
    let namingRejectionCount = 0
    let domainDominanceSuppressionCount = 0
    let megaClusterSplitCount = 0

    const normalizeLabel = (value: string): string =>
      toTitleCase(
        sanitizeKeyword(value || '')
          .replace(/[-_.]+/g, ' ')
          .replace(/\s+/g, ' ')
          .trim()
      )

    const isStrongOwnerLabel = (value: string): boolean => {
      const label = normalizeLabel(value)
      if (!label) return false
      if (isClearlyNoiseAnchorPhrase(label, input.noiseProfile)) return false
      if (this.isGenericName(label)) return false
      if (isWeakSingleTokenLabel(label)) return false
      if (isLikelyContactLabel(label) && !hasOrganizationHint(label)) return false
      if (containsAny(sanitizeKeyword(label), PROVIDER_OR_PLATFORM_DOMAIN_TOKENS)) return false
      return true
    }

    const pickBestLabel = (
      entries: Array<{ value: string; count: number }>,
      minCount: number,
      source: 'anchor' | 'entity' = 'entity'
    ): string | null => {
      for (const entry of entries) {
        if (entry.count < minCount) continue
        const label = normalizeLabel(entry.value)
        if (!isStrongOwnerLabel(label)) continue
        if (source === 'anchor' && !isLikelyOwnerAnchorPhrase(label)) continue
        return label
      }
      return null
    }

    for (const community of communities) {
      const bundleIds = new Set<string>()
      const domainMap = new Map<string, number>()
      const entityMap = new Map<string, number>()
      const counterpartyMap = new Map<string, number>()
      const anchorMap = new Map<string, number>()
      const monthSet = new Set<string>()
      const overlappingHatIds = new Set<string>()

      let edgeWeightSum = 0
      let repliedEdgeCount = 0
      let humanBundleCount = 0
      let automationTotal = 0
      let relationshipTotal = 0
      let outboundTotal = 0
      let toolLikeBundleCount = 0

      for (const email of community.emails) {
        const node = nodeByEmail.get(email)
        if (!node) continue
        for (const id of node.bundleIds) bundleIds.add(id)
        for (const month of node.months) monthSet.add(month)
        for (const [domain, count] of node.domains.entries()) addCount(domainMap, domain, count)
        for (const [phrase, count] of node.anchors.entries()) addCount(anchorMap, phrase, count)
        for (const [neighbor, weight] of node.neighbors.entries()) {
          if (!community.emails.includes(neighbor)) continue
          if (email < neighbor) edgeWeightSum += weight
        }
      }

      const bundles = Array.from(bundleIds)
        .map((id) => bundleById.get(id))
        .filter((bundle): bundle is BundleAccumulator => Boolean(bundle))
      if (bundles.length < MIN_BUNDLES_PER_CANDIDATE) {
        suppressedCommunities.push({
          seed_type:
            community.emails.length > 1 ? 'communication_community' : 'outbound_partner_cluster',
          reason: 'below_min_bundle_count',
          bundle_count: bundles.length,
          emails: community.emails.slice(0, 4),
        })
        continue
      }

      if (bundles.length >= 80) {
        const splitByDomain = new Map<string, BundleAccumulator[]>()
        for (const bundle of bundles) {
          const topBusinessDomain = topMapEntries(bundle.domains, 6).find(
            (entry) =>
              !GENERIC_DOMAIN_STOPLIST.has(entry.value) && !isProviderOrPlatformDomain(entry.value)
          )?.value
          const key = topBusinessDomain || '__mixed__'
          const next = splitByDomain.get(key) || []
          next.push(bundle)
          splitByDomain.set(key, next)
        }
        const sizeable = Array.from(splitByDomain.values()).filter(
          (group) => group.length >= MIN_BUNDLES_PER_CANDIDATE
        )
        if (sizeable.length >= 2) {
          megaClusterSplitCount += 1
        }
      }

      for (const bundle of bundles) {
        if (bundle.human_exchange_score >= 45) humanBundleCount += 1
        if (bundle.user_replied) repliedEdgeCount += 1
        automationTotal += bundle.automation_ratio * 100
        relationshipTotal += bundle.relationship_density_score
        outboundTotal += bundle.outbound_partner_score
        if (
          bundle.bundle_type === 'automation_receipt' ||
          bundle.bundle_type === 'marketing_bulk' ||
          bundle.bundle_type === 'system_notification' ||
          bundle.domain_role_class !== 'business_context' ||
          bundle.sender_role_class !== 'business_context'
        ) {
          toolLikeBundleCount += 1
        }
        for (const entry of topMapEntries(bundle.domains, 10)) {
          addCount(domainMap, entry.value, entry.count)
          if (!GENERIC_DOMAIN_STOPLIST.has(entry.value)) {
            const rootLabel = normalizeDomainOwnerLabel(entry.value)
            if (
              rootLabel &&
              !isWeakSingleTokenLabel(rootLabel) &&
              !containsAny(rootLabel.toLowerCase(), PROVIDER_OR_PLATFORM_DOMAIN_TOKENS)
            ) {
              addCount(entityMap, rootLabel, entry.count)
            }
          }
        }
        for (const entry of topMapEntries(bundle.participants, 12)) {
          addCount(counterpartyMap, entry.value, entry.count)
        }
        for (const entry of topMapEntries(bundle.anchor_phrases, 12)) {
          addCount(anchorMap, entry.value, entry.count)
        }
        for (const [label, count] of bundle.communication_labels.entries()) {
          addCount(entityMap, label, count)
          addCount(anchorMap, label, Math.max(1, Math.floor(count / 2)))
        }
      }

      const entities = topMapEntries(entityMap, 8).filter(
        (entry) => !isClearlyNoiseAnchorPhrase(entry.value, input.noiseProfile)
      )
      const counterparties = topMapEntries(counterpartyMap, 8)
      const anchors = topMapEntries(anchorMap, 8).filter(
        (entry) => !isClearlyNoiseAnchorPhrase(entry.value, input.noiseProfile)
      )
      const domains = topMapEntries(domainMap, 8)
      const domainRootMap = new Map<string, number>()
      for (const entry of domains) {
        const root = normalizeDomainOwnerLabel(entry.value)
        if (!root || !isStrongOwnerLabel(root)) continue
        if (containsAny(root.toLowerCase(), PROVIDER_OR_PLATFORM_DOMAIN_TOKENS)) continue
        addCount(domainRootMap, root, entry.count)
      }
      const businessDomainRoots = topMapEntries(domainRootMap, 6).map((entry) => entry.value)
      const findMatchingDomainRoot = (label: string): string | null => {
        const norm = sanitizeKeyword(label)
        const flat = norm.replace(/\s+/g, '')
        if (!norm || !flat) return null
        for (const root of businessDomainRoots) {
          const rootNorm = sanitizeKeyword(root)
          const rootFlat = rootNorm.replace(/\s+/g, '')
          if (!rootNorm || !rootFlat) continue
          if (flat.includes(rootFlat) || rootFlat.includes(flat)) return root
          const labelTokens = new Set(norm.split(' ').filter(Boolean))
          const rootTokens = rootNorm.split(' ').filter(Boolean)
          const overlap = rootTokens.filter((token) => labelTokens.has(token)).length
          if (overlap >= Math.max(1, Math.ceil(rootTokens.length / 2))) return root
        }
        return null
      }
      const pickCommunityAnchorLabel = (minCount: number): string | null => {
        for (const entry of anchors) {
          if (entry.count < minCount) continue
          const label = normalizeLabel(entry.value)
          if (!isStrongOwnerLabel(label)) continue
          if (!isLikelyOwnerAnchorPhrase(label)) continue
          const matchedRoot = findMatchingDomainRoot(label)
          if (matchedRoot) {
            if (hasOrganizationHint(label) && label.split(/\s+/g).length <= 3) return label
            return matchedRoot
          }
          if (!hasOrganizationHint(label)) continue
          if (entry.count < Math.max(4, minCount + 1)) continue
          return label
        }
        return null
      }

      const totalDomainCount = domains.reduce((sum, entry) => sum + entry.count, 0)
      const totalCounterpartyCount = counterparties.reduce((sum, entry) => sum + entry.count, 0)
      const dominantDomain = domains[0]?.value || null
      const dominantDomainRatio =
        totalDomainCount > 0 ? (domains[0]?.count ?? 0) / totalDomainCount : 0
      const dominantCounterpartyRatio =
        totalCounterpartyCount > 0 ? (counterparties[0]?.count ?? 0) / totalCounterpartyCount : 0
      const providerDomainFlag = isProviderOrPlatformDomain(dominantDomain)
      const humanBundleShare = humanBundleCount / Math.max(1, bundles.length)
      const avgAutomation = automationTotal / Math.max(1, bundles.length)
      const avgRelationship = relationshipTotal / Math.max(1, bundles.length)
      const avgOutbound = outboundTotal / Math.max(1, bundles.length)
      const dominantCommunityLanguage = dominantLanguage(
        bundles.map((bundle) =>
          detectLanguage(`${bundle.sample_subjects.join(' ')} ${bundle.sample_snippets.join(' ')}`)
        )
      )
      const graphNodeCount = community.emails.length + Math.min(8, domains.length) + 1
      const possibleEdges = (community.emails.length * (community.emails.length - 1)) / 2
      const graphDensityProxy =
        possibleEdges > 0 ? edgeWeightSum / Math.max(1, possibleEdges * 2.2) : 0
      const outboundContinuityScore = clamp(
        avgOutbound * 0.62 +
          clamp(monthSet.size * 7, 0, 24) +
          clamp((repliedEdgeCount / Math.max(1, bundles.length)) * 26, 0, 26),
        0,
        100
      )

      const communicationCommunityScore = clamp(
        humanBundleShare * 100 * 0.3 +
          outboundContinuityScore * 0.27 +
          clamp(graphDensityProxy, 0, 1.4) * 100 * 0.2 +
          avgRelationship * 0.13 +
          (100 - avgAutomation) * 0.1 -
          (providerDomainFlag && dominantDomainRatio > 0.72 ? 22 : 0) -
          (toolLikeBundleCount / Math.max(1, bundles.length) > 0.55 ? 12 : 0),
        0,
        100
      )

      const relationshipCoherenceScore = clamp(
        avgRelationship * 0.46 +
          outboundContinuityScore * 0.25 +
          clamp(graphDensityProxy, 0, 1.2) * 100 * 0.2 +
          (1 - dominantCounterpartyRatio) * 100 * 0.09,
        0,
        100
      )

      const anchorStabilityScore = clamp(
        (entities.length > 0 ? Math.min(40, entities[0].count * 4) : 0) +
          (anchors.length > 0 ? Math.min(30, anchors[0].count * 3) : 0) +
          (dominantDomainRatio < 0.68 ? 12 : 0) +
          (providerDomainFlag ? -18 : 8),
        0,
        100
      )

      const times = bundles
        .map(
          (bundle) => bundle.last_relevant_at?.getTime() || bundle.first_relevant_at?.getTime() || 0
        )
        .filter((value) => value > 0)
        .sort((a, b) => a - b)
      let medianGapDays = 30
      if (times.length >= 3) {
        const gaps: number[] = []
        for (let i = 1; i < times.length; i += 1) {
          gaps.push((times[i] - times[i - 1]) / (1000 * 60 * 60 * 24))
        }
        gaps.sort((a, b) => a - b)
        medianGapDays = gaps[Math.floor(gaps.length / 2)] || medianGapDays
      }
      const temporalCoherenceScore = clamp(100 - clamp(medianGapDays * 1.6, 0, 76), 0, 100)
      const automationContaminationScore = clamp(
        avgAutomation * 0.8 +
          (toolLikeBundleCount / Math.max(1, bundles.length)) * 30 +
          (providerDomainFlag && dominantDomainRatio > 0.78 ? 15 : 0),
        0,
        100
      )

      let suspicionClass: SuspicionClass | null = null
      if (toolLikeBundleCount / Math.max(1, bundles.length) > 0.55 && avgAutomation >= 40) {
        suspicionClass = 'vendor_like'
      }
      if (!suspicionClass && providerDomainFlag && dominantDomainRatio > 0.7) {
        suspicionClass = 'infra_like'
      }
      if (
        !suspicionClass &&
        bundles.some(
          (bundle) =>
            bundle.bundle_type === 'automation_receipt' ||
            bundle.domain_role_class === 'payment' ||
            bundle.sender_role_class === 'payment'
        )
      ) {
        suspicionClass = 'payment_like'
      }
      if (
        !suspicionClass &&
        bundles.some((bundle) => bundle.bundle_type === 'system_notification')
      ) {
        suspicionClass = 'system_like'
      }
      if (!suspicionClass && bundles.some((bundle) => bundle.bundle_type === 'marketing_bulk')) {
        suspicionClass = 'marketing_like'
      }
      if (!suspicionClass && anchorStabilityScore < 28 && entities.length <= 1) {
        suspicionClass = 'generic_like'
      }
      if (!suspicionClass && communicationCommunityScore < 55) {
        suspicionClass = 'ambiguous'
      }

      const candidateAnchorsLower = [
        ...anchors.map((entry) => entry.value.toLowerCase()),
        ...entities.map((entry) => entry.value.toLowerCase()),
        ...domains.map((entry) => entry.value.toLowerCase()),
      ]
      for (const hat of input.knownHats) {
        const matched = hat.aliases.some((alias) =>
          candidateAnchorsLower.some((anchor) => anchor.includes(alias) || alias.includes(anchor))
        )
        if (matched) overlappingHatIds.add(hat.id)
      }
      const existingHatAlignmentScore = clamp(
        overlappingHatIds.size > 0 && communicationCommunityScore >= 45
          ? 34 + overlappingHatIds.size * 18
          : 0,
        0,
        100
      )

      const sharedCounterpartyOverlapScore = clamp(
        overlappingHatIds.size > 0
          ? (Math.min(1, counterparties.length / 6) * 62 +
              Math.min(1, overlappingHatIds.size / 3) * 38) *
              1
          : 0,
        0,
        100
      )
      const multiHatSupportNotes: string[] = []
      if (overlappingHatIds.size > 1) {
        multiHatSupportNotes.push('Community evidence overlaps with multiple existing hats.')
      }

      const candidateQualityScore = clamp(
        communicationCommunityScore * 0.44 +
          relationshipCoherenceScore * 0.2 +
          temporalCoherenceScore * 0.12 +
          (100 - automationContaminationScore) * 0.1 +
          existingHatAlignmentScore * 0.08 +
          anchorStabilityScore * 0.06,
        0,
        100
      )

      const suppressionNotes: string[] = []
      const contaminationNotes: string[] = []
      if (communicationCommunityScore < 46) suppressionNotes.push('low_community_quality')
      if (humanBundleShare < 0.35 && avgAutomation > 36)
        suppressionNotes.push('low_human_high_automation')
      if (providerDomainFlag && dominantDomainRatio > 0.8 && outboundContinuityScore < 55)
        suppressionNotes.push('provider_domain_dominance')
      if (clamp(graphDensityProxy, 0, 1.2) < 0.18 && outboundContinuityScore < 48)
        suppressionNotes.push('weak_graph_structure')
      if (toolLikeBundleCount / Math.max(1, bundles.length) > 0.55)
        contaminationNotes.push('tool_or_system_heavy')
      if (automationContaminationScore >= 52) contaminationNotes.push('automation_contamination')

      if (suppressionNotes.length > 0) {
        if (suppressionNotes.includes('provider_domain_dominance')) {
          domainDominanceSuppressionCount += 1
        }
        suppressedCommunities.push({
          seed_type:
            community.emails.length > 1 ? 'communication_community' : 'outbound_partner_cluster',
          reason: suppressionNotes[0],
          suppression_notes: suppressionNotes,
          contamination_notes: contaminationNotes,
          bundle_count: bundles.length,
          communication_community_score: Number(communicationCommunityScore.toFixed(2)),
          dominant_domain_ratio: Number(dominantDomainRatio.toFixed(4)),
          dominant_counterparty_ratio: Number(dominantCounterpartyRatio.toFixed(4)),
          emails: community.emails.slice(0, 4),
        })
        continue
      }

      let organizationalOwnerCandidate: string | null = null
      let organizationalOwnerConfidence = 0
      let ownerExtractionSource = 'none'
      if (existingHatAlignmentScore >= 42 && overlappingHatIds.size > 0) {
        const matchedHat = input.knownHats.find((hat) => overlappingHatIds.has(hat.id))
        if (matchedHat) {
          organizationalOwnerCandidate = matchedHat.name
          organizationalOwnerConfidence = clamp(68 + existingHatAlignmentScore * 0.22, 0, 100)
          ownerExtractionSource = 'existing_hat_prior'
        }
      }
      if (!organizationalOwnerCandidate) {
        const anchorOwnerCandidate = pickCommunityAnchorLabel(3)
        const entityOwnerCandidate = pickBestLabel(entities, 4, 'entity')
        const strongAnchorOwner = anchorOwnerCandidate || entityOwnerCandidate
        const ownerToken = sanitizeKeyword(strongAnchorOwner || '')
        const ownerAnchorSupport = anchors
          .filter((entry) => {
            const value = sanitizeKeyword(entry.value)
            return value.includes(ownerToken) || ownerToken.includes(value)
          })
          .reduce((sum, entry) => sum + entry.count, 0)
        const ownerDomainSupport = domains
          .filter((entry) => {
            const root = sanitizeKeyword(normalizeDomainOwnerLabel(entry.value) || '')
            if (!root) return false
            return root.includes(ownerToken.replace(/\s+/g, '')) || ownerToken.includes(root)
          })
          .reduce((sum, entry) => sum + entry.count, 0)
        const entityOnlyOwner = !anchorOwnerCandidate && Boolean(entityOwnerCandidate)
        const entityOnlyStrongEnough =
          ownerAnchorSupport >= 2 ||
          ownerDomainSupport >= 3 ||
          existingHatAlignmentScore >= 48 ||
          (outboundContinuityScore >= 62 &&
            relationshipCoherenceScore >= 54 &&
            counterparties.length >= 3 &&
            bundles.length >= 4)
        if (strongAnchorOwner && (!entityOnlyOwner || entityOnlyStrongEnough)) {
          organizationalOwnerCandidate = strongAnchorOwner
          organizationalOwnerConfidence = clamp(
            communicationCommunityScore * 0.44 +
              relationshipCoherenceScore * 0.24 +
              anchorStabilityScore * 0.2 +
              clamp(ownerAnchorSupport * 4, 0, 16) +
              (hasOrganizationHint(strongAnchorOwner) ? 8 : 0),
            0,
            100
          )
          ownerExtractionSource = 'organization_anchor'
        }
      }
      if (!organizationalOwnerCandidate) {
        const businessDomain = domains.find(
          (entry) =>
            !GENERIC_DOMAIN_STOPLIST.has(entry.value) && !isProviderOrPlatformDomain(entry.value)
        )
        const domainOwner = normalizeDomainOwnerLabel(businessDomain?.value || null)
        const singleTokenDomainOwner =
          (domainOwner || '').trim().split(/\s+/g).filter(Boolean).length === 1 &&
          !hasOrganizationHint(domainOwner || '')
        const domainToken = sanitizeKeyword(domainOwner || '')
        const domainCorroborated =
          communicationCommunityScore >= 55 &&
          relationshipCoherenceScore >= 45 &&
          !providerDomainFlag &&
          !isLikelyContactLabel(domainOwner || '') &&
          (counterparties.length >= 2 || bundles.length >= 4) &&
          !!domainOwner &&
          isStrongOwnerLabel(domainOwner) &&
          (!singleTokenDomainOwner ||
            (outboundContinuityScore >= 70 &&
              repliedEdgeCount >= 2 &&
              humanBundleShare >= 0.52 &&
              dominantDomainRatio <= 0.45)) &&
          (anchors.some((entry) => sanitizeKeyword(entry.value).includes(domainToken)) ||
            entities.some((entry) => sanitizeKeyword(entry.value).includes(domainToken)) ||
            dominantDomainRatio >= 0.25)
        if (businessDomain && domainOwner && domainCorroborated) {
          organizationalOwnerCandidate = domainOwner
          organizationalOwnerConfidence = clamp(
            communicationCommunityScore * 0.42 +
              relationshipCoherenceScore * 0.26 +
              (100 - automationContaminationScore) * 0.12 +
              (1 - dominantDomainRatio) * 100 * 0.12,
            0,
            100
          )
          ownerExtractionSource = 'domain_corroborated'
        }
      }
      if (organizationalOwnerCandidate) {
        const ownerTokenCount = organizationalOwnerCandidate
          .trim()
          .split(/\s+/g)
          .filter(Boolean).length
        const weakSingleTokenOwner =
          ownerTokenCount === 1 &&
          !hasOrganizationHint(organizationalOwnerCandidate) &&
          ownerExtractionSource !== 'existing_hat_prior'
        const weakSingleTokenNeedsStrongerEvidence =
          dominantDomainRatio > 0.6 ||
          bundles.length < 35 ||
          outboundContinuityScore < 65 ||
          relationshipCoherenceScore < 60
        if (
          weakSingleTokenOwner &&
          existingHatAlignmentScore < 42 &&
          weakSingleTokenNeedsStrongerEvidence
        ) {
          organizationalOwnerConfidence = Math.min(organizationalOwnerConfidence, 47)
          if (ownerExtractionSource === 'organization_anchor') {
            ownerExtractionSource = 'weak_single_token_owner'
          }
        }
      }

      const supportScores: Record<SupportView, number> = {
        graph: communicationCommunityScore,
        anchor: anchorStabilityScore,
        behavior: outboundContinuityScore,
        temporal: temporalCoherenceScore,
      }
      const primarySupportView = (Object.entries(supportScores).sort(
        (a, b) => b[1] - a[1]
      )[0]?.[0] || 'graph') as SupportView

      let proposedName: string | null = null
      let namingSource = 'fallback'
      let nameQuality: NameQuality = 'weak'
      if (communicationCommunityScore >= 58 && existingHatAlignmentScore >= 45) {
        const exact = input.knownHats.find((hat) => overlappingHatIds.has(hat.id))
        if (exact) {
          proposedName = exact.name
          namingSource = 'existing_hat_exact'
          nameQuality = 'exact'
        }
      }

      if (!proposedName && organizationalOwnerCandidate && organizationalOwnerConfidence >= 52) {
        proposedName = organizationalOwnerCandidate
        namingSource = `owner_${ownerExtractionSource}`
        nameQuality = ownerExtractionSource === 'existing_hat_prior' ? 'exact' : 'good'
      }

      if (!proposedName) {
        const anchorCandidate = pickCommunityAnchorLabel(2) || pickBestLabel(entities, 3, 'entity')
        const singleTokenAnchorName =
          (anchorCandidate || '').trim().split(/\s+/g).filter(Boolean).length === 1 &&
          !hasOrganizationHint(anchorCandidate || '')
        const anchorNameAllowed =
          Boolean(anchorCandidate) &&
          !isLikelyContactLabel(anchorCandidate || '') &&
          (!singleTokenAnchorName ||
            (existingHatAlignmentScore >= 35 &&
              outboundContinuityScore >= 68 &&
              relationshipCoherenceScore >= 56 &&
              repliedEdgeCount >= 2 &&
              humanBundleShare >= 0.5))
        if (anchorCandidate && anchorNameAllowed) {
          proposedName = anchorCandidate
          namingSource = 'community_anchor'
          nameQuality = 'good'
        }
      }

      if (!proposedName) {
        const bestBusinessDomain = domains.find(
          (entry) =>
            !GENERIC_DOMAIN_STOPLIST.has(entry.value) && !isProviderOrPlatformDomain(entry.value)
        )
        const candidate = normalizeDomainOwnerLabel(bestBusinessDomain?.value || null)
        const strictDomainFallback =
          communicationCommunityScore >= 88 &&
          relationshipCoherenceScore >= 72 &&
          dominantDomainRatio <= 0.58 &&
          !providerDomainFlag &&
          !isLikelyContactLabel(candidate || '')
        if (candidate && isStrongOwnerLabel(candidate) && strictDomainFallback) {
          proposedName = candidate
          namingSource = 'community_domain_fallback_strict'
          nameQuality = 'good'
        }
      }

      if (proposedName && isWeakSingleTokenLabel(proposedName)) {
        proposedName = null
        namingSource = 'fallback'
        nameQuality = 'weak'
        namingRejectionCount += 1
      }

      const genericityWarning = !proposedName || this.isGenericName(proposedName)
      if (!proposedName || genericityWarning) {
        proposedName = `Work Context ${fallbackIndex}`
        namingSource = 'fallback'
        nameQuality = 'weak'
        fallbackIndex += 1
        namingRejectionCount += 1
      }

      let confidenceBand: 'high' | 'medium' | 'low' =
        candidateQualityScore >= 76 && bundles.length >= 4
          ? 'high'
          : candidateQualityScore >= 54
            ? 'medium'
            : 'low'
      if (nameQuality === 'weak' && confidenceBand === 'high') confidenceBand = 'medium'
      if (organizationalOwnerConfidence < 48 && confidenceBand === 'high') confidenceBand = 'medium'
      if (organizationalOwnerConfidence < 35 && confidenceBand === 'medium') confidenceBand = 'low'

      const ambiguityNotes: string[] = []
      const residualReasons: string[] = []
      if (confidenceBand === 'low') {
        ambiguityNotes.push('Low community confidence. Manual review recommended.')
        residualReasons.push('low_candidate_quality')
      }
      if (overlappingHatIds.size > 1) {
        ambiguityNotes.push('Community overlaps with multiple existing hats.')
        residualReasons.push('multi_hat_overlap')
      }
      if (dominantCounterpartyRatio > 0.72 && community.emails.length <= 2) {
        ambiguityNotes.push('Community is concentrated on few counterparties.')
        residualReasons.push('counterparty_concentration')
      }
      if (dominantDomainRatio > 0.75 && providerDomainFlag) {
        ambiguityNotes.push('Strong provider/platform domain influence detected.')
        residualReasons.push('provider_domain_dominance')
      }
      if (temporalCoherenceScore < 45) {
        ambiguityNotes.push('Time segmentation is weak and may represent mixed contexts.')
        residualReasons.push('temporal_mixed_context')
      }

      const ambiguityLevel: 'low' | 'medium' | 'high' =
        residualReasons.length >= 3 ? 'high' : residualReasons.length >= 1 ? 'medium' : 'low'
      const residualFlag = confidenceBand === 'low' || namingSource === 'fallback'
      const rationale =
        `Detected a recurring work community from ${bundles.length} retained bundles.` +
        ` Primary support: ${primarySupportView}.` +
        ` Owner source: ${ownerExtractionSource}.` +
        ` Domains are secondary evidence only.`

      drafts.push({
        id: crypto.randomUUID(),
        run_id: input.runId,
        tenant_id: input.tenantId,
        user_id: input.userId,
        proposed_name: proposedName,
        confidence_band: confidenceBand,
        bundle_count: bundles.length,
        bundle_share: retainedCount > 0 ? bundles.length / retainedCount : 0,
        key_entities_json: entities,
        key_counterparties_json: counterparties,
        key_anchor_phrases_json: anchors,
        rationale,
        ambiguity_notes_json: ambiguityNotes,
        candidate_quality_score: Number(candidateQualityScore.toFixed(2)),
        relationship_coherence_score: Number(relationshipCoherenceScore.toFixed(2)),
        anchor_stability_score: Number(anchorStabilityScore.toFixed(2)),
        temporal_coherence_score: Number(temporalCoherenceScore.toFixed(2)),
        automation_contamination_score: Number(automationContaminationScore.toFixed(2)),
        existing_hat_alignment_score: Number(existingHatAlignmentScore.toFixed(2)),
        ambiguity_level: ambiguityLevel,
        name_quality: nameQuality,
        naming_source: namingSource,
        genericity_warning: genericityWarning,
        overlapping_existing_hat_ids_json: Array.from(overlappingHatIds).slice(0, 10),
        residual_reason_json: residualReasons,
        residual_flag: residualFlag,
        communication_community_score: Number(communicationCommunityScore.toFixed(2)),
        seed_type:
          community.emails.length > 1 ? 'communication_community' : 'outbound_partner_cluster',
        primary_support_view: primarySupportView,
        dominant_domain_ratio: Number(dominantDomainRatio.toFixed(4)),
        dominant_counterparty_ratio: Number(dominantCounterpartyRatio.toFixed(4)),
        outbound_continuity_score: Number(outboundContinuityScore.toFixed(2)),
        graph_node_count: graphNodeCount,
        graph_edge_count_proxy: Number(clamp(graphDensityProxy, 0, 2).toFixed(4)),
        suppression_notes_json: [],
        contamination_notes_json: contaminationNotes,
        organizational_owner_candidate: organizationalOwnerCandidate,
        organizational_owner_confidence: Number(organizationalOwnerConfidence.toFixed(2)),
        suspicion_class: suspicionClass,
        shared_counterparty_overlap_score: Number(sharedCounterpartyOverlapScore.toFixed(2)),
        multi_hat_support_notes_json: multiHatSupportNotes,
        ai_candidate_adjudication_json: null,
        ai_owner_extraction_json: null,
        language_hint: dominantCommunityLanguage,
      })
    }

    const sortedCandidates = drafts
      .sort((a, b) => {
        if (b.candidate_quality_score !== a.candidate_quality_score)
          return b.candidate_quality_score - a.candidate_quality_score
        if (b.communication_community_score !== a.communication_community_score)
          return b.communication_community_score - a.communication_community_score
        return b.bundle_count - a.bundle_count
      })
      .slice(0, 14)

    return {
      candidates: sortedCandidates,
      diagnostics: {
        communities_total: communities.length,
        communities_surfaced: sortedCandidates.length,
        communities_suppressed: suppressedCommunities.length,
        naming_rejection_count: namingRejectionCount,
        domain_dominance_suppression_count: domainDominanceSuppressionCount,
        mega_cluster_split_count: megaClusterSplitCount,
        suppressed_communities_preview: suppressedCommunities.slice(0, 25),
        graph_nodes_total: nodeByEmail.size,
        graph_nodes_eligible: eligibleNodes.size,
      },
    }
  }

  private isGenericName(name: string): boolean {
    const norm = sanitizeKeyword(name).replace(/\s+/g, ' ').trim()
    if (!norm) return true
    if (isWeakSingleTokenLabel(norm)) return true
    if (isLikelyContactLabel(norm)) return true
    if (containsAny(norm, PROVIDER_OR_PLATFORM_DOMAIN_TOKENS)) return true
    const tokens = norm.split(' ')
    if (tokens.length === 1 && GENERIC_NAME_BLOCKLIST.has(tokens[0])) return true
    if (GENERIC_NAME_BLOCKLIST.has(norm)) return true
    if (/^(19|20)\d{2}$/.test(norm)) return true
    if (tokens.length > 5) return true
    if (LOW_VALUE_GENERIC_TERMS.has(norm)) return true
    return false
  }

  private async adjudicateSuspiciousBundles(input: {
    tenantId: string
    userId: string
    aiMode: AiMode
    runtimeAuth: RuntimeAuth | null
    tokenBudget: number
    mailScanCoverage: Record<string, unknown>
    bundles: BundleAccumulator[]
    onProgress?: (state: {
      processed: number
      total: number
      usedTokens: number
      calls: number
    }) => Promise<void>
  }): Promise<Record<string, unknown>> {
    const suspiciousBundles = input.bundles.filter((bundle) => bundle.suspicion_flags.length > 0)
    const borderlineBundles = suspiciousBundles.filter(
      (bundle) =>
        bundle.suspicion_flags.includes('ambiguous') ||
        bundle.suspicion_flags.includes('generic_like') ||
        (bundle.retained_for_discovery && bundle.bundle_relevance_score < 74) ||
        (!bundle.retained_for_discovery && bundle.bundle_relevance_score >= 34)
    )
    const aiScope = (borderlineBundles.length > 0 ? borderlineBundles : suspiciousBundles).sort(
      (a, b) => Math.abs(60 - a.bundle_relevance_score) - Math.abs(60 - b.bundle_relevance_score)
    )
    if (input.tokenBudget <= 0) {
      return {
        enabled: false,
        reason: 'token_budget_exhausted',
        suspicious_bundle_count: suspiciousBundles.length,
        ai_scope_bundle_count: 0,
        adjudicated_bundle_count: 0,
      }
    }
    const maxAdjudications = Math.min(
      aiScope.length,
      Math.max(1, Math.floor(input.tokenBudget / 3000))
    )
    const adjudicationQueue = aiScope.slice(0, maxAdjudications)

    if (input.onProgress) {
      await input.onProgress({
        processed: 0,
        total: adjudicationQueue.length,
        usedTokens: 0,
        calls: 0,
      })
    }

    if (input.aiMode !== 'hybrid') {
      return {
        enabled: false,
        reason: 'deterministic_mode',
        suspicious_bundle_count: suspiciousBundles.length,
        ai_scope_bundle_count: adjudicationQueue.length,
        adjudicated_bundle_count: 0,
      }
    }
    if (!input.runtimeAuth) {
      return {
        enabled: false,
        reason: 'no_runtime_ai_key',
        suspicious_bundle_count: suspiciousBundles.length,
        ai_scope_bundle_count: adjudicationQueue.length,
        adjudicated_bundle_count: 0,
      }
    }
    if (adjudicationQueue.length === 0) {
      return {
        enabled: true,
        reason: 'no_suspicious_bundles',
        suspicious_bundle_count: suspiciousBundles.length,
        ai_scope_bundle_count: 0,
        adjudicated_bundle_count: 0,
      }
    }

    const ai = createAIService({
      tenantId: input.tenantId,
      actorUserId: input.userId,
      workload: 'hat.discovery.bundle_adjudication',
      runtimeKey: 'hat.discovery.bundle_adjudication',
      model: input.runtimeAuth.model,
      provider: input.runtimeAuth.provider,
      resolvedProvider: input.runtimeAuth.providerName,
      credentialId: input.runtimeAuth.credentialId,
      thinking: input.runtimeAuth.thinking,
      apiKey: input.runtimeAuth.apiKey,
      maxTokens: 420,
      ...(input.runtimeAuth.baseURL ? { baseURL: input.runtimeAuth.baseURL } : {}),
    })

    let usedTokens = 0
    let adjudicated = 0
    let upgraded = 0
    let suppressed = 0
    let timeoutCount = 0
    let processed = 0
    const startedAtMs = Date.now()

    for (const bundle of adjudicationQueue) {
      if (Date.now() - startedAtMs > HAT_DISCOVERY_MAX_AI_STAGE_MS) {
        break
      }
      const languageHint = detectLanguage(
        `${bundle.sample_subjects.join(' ')} ${bundle.sample_snippets.join(' ')}`
      )
      const payload = {
        mail_scan_coverage: input.mailScanCoverage,
        bundle_type: bundle.bundle_type,
        suspicion_flags: bundle.suspicion_flags,
        human_exchange_score: bundle.human_exchange_score,
        outbound_partner_score: bundle.outbound_partner_score,
        relationship_density_score: bundle.relationship_density_score,
        sender_reputation_score: bundle.sender_reputation_score,
        automation_ratio: bundle.automation_ratio,
        one_way_ratio: bundle.one_way_ratio,
        unique_counterparties_count: bundle.unique_counterparties_count,
        domain_role_class: bundle.domain_role_class,
        sender_role_class: bundle.sender_role_class,
        retained_for_discovery: bundle.retained_for_discovery,
        summary: this.buildTextSummary(bundle).slice(0, 1200),
        language_hint: languageHint,
      }

      const estimated = estimateTokenCount(payload) + 250
      if (usedTokens + estimated > input.tokenBudget) {
        break
      }

      try {
        const result = await withTimeout(
          ai.chatCompletion(
            [
              {
                role: 'system',
                content:
                  'You adjudicate suspicious Step 0 mailbox bundles. Keep output in the provided language_hint. Return strict JSON only with keys: adjudication, confidence, rationale, suspicion_class. adjudication must be one of: likely_real_work_bundle, likely_tool_noise, likely_payment_stream, likely_system_stream, ambiguous.',
              },
              { role: 'user', content: JSON.stringify(payload) },
            ],
            { type: 'project', id: 'hat_discovery_bundle_adjudication' },
            'structure'
          ),
          HAT_DISCOVERY_AI_TIMEOUT_MS,
          'ai_timeout'
        )
        const parsed = this.extractJsonObject(result.content)
        const adjudication =
          parsed.adjudication === 'likely_real_work_bundle' ||
          parsed.adjudication === 'likely_tool_noise' ||
          parsed.adjudication === 'likely_payment_stream' ||
          parsed.adjudication === 'likely_system_stream'
            ? parsed.adjudication
            : 'ambiguous'
        const confidence = clamp(Number(parsed.confidence || 0), 0, 100)
        const suspicionClass =
          parsed.suspicion_class === 'vendor_like' ||
          parsed.suspicion_class === 'payment_like' ||
          parsed.suspicion_class === 'infra_like' ||
          parsed.suspicion_class === 'system_like' ||
          parsed.suspicion_class === 'marketing_like' ||
          parsed.suspicion_class === 'generic_like'
            ? parsed.suspicion_class
            : 'ambiguous'
        const rationale =
          typeof parsed.rationale === 'string' ? parsed.rationale.trim().slice(0, 300) : null

        bundle.ai_bundle_adjudication_json = {
          adjudication,
          confidence,
          suspicion_class: suspicionClass,
          rationale,
          language_hint: languageHint,
          language_enforced: true,
        }
        if (confidence >= 55) {
          bundle.likely_real_work_bundle = adjudication === 'likely_real_work_bundle'
        }

        const deterministicHardNegative =
          bundle.spam_noise_score >= 88 ||
          bundle.bundle_type === 'marketing_bulk' ||
          (bundle.bundle_type === 'automation_receipt' && bundle.automation_ratio >= 0.85)

        if (!deterministicHardNegative && confidence >= 70) {
          if (adjudication === 'likely_real_work_bundle' && !bundle.retained_for_discovery) {
            bundle.retained_for_discovery = true
            bundle.exclusion_reasons = bundle.exclusion_reasons.filter(
              (reason) => !['suspicion_gate', 'weak_relationship_gate'].includes(reason)
            )
            bundle.retention_reasons.push('ai_adjudication_upgraded')
            upgraded += 1
          }
          if (
            (adjudication === 'likely_tool_noise' ||
              adjudication === 'likely_payment_stream' ||
              adjudication === 'likely_system_stream') &&
            bundle.retained_for_discovery
          ) {
            bundle.retained_for_discovery = false
            bundle.exclusion_reasons.push('ai_adjudication_suppressed')
            suppressed += 1
          }
        }

        usedTokens +=
          typeof result.usage?.total_tokens === 'number'
            ? Math.max(1, result.usage.total_tokens)
            : estimated
        adjudicated += 1
      } catch {
        timeoutCount += 1
        usedTokens += estimated
      } finally {
        processed += 1
        if (input.onProgress && (processed === adjudicationQueue.length || processed % 3 === 0)) {
          await input.onProgress({
            processed,
            total: adjudicationQueue.length,
            usedTokens,
            calls: adjudicated,
          })
        }
      }
    }

    return {
      enabled: true,
      model: input.runtimeAuth.model,
      provider_name: input.runtimeAuth.providerName,
      suspicious_bundle_count: suspiciousBundles.length,
      ai_scope_bundle_count: adjudicationQueue.length,
      adjudicated_bundle_count: adjudicated,
      upgraded_bundle_count: upgraded,
      suppressed_bundle_count: suppressed,
      timed_out_bundle_count: timeoutCount,
      stage_time_limited: Date.now() - startedAtMs > HAT_DISCOVERY_MAX_AI_STAGE_MS,
      estimated_tokens_used: usedTokens,
      token_budget: input.tokenBudget,
    }
  }

  private async adjudicateCandidatesWithAi(input: {
    tenantId: string
    userId: string
    aiMode: AiMode
    runtimeAuth: RuntimeAuth | null
    tokenBudget: number
    mailScanCoverage: Record<string, unknown>
    candidates: CandidateDraft[]
    languageHint: 'de' | 'en' | 'unknown'
    onProgress?: (state: {
      processed: number
      total: number
      usedTokens: number
      calls: number
    }) => Promise<void>
  }): Promise<Record<string, unknown> & { candidates: CandidateDraft[] }> {
    const suspiciousCandidates = input.candidates.filter(
      (candidate) =>
        candidate.suspicion_class !== null ||
        candidate.automation_contamination_score >= 35 ||
        candidate.organizational_owner_confidence < 62 ||
        candidate.suppression_notes_json.length > 0
    )
    if (input.tokenBudget <= 0) {
      return {
        enabled: false,
        reason: 'token_budget_exhausted',
        token_budget: input.tokenBudget,
        estimated_tokens_used: 0,
        adjudicated_candidates: 0,
        ai_scope_candidate_count: 0,
        candidates: input.candidates,
      }
    }
    const maxAdjudications = Math.min(
      suspiciousCandidates.length,
      Math.max(1, Math.floor(input.tokenBudget / 4500))
    )
    const adjudicationQueue = suspiciousCandidates.slice(0, maxAdjudications)
    if (input.onProgress) {
      await input.onProgress({
        processed: 0,
        total: adjudicationQueue.length,
        usedTokens: 0,
        calls: 0,
      })
    }

    if (input.aiMode !== 'hybrid' || input.candidates.length === 0) {
      return {
        enabled: false,
        reason: 'deterministic_mode',
        token_budget: input.tokenBudget,
        estimated_tokens_used: 0,
        adjudicated_candidates: 0,
        ai_scope_candidate_count: adjudicationQueue.length,
        candidates: input.candidates,
      }
    }
    if (!input.runtimeAuth) {
      return {
        enabled: false,
        reason: 'no_runtime_ai_key',
        token_budget: input.tokenBudget,
        estimated_tokens_used: 0,
        adjudicated_candidates: 0,
        ai_scope_candidate_count: adjudicationQueue.length,
        candidates: input.candidates,
      }
    }

    const ai = createAIService({
      tenantId: input.tenantId,
      actorUserId: input.userId,
      workload: 'hat.discovery.candidate_adjudication',
      runtimeKey: 'hat.discovery.candidate_adjudication',
      model: input.runtimeAuth.model,
      provider: input.runtimeAuth.provider,
      resolvedProvider: input.runtimeAuth.providerName,
      credentialId: input.runtimeAuth.credentialId,
      thinking: input.runtimeAuth.thinking,
      apiKey: input.runtimeAuth.apiKey,
      maxTokens: 620,
      ...(input.runtimeAuth.baseURL ? { baseURL: input.runtimeAuth.baseURL } : {}),
    })

    let usedTokens = 0
    let adjudicated = 0
    let suppressed = 0
    let ownerEnriched = 0
    let timeoutCount = 0
    let processed = 0
    const startedAtMs = Date.now()

    for (const candidate of adjudicationQueue) {
      if (Date.now() - startedAtMs > HAT_DISCOVERY_MAX_AI_STAGE_MS) {
        break
      }
      const languageHint = candidate.language_hint || input.languageHint
      const payload = {
        mail_scan_coverage: input.mailScanCoverage,
        proposed_name: candidate.proposed_name,
        confidence_band: candidate.confidence_band,
        suspicion_class: candidate.suspicion_class,
        communication_community_score: candidate.communication_community_score,
        outbound_continuity_score: candidate.outbound_continuity_score,
        relationship_coherence_score: candidate.relationship_coherence_score,
        dominant_domain_ratio: candidate.dominant_domain_ratio,
        dominant_counterparty_ratio: candidate.dominant_counterparty_ratio,
        automation_contamination_score: candidate.automation_contamination_score,
        existing_hat_alignment_score: candidate.existing_hat_alignment_score,
        key_entities: candidate.key_entities_json,
        key_counterparties: candidate.key_counterparties_json,
        key_anchor_phrases: candidate.key_anchor_phrases_json,
        overlapping_existing_hat_ids_json: candidate.overlapping_existing_hat_ids_json,
        organizational_owner_candidate: candidate.organizational_owner_candidate,
        organizational_owner_confidence: candidate.organizational_owner_confidence,
        rationale: candidate.rationale,
        language_hint: languageHint,
      }

      const estimated = estimateTokenCount(payload) + 340
      if (usedTokens + estimated > input.tokenBudget) {
        break
      }

      try {
        const result = await withTimeout(
          ai.chatCompletion(
            [
              {
                role: 'system',
                content:
                  'You adjudicate Step 1 suspicious hat candidates and extract organizational owner. Keep names/rationale in language_hint and do not translate proper nouns. Return strict JSON keys only: legitimacy, legitimacy_confidence, suspicion_class, organizational_owner_candidate, organizational_owner_confidence, proposed_name, name_quality, rationale, ambiguity_notes, multi_hat_support_notes, genericity_warning, should_suppress, accepted_anchor_phrases, rejected_anchor_phrases, initiative_hints. Only keep anchor phrases that are real organization or workstream anchors. Remove self references, reply-header fragments, boilerplate, time fragments, and generic noise.',
              },
              { role: 'user', content: JSON.stringify(payload) },
            ],
            { type: 'project', id: 'hat_discovery_candidate_adjudication' },
            'structure'
          ),
          HAT_DISCOVERY_AI_TIMEOUT_MS,
          'ai_timeout'
        )

        const parsed = this.extractJsonObject(result.content)
        const legitimacy =
          parsed.legitimacy === 'real_hat_candidate' ||
          parsed.legitimacy === 'infra_context' ||
          parsed.legitimacy === 'payment_context' ||
          parsed.legitimacy === 'automation_noise'
            ? parsed.legitimacy
            : 'ambiguous'
        const legitimacyConfidence = clamp(Number(parsed.legitimacy_confidence || 0), 0, 100)
        const suspicionClass =
          parsed.suspicion_class === 'vendor_like' ||
          parsed.suspicion_class === 'payment_like' ||
          parsed.suspicion_class === 'infra_like' ||
          parsed.suspicion_class === 'system_like' ||
          parsed.suspicion_class === 'marketing_like' ||
          parsed.suspicion_class === 'generic_like'
            ? parsed.suspicion_class
            : 'ambiguous'

        candidate.ai_candidate_adjudication_json = {
          legitimacy,
          legitimacy_confidence: legitimacyConfidence,
          suspicion_class: suspicionClass,
          should_suppress: Boolean(parsed.should_suppress),
          accepted_anchor_phrases: Array.isArray(parsed.accepted_anchor_phrases)
            ? parsed.accepted_anchor_phrases
            : [],
          rejected_anchor_phrases: Array.isArray(parsed.rejected_anchor_phrases)
            ? parsed.rejected_anchor_phrases
            : [],
          initiative_hints: Array.isArray(parsed.initiative_hints) ? parsed.initiative_hints : [],
          language_hint: languageHint,
          language_enforced: true,
        }
        candidate.suspicion_class = suspicionClass

        if (Array.isArray(parsed.accepted_anchor_phrases)) {
          const accepted = new Set(
            parsed.accepted_anchor_phrases
              .filter((value: unknown) => typeof value === 'string' && value.trim().length > 0)
              .map((value: unknown) => normalizedPhrase(String(value)))
          )
          const nextAnchors = candidate.key_anchor_phrases_json.filter((entry) =>
            accepted.has(normalizedPhrase(entry.value))
          )
          if (nextAnchors.length > 0) {
            candidate.key_anchor_phrases_json = nextAnchors.slice(0, 8)
          }
        }

        if (
          typeof parsed.organizational_owner_candidate === 'string' &&
          parsed.organizational_owner_candidate.trim().length > 0
        ) {
          const ownerCandidate = parsed.organizational_owner_candidate.trim().slice(0, 140)
          if (!this.isGenericName(ownerCandidate)) {
            candidate.organizational_owner_candidate = ownerCandidate
            candidate.organizational_owner_confidence = clamp(
              Number(
                parsed.organizational_owner_confidence || candidate.organizational_owner_confidence
              ),
              0,
              100
            )
            ownerEnriched += 1
          }
        }

        candidate.ai_owner_extraction_json = {
          organizational_owner_candidate: candidate.organizational_owner_candidate,
          organizational_owner_confidence: candidate.organizational_owner_confidence,
          language_hint: languageHint,
          language_enforced: true,
        }

        if (typeof parsed.proposed_name === 'string' && parsed.proposed_name.trim().length > 0) {
          const nextName = parsed.proposed_name.trim().slice(0, 120)
          const nextNorm = sanitizeKeyword(nextName)
          const ownerNorm = sanitizeKeyword(candidate.organizational_owner_candidate || '')
          const ownerAligned =
            Boolean(ownerNorm) &&
            (nextNorm.includes(ownerNorm) ||
              ownerNorm.includes(nextNorm) ||
              nextNorm.replace(/\s+/g, '').includes(ownerNorm.replace(/\s+/g, '')) ||
              ownerNorm.replace(/\s+/g, '').includes(nextNorm.replace(/\s+/g, '')))
          const tokenCount = nextNorm.split(' ').filter(Boolean).length
          const aiNameAccepted =
            !this.isGenericName(nextName) &&
            tokenCount <= 4 &&
            (hasOrganizationHint(nextName) ||
              ownerAligned ||
              candidate.existing_hat_alignment_score >= 45)
          if (aiNameAccepted) {
            candidate.proposed_name = nextName
          }
        }
        if (
          parsed.name_quality === 'exact' ||
          parsed.name_quality === 'good' ||
          parsed.name_quality === 'weak'
        ) {
          candidate.name_quality = parsed.name_quality
        }
        if (typeof parsed.rationale === 'string' && parsed.rationale.trim().length > 0) {
          candidate.rationale = parsed.rationale.trim().slice(0, 1200)
        }
        if (Array.isArray(parsed.ambiguity_notes)) {
          candidate.ambiguity_notes_json = parsed.ambiguity_notes
            .filter((value) => typeof value === 'string' && value.trim().length > 0)
            .map((value) => String(value).trim().slice(0, 240))
            .slice(0, 6)
        }
        if (Array.isArray(parsed.multi_hat_support_notes)) {
          candidate.multi_hat_support_notes_json = parsed.multi_hat_support_notes
            .filter((value) => typeof value === 'string' && value.trim().length > 0)
            .map((value) => String(value).trim().slice(0, 240))
            .slice(0, 8)
        }
        if (typeof parsed.genericity_warning === 'boolean') {
          candidate.genericity_warning = parsed.genericity_warning
        }

        if (
          Boolean(parsed.should_suppress) &&
          legitimacy !== 'real_hat_candidate' &&
          legitimacyConfidence >= 70
        ) {
          candidate.suppression_notes_json.push('ai_suppressed_suspicious_candidate')
          suppressed += 1
        }

        if (legitimacy === 'real_hat_candidate' && legitimacyConfidence >= 65) {
          candidate.candidate_quality_score = clamp(candidate.candidate_quality_score + 6, 0, 100)
        }
        if (legitimacy !== 'real_hat_candidate' && legitimacyConfidence >= 65) {
          candidate.candidate_quality_score = clamp(candidate.candidate_quality_score - 8, 0, 100)
          candidate.automation_contamination_score = clamp(
            candidate.automation_contamination_score + 8,
            0,
            100
          )
        }

        usedTokens +=
          typeof result.usage?.total_tokens === 'number'
            ? Math.max(1, result.usage.total_tokens)
            : estimated
        adjudicated += 1
      } catch {
        timeoutCount += 1
        usedTokens += estimated
      } finally {
        processed += 1
        if (input.onProgress && (processed === adjudicationQueue.length || processed % 2 === 0)) {
          await input.onProgress({
            processed,
            total: adjudicationQueue.length,
            usedTokens,
            calls: adjudicated,
          })
        }
      }
    }

    const filtered = input.candidates.filter(
      (candidate) =>
        !candidate.suppression_notes_json.includes('ai_suppressed_suspicious_candidate')
    )

    return {
      enabled: true,
      model: input.runtimeAuth.model,
      provider_name: input.runtimeAuth.providerName,
      model_source: input.runtimeAuth.modelSource,
      token_budget: input.tokenBudget,
      estimated_tokens_used: usedTokens,
      adjudicated_candidates: adjudicated,
      ai_scope_candidate_count: adjudicationQueue.length,
      suppressed_candidates: suppressed,
      owner_enriched_candidates: ownerEnriched,
      timed_out_candidate_count: timeoutCount,
      stage_time_limited: Date.now() - startedAtMs > HAT_DISCOVERY_MAX_AI_STAGE_MS,
      language_hint: input.languageHint,
      language_enforced: true,
      candidates: filtered,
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
      throw new Error('AI refinement did not return valid JSON')
    }
    return JSON.parse(cleaned.slice(start, end + 1)) as Record<string, any>
  }

  private async resolveModelRuntimeAuth(
    userId: string,
    tenantId: string
  ): Promise<RuntimeAuth | null> {
    try {
      const { execution: runtime } = await persistentAIWorkloadResolver.resolve({
        workload: 'hat.discovery',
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

export const hatDiscoveryService = new HatDiscoveryService()
export { StepNotAvailableError }
