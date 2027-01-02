'use client'

import { useDeferredValue, useEffect, useMemo, useRef, useState, useTransition } from 'react'
import { unstable_batchedUpdates } from 'react-dom'
import Link from 'next/link'
import { useParams, useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'

import { ActionableEmptyState } from '@/components/ux/ActionableEmptyState'
import { DataScopeBadgeRow } from '@/components/ux/DataScopeBadgeRow'
import { RunStatusPanel } from '@/components/ux/RunStatusPanel'
import { HatSuggestionPanel } from '@/components/hats/HatSuggestionPanel'
import { HatMailAccountPreferencesCard } from '@/components/hats/HatMailAccountPreferencesCard'
import { EntityKnowledgePanel } from '@/components/knowledge/EntityKnowledgePanel'
import {
  readSentContactBlocked,
  SentContactBlockedList,
  type SentContactBlockedEntry,
} from './sent-contact-blocked'

import type { Hat } from '@/types/hats'
import styles from './hat-detail.module.css'
import { getAuthHeaders } from '@/lib/auth-utils'
import { getApiBaseUrl } from '@/lib/api-config'
import { getCurrentTenantId } from '@/lib/api/current-tenant'
import { getAvailableModelsForUser, type AvailableModel } from '@/lib/api/settings-email-triage'
import { assetsAPI, type AssetListItem } from '@/lib/api/assets'
import { getAutomations, type AutomationListItem } from '@/lib/api/automations'
import {
  getHatFilterProfile,
  getHatSentMailOnboardingState,
  updateHatSentMailOnboardingState,
  type HatSentMailOnboardingState,
} from '@/lib/api/hat-suggestions'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Alert,
  AlertDescription,
  AlertDialog,
  AlertDialogContent,
  Badge,
  Button,
  Card,
  Checkbox,
  CodeBlock,
  Combobox,
  Field,
  Input,
  Label,
  PageHeader,
  PanelCard,
  SaraIcon,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  StatTile,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Textarea,
  type InputProps,
} from '@/design-system'
import {
  ensureHatOnboardingResearchV2Template,
  ensureHatSentContactIntelligenceV1Template,
  ensureHatSentMailOnboardingV1Template,
  getWorkflowRunDetails,
  type WorkflowRunDetails,
  runWorkflow,
} from '@/lib/api/workflows'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

type HatEntityType =
  | 'contact'
  | 'person'
  | 'company'
  | 'project'
  | 'task'
  | 'note'
  | 'email_thread'
  | 'calendar_event'
  | 'interaction'

type HatLinkRow = {
  id: string
  entity_type: HatEntityType
  entity_id: string
  tag: string | null
  created_at: string
}

type ContactDirectoryRow = {
  id: string
  first_name?: string | null
  last_name?: string | null
  name?: string | null
  email?: string | null
  contacts?: {
    email?: string | null
    [key: string]: unknown
  } | null
}

type CompanyDirectoryRow = {
  id: string
  name?: string | null
}

type HatResearchEvidence = {
  id: string
  source_domain: string | null
  source_url: string | null
  source_type: string
  subject_type: string
  summary: string | null
  confidence: number | null
  created_at: string
}

type HatResearchReport = {
  id: string
  created_at: string
  status: string
  quality_json: Record<string, unknown>
  report_json: Record<string, unknown>
  evidence_count: number
  evidence_preview: HatResearchEvidence[]
}

type MandateProfile = {
  identity: {
    user_first_name: string | null
    user_last_name: string | null
    title_before: string | null
    title_after: string | null
    hat_email: string | null
    gender: 'male' | 'female' | 'diverse' | null
    birthday: string | null
    person_linkedin: string | null
    person_links: Array<{ label: string; url: string }>
    person_sources: string[]
    company: {
      company_id: string | null
      legal_name: string
      brand_name: string | null
      website: string | null
      industry: string | null
      linkedin: string | null
      links: Array<{ label: string; url: string }>
      sources: string[]
    }
    role: {
      title: string
    }
  } | null
  goals: {
    now_90d: Array<{
      goal: string
      metric: string | null
      definition: string | null
      target: string | null
      cadence: 'weekly' | 'monthly' | 'quarterly' | null
      deadline: string | null
    }>
    year: Array<{
      goal: string
      metric: string | null
      definition: string | null
      target: string | null
      cadence: 'weekly' | 'monthly' | 'quarterly' | null
      deadline: string | null
    }>
    period_goals: Array<{
      period_type: 'month' | 'quarter' | 'year' | 'three_years' | 'custom'
      end_date: string | null
      goals: Array<{
        goal: string
        metric: string | null
        definition: string | null
        target: string | null
        cadence: 'weekly' | 'monthly' | 'quarterly' | null
        deadline: string | null
      }>
    }>
  } | null
  constraints: {
    constraints: string[]
    do_not_touch: Array<{ system: string; reason: string }>
  } | null
  operating_model: {
    initiatives: Array<{
      name: string
      purpose_internal: string | null
      problem_external: string | null
      target_outcome: string | null
      target_date: string | null
      briefing: string | null
    }>
    workflows: {
      intake: string
      triage_rules: string[]
      approval_rules: string[]
      default_templates: string[]
    }
    stakeholders: Array<{
      person_id: string | null
      name: string
      role: string
      influence: 'low' | 'medium' | 'high'
      comms_style: 'direct' | 'formal' | 'async' | 'sync'
    }>
  } | null
  sources: {
    folders: string[]
    docs: string[]
    systems: string[]
    urls: string[]
  } | null
}

type AutonomyLevel = 'manual' | 'supervised' | 'semi' | 'auto'
type MandateSection = 'identity' | 'goals' | 'constraints' | 'operating_model' | 'sources'
type SentMailOnboardingWindow = '6m' | '1y' | '2y' | '3y' | 'all'
type AccountScope = 'primary' | 'all'
type CandidateStatus = 'pending' | 'accepted' | 'rejected' | 'merged'
type CandidateNameParse = {
  title_before?: string | null
  first_name?: string | null
  last_name?: string | null
  title_after?: string | null
  confidence?: number | null
  requires_review?: boolean
  reasons?: string[]
  source?: string | null
}
type SentContactCandidate = {
  id: string
  email_norm: string
  display_name: string | null
  company_name: string | null
  outbound_count: number
  inbound_count: number
  last_subject: string | null
  status: CandidateStatus
  suggested_contact_id: string | null
  suggested_contact_name: string | null
  source_json?: Record<string, unknown> | null
  name_parse?: CandidateNameParse | null
  updated_at: string
}

type WorkflowRunStatus =
  | 'queued'
  | 'running'
  | 'success'
  | 'partial'
  | 'failed'
  | 'blocked'
  | 'unknown'
type HatMailPreferencesResponse = {
  preference: {
    prefer_provider_primary: boolean
    preferred_integration_account_id: string | null
    updated_at: string | null
  }
  effective_account_id: string | null
  available_accounts: Array<{
    id: string
    provider: 'google' | 'microsoft' | 'imap'
    label: string | null
    email: string | null
    status: string
    is_primary: boolean
    is_provider_primary: boolean
  }>
  provider_primaries: Array<{
    provider: 'google' | 'microsoft' | 'imap'
    primary_account_id: string | null
    primary_account_email: string | null
  }>
}
const PAGE_TRIGGER_PREFIX = 'page.hat.button:'
const HAT_ONBOARDING_RESEARCH_V2_TRIGGER = 'page.hat.button:run-hat-onboarding-research-v2'
const HAT_SENT_MAIL_ONBOARDING_V1_TRIGGER = 'page.hat.button:run-hat-sent-mail-onboarding-v1'
const HAT_SENT_CONTACT_INTELLIGENCE_V1_TRIGGER =
  'page.hat.button:run-hat-sent-contact-intelligence-v1'

function normalizeExternalLinks(value: unknown): Array<{ label: string; url: string }> {
  let source: unknown = value
  if (typeof source === 'string') {
    try {
      source = JSON.parse(source)
    } catch {
      source = []
    }
  }
  if (!Array.isArray(source)) return []
  return source.map((row) => {
    const entry = (row ?? {}) as Record<string, unknown>
    return {
      label: typeof entry.label === 'string' ? entry.label : '',
      url: typeof entry.url === 'string' ? entry.url : '',
    }
  })
}

function isEmptyObject(value: unknown): boolean {
  return Boolean(
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value as Record<string, unknown>).length === 0
  )
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return value as Record<string, unknown>
}

function asRecordArray(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) return []
  return value.map((entry) => asRecord(entry)).filter((entry) => Object.keys(entry).length > 0)
}

function asNameParse(value: unknown): CandidateNameParse | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as CandidateNameParse
}

function getCandidateNameParse(candidate: SentContactCandidate): CandidateNameParse | null {
  if (candidate.name_parse && typeof candidate.name_parse === 'object') return candidate.name_parse
  const sourceJson = asRecord(candidate.source_json)
  return asNameParse(sourceJson.name_parse)
}

function getCandidateQualityLabel(candidate: SentContactCandidate): {
  label: string
  tone: 'success' | 'warning' | 'info'
} {
  const parse = getCandidateNameParse(candidate)
  const confidence = Number(parse?.confidence ?? 0)
  const requiresReview = Boolean(parse?.requires_review)
  if (requiresReview || confidence < 0.7) {
    return { label: `Review (${Math.round(confidence * 100)}%)`, tone: 'warning' }
  }
  if (confidence >= 0.85) {
    return { label: `High (${Math.round(confidence * 100)}%)`, tone: 'success' }
  }
  return { label: `Medium (${Math.round(confidence * 100)}%)`, tone: 'info' }
}

function getPageTriggerId(eventKey: string | null | undefined): string | null {
  if (!eventKey || typeof eventKey !== 'string') return null
  if (!eventKey.startsWith(PAGE_TRIGGER_PREFIX)) return null
  const id = eventKey.slice(PAGE_TRIGGER_PREFIX.length).trim()
  return id.length > 0 ? id : null
}

function formatMailboxProvider(provider: string | null | undefined): string {
  if (provider === 'google') return 'Google'
  if (provider === 'microsoft') return 'Microsoft 365'
  if (provider === 'imap') return 'IMAP'
  return provider || 'Mailbox'
}

function describeHatMailboxPreference(
  mailPreference: HatMailPreferencesResponse | null,
  accountScope: AccountScope
): {
  modeLabel: string
  targetLabel: string
  detailsLabel: string
} {
  if (accountScope === 'all') {
    const count = mailPreference?.available_accounts.length || 0
    return {
      modeLabel: 'All connected mailboxes',
      targetLabel: count > 0 ? `${count} connected mailboxes` : 'No connected mailbox found yet',
      detailsLabel:
        'Runs scan all connected mailboxes for this tenant user. Hat mailbox preference is bypassed in this mode.',
    }
  }

  if (!mailPreference) {
    return {
      modeLabel: 'Provider primary fallback',
      targetLabel: 'Loading mailbox preference...',
      detailsLabel: 'Hat-specific mailbox preference is still loading.',
    }
  }

  const preferredId =
    mailPreference.preference.prefer_provider_primary === false
      ? mailPreference.preference.preferred_integration_account_id
      : null
  const preferredAccount =
    preferredId && mailPreference.available_accounts.length > 0
      ? mailPreference.available_accounts.find((account) => account.id === preferredId) || null
      : null

  if (preferredAccount) {
    const accountLabel =
      preferredAccount.email || preferredAccount.label || preferredAccount.id.slice(0, 8)
    return {
      modeLabel: 'Hat-selected mailbox',
      targetLabel: `${formatMailboxProvider(preferredAccount.provider)} · ${accountLabel}`,
      detailsLabel:
        'Primary-scope runs prefer this mailbox first for sync and analysis on this Hat.',
    }
  }

  const primaryLabels = mailPreference.provider_primaries
    .map((row) => {
      const email = row.primary_account_email?.trim()
      return email ? `${formatMailboxProvider(row.provider)} · ${email}` : null
    })
    .filter((row): row is string => Boolean(row))

  return {
    modeLabel: 'Provider primary fallback',
    targetLabel:
      primaryLabels.length > 0 ? primaryLabels.join(' | ') : 'No provider-primary mailbox found',
    detailsLabel:
      'Primary-scope runs use the provider-primary mailbox unless this Hat overrides it.',
  }
}

function extractSentMailStageDiagnostics(details: WorkflowRunDetails | null): {
  startedAt: string | null
  finishedAt: string | null
  diagnostics: Record<string, unknown> | null
} {
  if (!details) {
    return { startedAt: null, finishedAt: null, diagnostics: null }
  }

  const run = asRecord(details.run)
  const stageRows = Array.isArray(details.research_result?.stages)
    ? (details.research_result?.stages as Array<Record<string, unknown>>)
    : []

  let sentStage: Record<string, unknown> | null = null
  for (const row of stageRows) {
    const content = asRecord(row.content_json)
    const sent = asRecord(content.sent_email_onboarding)
    if (Object.keys(sent).length > 0) {
      sentStage = sent
    }
  }

  if (!sentStage) {
    return {
      startedAt: typeof run.created_at === 'string' ? run.created_at : null,
      finishedAt: typeof run.finished_at === 'string' ? run.finished_at : null,
      diagnostics: null,
    }
  }

  const sync = asRecord(sentStage.sync)
  const preferred = asRecord(sync.preferred_account_applied)
  const effectiveAccounts = Array.isArray(sync.effective_accounts)
    ? (sync.effective_accounts as Array<Record<string, unknown>>)
    : []
  const selectedMailbox =
    typeof preferred.email === 'string' && preferred.email.trim().length > 0
      ? `${formatMailboxProvider(typeof preferred.provider === 'string' ? preferred.provider : null)} · ${preferred.email.trim()}`
      : effectiveAccounts.length > 0
        ? effectiveAccounts
            .map((account) => {
              const provider = formatMailboxProvider(
                typeof account.provider === 'string' ? account.provider : null
              )
              const email =
                typeof account.email === 'string' && account.email.trim().length > 0
                  ? account.email.trim()
                  : typeof account.label === 'string' && account.label.trim().length > 0
                    ? account.label.trim()
                    : typeof account.id === 'string'
                      ? account.id.slice(0, 8)
                      : 'unknown'
              return `${provider} · ${email}`
            })
            .join(' | ')
        : null

  return {
    startedAt: typeof run.created_at === 'string' ? run.created_at : null,
    finishedAt: typeof run.finished_at === 'string' ? run.finished_at : null,
    diagnostics: {
      effective_mailbox_mode:
        typeof sync.preferred_account_source === 'string'
          ? sync.preferred_account_source
          : sync.account_scope_effective === 'all'
            ? 'all_connected_accounts'
            : 'provider_primary_fallback',
      effective_mailbox:
        selectedMailbox ||
        (sync.account_scope_effective === 'all' ? 'All connected mailboxes' : 'n/a'),
      account_scope_effective:
        typeof sync.account_scope_effective === 'string' ? sync.account_scope_effective : null,
      attempted_accounts:
        typeof sync.attempted_accounts === 'number' ? sync.attempted_accounts : null,
      successful_accounts:
        typeof sync.successful_accounts === 'number' ? sync.successful_accounts : null,
      failed_accounts: typeof sync.failed_accounts === 'number' ? sync.failed_accounts : null,
      messages_retained:
        typeof sentStage.message_count === 'number' ? sentStage.message_count : null,
      sender_filter:
        typeof sentStage.hat_email_filter === 'string' ? sentStage.hat_email_filter : null,
      receiver_filter:
        typeof sentStage.receiver_filter === 'string' ? sentStage.receiver_filter : null,
      subject_filter:
        typeof sentStage.subject_filter === 'string' ? sentStage.subject_filter : null,
      content_filter:
        typeof sentStage.content_filter === 'string' ? sentStage.content_filter : null,
    },
  }
}

function ensureMandate(profile: MandateProfile | null | undefined): MandateProfile {
  const rawIdentity = (profile?.identity ?? {}) as Record<string, any>
  const rawCompany = (rawIdentity.company ?? {}) as Record<string, any>
  const rawRole = (rawIdentity.role ?? {}) as Record<string, any>
  const rawGoals = (profile?.goals ?? {}) as Record<string, any>
  const legacyFullName =
    typeof rawIdentity.user_name === 'string' && rawIdentity.user_name.trim().length > 0
      ? rawIdentity.user_name.trim()
      : null
  const legacyFirstName = legacyFullName ? legacyFullName.split(/\\s+/)[0] : null
  const legacyLastName = legacyFullName
    ? legacyFullName.split(/\\s+/).slice(1).join(' ') || null
    : null
  const normalizeGoalItem = (item: any) => ({
    goal: typeof item?.goal === 'string' ? item.goal : '',
    metric: typeof item?.metric === 'string' ? item.metric : null,
    definition: typeof item?.definition === 'string' ? item.definition : null,
    target: typeof item?.target === 'string' ? item.target : null,
    cadence:
      item?.cadence === 'weekly' || item?.cadence === 'monthly' || item?.cadence === 'quarterly'
        ? item.cadence
        : null,
    deadline: typeof item?.deadline === 'string' ? item.deadline : null,
  })
  const normalizePeriodGoal = (item: any) => ({
    period_type:
      item?.period_type === 'month' ||
      item?.period_type === 'quarter' ||
      item?.period_type === 'year' ||
      item?.period_type === 'three_years' ||
      item?.period_type === 'custom'
        ? item.period_type
        : 'quarter',
    end_date:
      typeof item?.end_date === 'string'
        ? item.end_date
        : Array.isArray(item?.goals) && typeof item.goals?.[0]?.deadline === 'string'
          ? item.goals[0].deadline
          : null,
    goals: Array.isArray(item?.goals) ? item.goals.map(normalizeGoalItem) : [],
  })
  const existingPeriodGoals = Array.isArray(rawGoals.period_goals)
    ? rawGoals.period_goals.map(normalizePeriodGoal)
    : []
  const migratedPeriodGoals =
    existingPeriodGoals.length > 0
      ? existingPeriodGoals
      : [
          ...(Array.isArray(rawGoals.now_90d) && rawGoals.now_90d.length > 0
            ? [
                {
                  period_type: 'quarter' as const,
                  end_date: null,
                  goals: rawGoals.now_90d.map(normalizeGoalItem),
                },
              ]
            : []),
          ...(Array.isArray(rawGoals.year) && rawGoals.year.length > 0
            ? [
                {
                  period_type: 'year' as const,
                  end_date: null,
                  goals: rawGoals.year.map(normalizeGoalItem),
                },
              ]
            : []),
        ]

  return {
    identity: {
      user_first_name:
        typeof rawIdentity.user_first_name === 'string' &&
        rawIdentity.user_first_name.trim().length > 0
          ? rawIdentity.user_first_name
          : legacyFirstName,
      user_last_name:
        typeof rawIdentity.user_last_name === 'string' &&
        rawIdentity.user_last_name.trim().length > 0
          ? rawIdentity.user_last_name
          : legacyLastName,
      title_before:
        typeof rawIdentity.title_before === 'string' && rawIdentity.title_before.trim().length > 0
          ? rawIdentity.title_before
          : null,
      title_after:
        typeof rawIdentity.title_after === 'string' && rawIdentity.title_after.trim().length > 0
          ? rawIdentity.title_after
          : null,
      hat_email:
        typeof rawIdentity.hat_email === 'string' && rawIdentity.hat_email.trim().length > 0
          ? rawIdentity.hat_email
          : null,
      gender:
        rawIdentity.gender === 'male' ||
        rawIdentity.gender === 'female' ||
        rawIdentity.gender === 'diverse'
          ? rawIdentity.gender
          : null,
      birthday:
        typeof rawIdentity.birthday === 'string' && rawIdentity.birthday.trim().length > 0
          ? rawIdentity.birthday
          : null,
      person_linkedin:
        typeof rawIdentity.person_linkedin === 'string' &&
        rawIdentity.person_linkedin.trim().length > 0
          ? rawIdentity.person_linkedin
          : null,
      person_links: normalizeLabelUrlRows(rawIdentity.person_links),
      person_sources: asEditableStringArray(rawIdentity.person_sources),
      company: {
        company_id:
          typeof rawCompany.company_id === 'string' && rawCompany.company_id.trim().length > 0
            ? rawCompany.company_id
            : null,
        legal_name:
          typeof rawCompany.legal_name === 'string' && rawCompany.legal_name.length > 0
            ? rawCompany.legal_name
            : '',
        brand_name:
          typeof rawCompany.brand_name === 'string' && rawCompany.brand_name.trim().length > 0
            ? rawCompany.brand_name
            : null,
        website:
          typeof rawCompany.website === 'string' && rawCompany.website.trim().length > 0
            ? rawCompany.website
            : null,
        // Legacy "domain" values are migrated into industry for UI/model cleanup.
        industry:
          typeof rawCompany.industry === 'string' && rawCompany.industry.trim().length > 0
            ? rawCompany.industry
            : typeof rawCompany.domain === 'string' && rawCompany.domain.trim().length > 0
              ? rawCompany.domain
              : null,
        linkedin:
          typeof rawCompany.linkedin === 'string' && rawCompany.linkedin.trim().length > 0
            ? rawCompany.linkedin
            : null,
        links: normalizeLabelUrlRows(rawCompany.links),
        sources: asEditableStringArray(rawCompany.sources),
      },
      role: {
        title: typeof rawRole.title === 'string' && rawRole.title.length > 0 ? rawRole.title : '',
      },
    },
    goals: {
      now_90d: [],
      year: [],
      period_goals: migratedPeriodGoals,
    },
    constraints:
      profile?.constraints && !isEmptyObject(profile.constraints)
        ? profile.constraints
        : ({
            constraints: [],
            do_not_touch: [],
          } as any),
    operating_model: {
      initiatives: Array.isArray((profile?.operating_model as any)?.initiatives)
        ? (profile?.operating_model as any).initiatives
        : [],
      workflows: {
        intake:
          typeof (profile?.operating_model as any)?.workflows?.intake === 'string'
            ? (profile?.operating_model as any).workflows.intake
            : '',
        triage_rules: asEditableStringArray(
          (profile?.operating_model as any)?.workflows?.triage_rules
        ),
        approval_rules: asEditableStringArray(
          (profile?.operating_model as any)?.workflows?.approval_rules
        ),
        default_templates: asEditableStringArray(
          (profile?.operating_model as any)?.workflows?.default_templates
        ),
      },
      stakeholders: Array.isArray((profile?.operating_model as any)?.stakeholders)
        ? (profile?.operating_model as any).stakeholders
        : [],
    } as any,
    sources:
      profile?.sources && !isEmptyObject(profile.sources)
        ? profile.sources
        : ({
            folders: [],
            docs: [],
            systems: [],
            urls: [],
          } as any),
  }
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map((v) => String(v ?? '')).filter(Boolean) : []
}

function asEditableStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.map((v) => (typeof v === 'string' ? v : String(v ?? '')))
}

function normalizeLabelUrlRows(value: unknown): Array<{ label: string; url: string }> {
  if (!Array.isArray(value)) return []
  return value
    .map((row) => {
      if (!row || typeof row !== 'object') return { label: '', url: '' }
      const item = row as Record<string, unknown>
      return {
        label: typeof item.label === 'string' ? item.label : '',
        url: typeof item.url === 'string' ? item.url : '',
      }
    })
    .filter((item) => item.label.trim().length > 0 || item.url.trim().length > 0)
}

function formatDateInput(date: Date): string {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function derivePeriodEndDate(
  period: 'month' | 'quarter' | 'year' | 'three_years' | 'custom'
): string | null {
  if (period === 'custom') return null
  const now = new Date()
  const next = new Date(now)
  if (period === 'month') next.setMonth(next.getMonth() + 1)
  if (period === 'quarter') next.setMonth(next.getMonth() + 3)
  if (period === 'year') next.setFullYear(next.getFullYear() + 1)
  if (period === 'three_years') next.setFullYear(next.getFullYear() + 3)
  return formatDateInput(next)
}

function periodLabel(period: 'month' | 'quarter' | 'year' | 'three_years' | 'custom'): string {
  if (period === 'month') return 'Month'
  if (period === 'quarter') return '3 Months'
  if (period === 'year') return '1 Year'
  if (period === 'three_years') return '3 Years'
  return 'Custom'
}

/** Forwards the id and aria attributes that `Field` sets on its control. */
function DateInputWithIcon({
  ariaLabel,
  ...props
}: Omit<InputProps, 'type' | 'trailingAction'> & { ariaLabel: string }) {
  const inputRef = useRef<HTMLInputElement | null>(null)

  return (
    <Input
      {...props}
      ref={inputRef}
      type="date"
      className={styles.dateInput}
      trailingAction={
        <Button
          variant="ghost"
          size="sm"
          iconOnly
          icon="entity.event"
          aria-label={ariaLabel}
          onClick={() => {
            const input = inputRef.current
            if (!input) return
            ;(input as HTMLInputElement & { showPicker?: () => void }).showPicker?.()
            input.focus()
          }}
        />
      }
    />
  )
}

function normalizeModelChoice(model: string | null | undefined): string {
  return model?.trim() || ''
}

export default function HatDetailPage() {
  const ta = useTranslations('common.actions')
  const params = useParams<{ id: string }>()
  const router = useRouter()
  const hatId = params?.id

  const [tenantId, setTenantId] = useState<string | null>(null)
  const [hat, setHat] = useState<Hat | null>(null)
  const [hatNotFound, setHatNotFound] = useState(false)
  const [name, setName] = useState('')
  const [linkRows, setLinkRows] = useState<HatLinkRow[]>([])
  const [contextPackRuntime, setContextPackRuntime] = useState<unknown>(null)
  const [contextPackDebug, setContextPackDebug] = useState<unknown>(null)
  const [contextPackTrace, setContextPackTrace] = useState<string | null>(null)
  const [contextPackExecution, setContextPackExecution] = useState<unknown>(null)
  const [mandate, setMandate] = useState<MandateProfile>(ensureMandate(null))
  const [mandateCompleteness, setMandateCompleteness] = useState<number>(0)
  const [autonomyLevel, setAutonomyLevel] = useState<AutonomyLevel>('manual')
  const [provenance, setProvenance] = useState<Partial<Record<MandateSection, 'human' | 'ai'>>>({})
  const [availableModels, setAvailableModels] = useState<AvailableModel[]>([])
  const [generationModel, setGenerationModel] = useState<string>('')
  const [generationMode, setGenerationMode] = useState<'conservative' | 'strategic'>('conservative')
  const [promptOverrideEnabled, setPromptOverrideEnabled] = useState(false)
  const [promptOverride, setPromptOverride] = useState('')
  const [allSourceUrls, setAllSourceUrls] = useState<string[]>([])
  const [selectedUrls, setSelectedUrls] = useState<string[]>([])
  const [isGenerating, setIsGenerating] = useState(false)
  const [proposal, setProposal] = useState<any>(null)
  const [proposalAcceptedSections, setProposalAcceptedSections] = useState<MandateSection[]>([
    'identity',
    'goals',
    'constraints',
    'operating_model',
    'sources',
  ])
  const [contacts, setContacts] = useState<
    Array<{ id: string; first_name: string; last_name: string }>
  >([])
  const [allContacts, setAllContacts] = useState<ContactDirectoryRow[]>([])
  const [companies, setCompanies] = useState<Array<{ id: string; name: string }>>([])
  const [allCompanies, setAllCompanies] = useState<CompanyDirectoryRow[]>([])
  const [newContactId, setNewContactId] = useState('')
  const [newContactRole, setNewContactRole] = useState('')
  const [newCompanyId, setNewCompanyId] = useState('')
  const [isLoading, setIsLoading] = useState(false)
  const [isSavingMandate, setIsSavingMandate] = useState(false)
  const [isDeleting, setIsDeleting] = useState(false)
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false)
  const [deleteConfirmText, setDeleteConfirmText] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [success, setSuccess] = useState<string | null>(null)
  const [newEntityType, setNewEntityType] = useState<HatEntityType>('contact')
  const [newEntityId, setNewEntityId] = useState('')
  const [newTag, setNewTag] = useState('')
  const [historyRows, setHistoryRows] = useState<Partial<Record<MandateSection, any[]>>>({})
  const [historyOpen, setHistoryOpen] = useState<Partial<Record<MandateSection, boolean>>>({})
  const [damDocsOpen, setDamDocsOpen] = useState(false)
  const [damDocSearch, setDamDocSearch] = useState('')
  const [damDocsLoading, setDamDocsLoading] = useState(false)
  const [damDocs, setDamDocs] = useState<AssetListItem[]>([])
  const [damDocsCursor, setDamDocsCursor] = useState<string | null>(null)
  const [damSelectedIds, setDamSelectedIds] = useState<Set<string>>(new Set())
  const [hatPageTriggerBehaviors, setHatPageTriggerBehaviors] = useState<AutomationListItem[]>([])
  const [selectedHatPageTriggerAutomationId, setSelectedHatPageTriggerAutomationId] = useState('')
  const [selectedSentMailOnboardingAutomationId, setSelectedSentMailOnboardingAutomationId] =
    useState('')
  const [
    selectedSentContactIntelligenceAutomationId,
    setSelectedSentContactIntelligenceAutomationId,
  ] = useState('')
  const [isRunningHatPageTrigger, setIsRunningHatPageTrigger] = useState(false)
  const [isRunningSentMailOnboarding, setIsRunningSentMailOnboarding] = useState(false)
  const [isRunningSentContactIntelligence, setIsRunningSentContactIntelligence] = useState(false)
  const [sentMailRunId, setSentMailRunId] = useState<string | null>(null)
  const [sentMailRunStatus, setSentMailRunStatus] = useState<WorkflowRunStatus | null>(null)
  const [sentMailRunMessage, setSentMailRunMessage] = useState<string | null>(null)
  const [sentMailRunStartedAt, setSentMailRunStartedAt] = useState<string | null>(null)
  const [sentMailRunFinishedAt, setSentMailRunFinishedAt] = useState<string | null>(null)
  const [sentMailRunDiagnostics, setSentMailRunDiagnostics] = useState<Record<
    string,
    unknown
  > | null>(null)
  const [sentContactRunId, setSentContactRunId] = useState<string | null>(null)
  const [sentContactRunStatus, setSentContactRunStatus] = useState<WorkflowRunStatus | null>(null)
  const [sentContactRunMessage, setSentContactRunMessage] = useState<string | null>(null)
  const [sentContactRunStartedAt, setSentContactRunStartedAt] = useState<string | null>(null)
  const [sentContactRunFinishedAt, setSentContactRunFinishedAt] = useState<string | null>(null)
  const [sentContactRunDiagnostics, setSentContactRunDiagnostics] = useState<Record<
    string,
    unknown
  > | null>(null)
  const [sentMailOnboardingWindow, setSentMailOnboardingWindow] =
    useState<SentMailOnboardingWindow>('6m')
  const [sentMailAccountScope, setSentMailAccountScope] = useState<AccountScope>('primary')
  const [sentMailSenderFilter, setSentMailSenderFilter] = useState('')
  const [sentMailReceiverFilter, setSentMailReceiverFilter] = useState('')
  const [sentMailSubjectFilter, setSentMailSubjectFilter] = useState('')
  const [sentMailContentFilter, setSentMailContentFilter] = useState('')
  const [sentContactCandidates, setSentContactCandidates] = useState<SentContactCandidate[]>([])
  // What the last accept left out, per address and reason; stays until dismissed or re-run.
  const [sentContactBlocked, setSentContactBlocked] = useState<SentContactBlockedEntry[]>([])
  const [sentContactCandidateStatusFilter, setSentContactCandidateStatusFilter] = useState<
    'all' | CandidateStatus
  >('pending')
  const [sentContactCandidateSearch, setSentContactCandidateSearch] = useState('')
  const [selectedSentContactCandidateIds, setSelectedSentContactCandidateIds] = useState<
    Set<string>
  >(new Set())
  const [isSavingSentContactCandidates, setIsSavingSentContactCandidates] = useState(false)
  const [isUpdatingSentContactCandidateId, setIsUpdatingSentContactCandidateId] = useState<
    string | null
  >(null)
  const [isMergingSentContactCandidateId, setIsMergingSentContactCandidateId] = useState<
    string | null
  >(null)
  const [candidateMergeTargetById, setCandidateMergeTargetById] = useState<Record<string, string>>(
    {}
  )
  const [isBackfillingSentContactNames, setIsBackfillingSentContactNames] = useState(false)
  const [sentContactCandidateDraftNames, setSentContactCandidateDraftNames] = useState<
    Record<string, string>
  >({})
  const [researchReports, setResearchReports] = useState<HatResearchReport[]>([])
  const [hatMailPreferences, setHatMailPreferences] = useState<HatMailPreferencesResponse | null>(
    null
  )
  const [, startTransition] = useTransition()
  const sentMailStateHydratedRef = useRef(false)
  const sentMailStateSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const selectedGenerationModel = generationModel.trim() || '__none__'

  const canLoad = Boolean(hatId && tenantId)
  const deferredContextPackRuntime = useDeferredValue(contextPackRuntime)
  const deferredContextPackDebug = useDeferredValue(contextPackDebug)
  const contactOptions = useMemo(
    () =>
      allContacts
        .map((contact) => {
          const fullName =
            `${contact.first_name ?? ''} ${contact.last_name ?? ''}`.trim() ||
            contact.name?.trim() ||
            ''
          const email = contact.email?.trim() || contact.contacts?.email?.trim() || ''
          const fallbackLabel = email || `Contact ${contact.id.slice(0, 8)}`
          const composedLabel = fullName.length > 0 ? fullName : fallbackLabel
          return {
            value: contact.id,
            label: email ? `${composedLabel} | ${email}` : composedLabel,
            searchText: `${composedLabel} ${email}`.trim(),
          }
        })
        .sort((a, b) => a.label.localeCompare(b.label)),
    [allContacts]
  )
  const contactLabelById = useMemo(
    () =>
      new Map(
        contactOptions.map((option) => {
          return [option.value, option.label]
        })
      ),
    [contactOptions]
  )
  const contextPackRuntimeText = useMemo(
    () => (deferredContextPackRuntime ? JSON.stringify(deferredContextPackRuntime, null, 2) : '{}'),
    [deferredContextPackRuntime]
  )
  const contextPackDebugText = useMemo(
    () => (deferredContextPackDebug ? JSON.stringify(deferredContextPackDebug, null, 2) : '{}'),
    [deferredContextPackDebug]
  )
  const contextPackSummary = useMemo(() => {
    const runtime = asRecord(deferredContextPackRuntime)
    const hat = asRecord(runtime.hat)
    const mandateProfile = asRecord(runtime.mandate_profile)
    const identity = asRecord(mandateProfile.identity)
    const company = asRecord(identity.company)
    const role = asRecord(identity.role)
    const goals = asRecord(mandateProfile.goals)
    const nowGoals = asRecordArray(goals.now_90d)
    const yearGoals = asRecordArray(goals.year)
    const linkedSummary = asRecord(runtime.linked_entities_summary)
    const sources = asRecord(asRecord(mandateProfile.sources))
    return {
      hatName: String(hat.name || ''),
      autonomyLevel: String(runtime.autonomy_level || ''),
      mandateCompleteness:
        typeof runtime.mandate_completeness === 'number' ? runtime.mandate_completeness : null,
      fullName:
        `${String(identity.user_first_name || '').trim()} ${String(identity.user_last_name || '').trim()}`.trim(),
      roleTitle: String(role.title || ''),
      companyLegalName: String(company.legal_name || ''),
      companyIndustry: String(company.industry || ''),
      goals90d: nowGoals.length,
      goalsYear: yearGoals.length,
      linkedCompanies:
        typeof linkedSummary.companies === 'number'
          ? linkedSummary.companies
          : asRecordArray(linkedSummary.companies).length,
      linkedContacts:
        typeof linkedSummary.persons === 'number'
          ? linkedSummary.persons
          : asRecordArray(linkedSummary.persons).length,
      linkedProjects:
        typeof linkedSummary.projects === 'number'
          ? linkedSummary.projects
          : asRecordArray(linkedSummary.projects).length,
      linkedTasks:
        typeof linkedSummary.tasks === 'number'
          ? linkedSummary.tasks
          : asRecordArray(linkedSummary.tasks).length,
      sourceCounts: {
        docs: Array.isArray(sources.docs) ? sources.docs.length : 0,
        urls: Array.isArray(sources.urls) ? sources.urls.length : 0,
        folders: Array.isArray(sources.folders) ? sources.folders.length : 0,
        systems: Array.isArray(sources.systems) ? sources.systems.length : 0,
      },
    }
  }, [deferredContextPackRuntime])
  const companyOptions = useMemo(
    () =>
      allCompanies
        .map((company) => ({
          value: company.id,
          label: company.name?.trim() || `Company ${company.id.slice(0, 8)}`,
        }))
        .sort((a, b) => a.label.localeCompare(b.label)),
    [allCompanies]
  )
  const sentMailPageTriggerBehaviors = useMemo(
    () =>
      hatPageTriggerBehaviors.filter(
        (item) => item.trigger?.event_key === HAT_SENT_MAIL_ONBOARDING_V1_TRIGGER
      ),
    [hatPageTriggerBehaviors]
  )
  const sentContactIntelligencePageTriggerBehaviors = useMemo(
    () =>
      hatPageTriggerBehaviors.filter(
        (item) => item.trigger?.event_key === HAT_SENT_CONTACT_INTELLIGENCE_V1_TRIGGER
      ),
    [hatPageTriggerBehaviors]
  )
  const mailboxPreferenceSummary = useMemo(
    () => describeHatMailboxPreference(hatMailPreferences, sentMailAccountScope),
    [hatMailPreferences, sentMailAccountScope]
  )

  useEffect(() => {
    const resolveTenant = async () => {
      try {
        const id = await getCurrentTenantId()
        setTenantId(id)
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to resolve tenant')
      }
    }
    resolveTenant()
  }, [])

  useEffect(() => {
    if (!canLoad) return
    loadAll().catch((err) => {
      setError(err instanceof Error ? err.message : 'Failed to load hat hub')
    })
  }, [canLoad, hatId, tenantId])

  useEffect(() => {
    if (!success) return
    const timer = setTimeout(() => setSuccess(null), 3000)
    return () => clearTimeout(timer)
  }, [success])

  useEffect(() => {
    if (!hatId || !sentMailStateHydratedRef.current) return
    if (sentMailStateSaveTimerRef.current) {
      clearTimeout(sentMailStateSaveTimerRef.current)
    }
    sentMailStateSaveTimerRef.current = setTimeout(() => {
      void persistSentMailOnboardingState()
    }, 600)
    return () => {
      if (sentMailStateSaveTimerRef.current) {
        clearTimeout(sentMailStateSaveTimerRef.current)
        sentMailStateSaveTimerRef.current = null
      }
    }
  }, [
    hatId,
    sentMailOnboardingWindow,
    sentMailAccountScope,
    sentMailSenderFilter,
    sentMailReceiverFilter,
    sentMailSubjectFilter,
    sentMailContentFilter,
    selectedSentMailOnboardingAutomationId,
  ])

  function wait(ms: number) {
    return new Promise<void>((resolve) => setTimeout(resolve, ms))
  }

  function normalizeRunStatus(value: unknown): WorkflowRunStatus {
    if (
      value === 'queued' ||
      value === 'running' ||
      value === 'success' ||
      value === 'partial' ||
      value === 'failed' ||
      value === 'blocked'
    ) {
      return value
    }
    return 'unknown'
  }

  function buildSentMailOnboardingState(
    override?: Partial<NonNullable<HatSentMailOnboardingState['latest_run']>>
  ): HatSentMailOnboardingState {
    const nextLatestRun =
      override === undefined
        ? sentMailRunId || sentMailRunStatus || sentMailRunMessage
          ? {
              run_id: sentMailRunId,
              status: sentMailRunStatus || 'unknown',
              message: sentMailRunMessage,
              started_at: sentMailRunStartedAt,
              finished_at: sentMailRunFinishedAt,
              diagnostics: sentMailRunDiagnostics,
              automation_id: selectedSentMailOnboardingAutomationId || null,
              updated_at: new Date().toISOString(),
            }
          : null
        : {
            run_id: override.run_id ?? sentMailRunId,
            status: override.status ?? sentMailRunStatus ?? 'unknown',
            message: override.message ?? sentMailRunMessage,
            started_at: override.started_at ?? sentMailRunStartedAt,
            finished_at: override.finished_at ?? sentMailRunFinishedAt,
            diagnostics: override.diagnostics ?? sentMailRunDiagnostics,
            automation_id:
              override.automation_id ?? (selectedSentMailOnboardingAutomationId || null),
            updated_at: override.updated_at ?? new Date().toISOString(),
          }

    return {
      version: 1,
      settings: {
        window: sentMailOnboardingWindow,
        account_scope: sentMailAccountScope,
        sender_filter: sentMailSenderFilter.trim() || null,
        receiver_filter: sentMailReceiverFilter.trim() || null,
        subject_filter: sentMailSubjectFilter.trim() || null,
        content_filter: sentMailContentFilter.trim() || null,
        automation_id: selectedSentMailOnboardingAutomationId || null,
      },
      latest_run: nextLatestRun,
    }
  }

  function applySentMailOnboardingState(state: HatSentMailOnboardingState | null) {
    if (!state) return
    setSentMailOnboardingWindow(state.settings.window)
    setSentMailAccountScope(state.settings.account_scope)
    setSentMailSenderFilter(state.settings.sender_filter || '')
    setSentMailReceiverFilter(state.settings.receiver_filter || '')
    setSentMailSubjectFilter(state.settings.subject_filter || '')
    setSentMailContentFilter(state.settings.content_filter || '')
    if (state.settings.automation_id) {
      setSelectedSentMailOnboardingAutomationId(state.settings.automation_id)
    }
    if (state.latest_run) {
      setSentMailRunId(state.latest_run.run_id)
      setSentMailRunStatus(state.latest_run.status)
      setSentMailRunMessage(state.latest_run.message)
      setSentMailRunStartedAt(state.latest_run.started_at)
      setSentMailRunFinishedAt(state.latest_run.finished_at)
      setSentMailRunDiagnostics(state.latest_run.diagnostics)
      if (state.latest_run.automation_id) {
        setSelectedSentMailOnboardingAutomationId(state.latest_run.automation_id)
      }
      setIsRunningSentMailOnboarding(
        state.latest_run.status === 'queued' || state.latest_run.status === 'running'
      )
    }
  }

  async function persistSentMailOnboardingState(
    override?: Partial<NonNullable<HatSentMailOnboardingState['latest_run']>>
  ) {
    if (!hatId || !sentMailStateHydratedRef.current) return
    await updateHatSentMailOnboardingState(hatId, buildSentMailOnboardingState(override)).catch(
      () => null
    )
  }

  function syncSentMailRunFromDetails(runId: string, details: WorkflowRunDetails | null) {
    const stageState = extractSentMailStageDiagnostics(details)
    const status = normalizeRunStatus((details?.run as Record<string, unknown> | undefined)?.status)
    const message =
      status === 'queued'
        ? `Queued. Run ID: ${runId}`
        : status === 'running'
          ? `Running. Run ID: ${runId}`
          : status === 'success'
            ? `Completed successfully. Run ID: ${runId}`
            : status === 'partial'
              ? `Completed with partial results. Run ID: ${runId}`
              : status === 'failed'
                ? `Failed. Run ID: ${runId}`
                : status === 'blocked'
                  ? `Blocked by policy/input gate. Run ID: ${runId}`
                  : sentMailRunMessage

    setSentMailRunStartedAt(stageState.startedAt)
    setSentMailRunFinishedAt(stageState.finishedAt)
    setSentMailRunDiagnostics(stageState.diagnostics)
    setSentMailRunStatus(status)
    setSentMailRunMessage(message || null)
    setIsRunningSentMailOnboarding(status === 'queued' || status === 'running')
    void persistSentMailOnboardingState({
      run_id: runId,
      status,
      message: message || null,
      started_at: stageState.startedAt,
      finished_at: stageState.finishedAt,
      diagnostics: stageState.diagnostics,
      automation_id: selectedSentMailOnboardingAutomationId || null,
      updated_at: new Date().toISOString(),
    })
  }

  async function trackRunStatus(input: {
    runId: string
    onStatus: (status: WorkflowRunStatus) => void
    onDetails?: (details: WorkflowRunDetails | null) => void
    onDone?: (status: WorkflowRunStatus) => void
  }) {
    const terminalStatuses = new Set<WorkflowRunStatus>(['success', 'partial', 'failed', 'blocked'])
    for (let attempt = 0; attempt < 45; attempt += 1) {
      const details = await getWorkflowRunDetails(input.runId).catch(() => null)
      input.onDetails?.(details)
      const status = normalizeRunStatus(
        (details?.run as Record<string, unknown> | undefined)?.status
      )
      input.onStatus(status)
      if (terminalStatuses.has(status)) {
        input.onDone?.(status)
        return
      }
      await wait(2000)
    }
    // Keep long-running workflows visible as running instead of degrading to "unknown".
    input.onStatus('running')
    input.onDone?.('running')
  }

  async function loadAll() {
    if (!hatId || !tenantId) return
    setIsLoading(true)
    setError(null)
    setHatNotFound(false)
    sentMailStateHydratedRef.current = false
    try {
      const headers = await getAuthHeaders()
      const hatRes = await fetch(`${getApiBaseUrl()}/api/hats/${hatId}`, { headers })
      if (hatRes.status === 404) {
        setHat(null)
        setHatNotFound(true)
        return
      }
      if (!hatRes.ok) throw new Error('Failed to load hat')
      const hatData: Hat = await hatRes.json()

      const [onboardingTemplate, sentMailTemplate, sentContactTemplate] = await Promise.all([
        ensureHatOnboardingResearchV2Template().catch(() => null),
        ensureHatSentMailOnboardingV1Template().catch(() => null),
        ensureHatSentContactIntelligenceV1Template().catch(() => null),
      ])
      const [
        hatMailPreferencesRes,
        linksRes,
        runtimePackRes,
        debugPackRes,
        mandateRes,
        contactsRes,
        contactsDirectoryRes,
        companiesRes,
        companiesDirectoryRes,
        researchReportsRes,
        sentContactCandidatesRes,
        modelRows,
        automationRows,
        hatFilterProfile,
        sentMailState,
      ] = await Promise.all([
        fetch(`${getApiBaseUrl()}/api/hats/${hatId}/mail-preferences`, { headers }),
        fetch(
          `${getApiBaseUrl()}/api/hats/${hatId}/links?tenant_id=${encodeURIComponent(tenantId)}`,
          { headers }
        ),
        fetch(
          `${getApiBaseUrl()}/api/hats/${hatId}/context-pack?tenant_id=${encodeURIComponent(tenantId)}&mode=runtime`,
          { headers }
        ),
        fetch(
          `${getApiBaseUrl()}/api/hats/${hatId}/context-pack?tenant_id=${encodeURIComponent(tenantId)}&mode=debug`,
          { headers }
        ),
        fetch(`${getApiBaseUrl()}/api/hats/${hatId}/mandate`, { headers }),
        fetch(`${getApiBaseUrl()}/api/hats/${hatId}/contacts`, { headers }),
        fetch(`${getApiBaseUrl()}/api/contacts?tenant_id=${encodeURIComponent(tenantId)}`, {
          headers,
        }),
        fetch(`${getApiBaseUrl()}/api/hats/${hatId}/companies`, { headers }),
        fetch(`${getApiBaseUrl()}/api/companies?tenant_id=${encodeURIComponent(tenantId)}`, {
          headers,
        }),
        fetch(
          `${getApiBaseUrl()}/api/hats/${hatId}/research-reports?tenant_id=${encodeURIComponent(tenantId)}&limit=10`,
          { headers }
        ),
        fetch(
          `${getApiBaseUrl()}/api/hats/${hatId}/sent-contact-candidates?page=1&page_size=100&status=pending`,
          { headers }
        ),
        getAvailableModelsForUser().catch(() => []),
        getAutomations().catch(() => []),
        getHatFilterProfile(hatId).catch(() => null),
        getHatSentMailOnboardingState(hatId).catch(() => null),
      ])

      if (!hatMailPreferencesRes.ok) throw new Error('Failed to load hat mail preferences')
      if (!linksRes.ok) throw new Error('Failed to load hat links')
      if (!runtimePackRes.ok) throw new Error('Failed to load runtime context pack')
      if (!debugPackRes.ok) throw new Error('Failed to load debug context pack')
      if (!mandateRes.ok) throw new Error('Failed to load mandate profile')
      if (!contactsRes.ok) throw new Error('Failed to load linked contacts')
      if (!contactsDirectoryRes.ok) throw new Error('Failed to load contacts directory')
      if (!companiesRes.ok) throw new Error('Failed to load linked companies')
      if (!companiesDirectoryRes.ok) throw new Error('Failed to load company directory')
      if (!researchReportsRes.ok) throw new Error('Failed to load research reports')
      if (!sentContactCandidatesRes.ok) throw new Error('Failed to load sent-contact candidates')

      const hatMailPreferencesData: HatMailPreferencesResponse = await hatMailPreferencesRes.json()
      const linksData: HatLinkRow[] = await linksRes.json()
      const runtimePackData = await runtimePackRes.json()
      const debugPackData = await debugPackRes.json()
      const mandateData = await mandateRes.json()
      const contactsData = await contactsRes.json()
      const contactsDirectoryData = await contactsDirectoryRes.json()
      const companiesData = await companiesRes.json()
      const companiesDirectoryData = await companiesDirectoryRes.json()
      const researchReportsData = await researchReportsRes.json()
      const sentContactCandidatesData = await sentContactCandidatesRes.json()
      const directoryRows = Array.isArray(contactsDirectoryData?.people)
        ? contactsDirectoryData.people
        : Array.isArray(contactsDirectoryData)
          ? contactsDirectoryData
          : []
      const companyDirectoryRows = Array.isArray(companiesDirectoryData?.companies)
        ? companiesDirectoryData.companies
        : Array.isArray(companiesDirectoryData)
          ? companiesDirectoryData
          : []
      const ensuredOnboardingAutomationId =
        typeof onboardingTemplate?.automation_id === 'string'
          ? onboardingTemplate.automation_id
          : ''
      const ensuredSentMailAutomationId =
        typeof sentMailTemplate?.automation_id === 'string' ? sentMailTemplate.automation_id : ''
      const ensuredSentContactAutomationId =
        typeof sentContactTemplate?.automation_id === 'string'
          ? sentContactTemplate.automation_id
          : ''
      const parsedMandate = ensureMandate(mandateData?.mandate_profile as MandateProfile)
      const defaultSender = parsedMandate.identity?.hat_email || ''
      const restoredSettings = sentMailState?.settings ?? null
      const senderFilter =
        restoredSettings?.sender_filter ?? hatFilterProfile?.sender_include?.[0] ?? defaultSender
      const receiverFilter =
        restoredSettings?.receiver_filter ?? hatFilterProfile?.receiver_include?.[0] ?? ''
      const subjectFilter =
        restoredSettings?.subject_filter ?? hatFilterProfile?.subject_include?.[0] ?? ''
      const contentFilter =
        restoredSettings?.content_filter ?? hatFilterProfile?.content_include?.[0] ?? ''
      const restoredWindow =
        restoredSettings?.window ?? hatFilterProfile?.window_default ?? ('6m' as const)
      const restoredAccountScope =
        restoredSettings?.account_scope ??
        hatFilterProfile?.account_scope_default ??
        ('primary' as const)
      const urls = Array.from(
        new Set([
          ...normalizeExternalLinks(hatData.links)
            .map((item) => item.url)
            .filter(Boolean),
          ...asStringArray((mandateData?.mandate_profile as any)?.sources?.urls),
        ])
      )

      unstable_batchedUpdates(() => {
        const pageTriggerBehaviors = (Array.isArray(automationRows) ? automationRows : []).filter(
          (row) => {
            const trigger = row.trigger
            return (
              Boolean(row.is_enabled) &&
              trigger?.trigger_type === 'event' &&
              typeof trigger.event_key === 'string' &&
              trigger.event_key.startsWith(PAGE_TRIGGER_PREFIX)
            )
          }
        )
        setHat(hatData)
        setHatMailPreferences(hatMailPreferencesData)
        setName(hatData.name || '')
        setLinkRows(linksData)
        setContextPackRuntime(runtimePackData?.context_pack ?? runtimePackData)
        setContextPackDebug(debugPackData?.context_pack ?? debugPackData)
        setContextPackTrace(debugPackData?.trace_id ?? runtimePackData?.trace_id ?? null)
        setContextPackExecution(debugPackData?.execution ?? runtimePackData?.execution ?? null)
        setMandate(parsedMandate)
        setSentMailOnboardingWindow(restoredWindow)
        setSentMailAccountScope(restoredAccountScope)
        setSentMailSenderFilter(senderFilter)
        setSentMailReceiverFilter(receiverFilter)
        setSentMailSubjectFilter(subjectFilter)
        setSentMailContentFilter(contentFilter)
        setMandateCompleteness(
          Number(mandateData?.mandate_completeness ?? hatData?.mandate_completeness ?? 0)
        )
        setAutonomyLevel(
          (mandateData?.autonomy_level ?? hatData?.autonomy_level ?? 'manual') as AutonomyLevel
        )
        setProvenance(
          (mandateData?.provenance as Partial<Record<MandateSection, 'human' | 'ai'>>) || {}
        )
        setContacts(Array.isArray(contactsData) ? contactsData : [])
        setAllContacts(directoryRows)
        setCompanies(Array.isArray(companiesData) ? companiesData : [])
        setAllCompanies(companyDirectoryRows)
        setProposal(null)
        setProposalAcceptedSections([
          'identity',
          'goals',
          'constraints',
          'operating_model',
          'sources',
        ])
        const modelRowsSafe = Array.isArray(modelRows)
          ? modelRows.filter((model) => !model.id.trim().toLowerCase().endsWith('-mini'))
          : []
        setAvailableModels(modelRowsSafe)
        if (modelRowsSafe.length > 0 && !modelRowsSafe.some((row) => row.id === generationModel)) {
          setGenerationModel(normalizeModelChoice(modelRowsSafe[0]?.id))
        }
        setAllSourceUrls(urls)
        setSelectedUrls(urls)
        setHatPageTriggerBehaviors(pageTriggerBehaviors)
        setResearchReports(
          Array.isArray(researchReportsData?.reports)
            ? (researchReportsData.reports as HatResearchReport[])
            : []
        )
        {
          const initialCandidates = Array.isArray(sentContactCandidatesData?.items)
            ? (sentContactCandidatesData.items as SentContactCandidate[])
            : []
          setSentContactCandidates(initialCandidates)
          setSentContactCandidateDraftNames(
            Object.fromEntries(
              initialCandidates.map((candidate) => [
                candidate.id,
                (candidate.display_name || '').trim(),
              ])
            )
          )
        }
        setSelectedSentContactCandidateIds(new Set())
        setSelectedHatPageTriggerAutomationId((prev) => {
          const canonical = pageTriggerBehaviors.find(
            (item) => item.trigger?.event_key === HAT_ONBOARDING_RESEARCH_V2_TRIGGER
          )
          if (canonical) return canonical.id
          if (prev && pageTriggerBehaviors.some((item) => item.id === prev)) return prev
          return ensuredOnboardingAutomationId || pageTriggerBehaviors[0]?.id || ''
        })
        setSelectedSentMailOnboardingAutomationId((prev) => {
          const persisted = restoredSettings?.automation_id
          if (persisted && pageTriggerBehaviors.some((item) => item.id === persisted))
            return persisted
          const canonical = pageTriggerBehaviors.find(
            (item) => item.trigger?.event_key === HAT_SENT_MAIL_ONBOARDING_V1_TRIGGER
          )
          if (canonical) return canonical.id
          if (prev && pageTriggerBehaviors.some((item) => item.id === prev)) return prev
          return ensuredSentMailAutomationId || ''
        })
        setSelectedSentContactIntelligenceAutomationId((prev) => {
          const canonical = pageTriggerBehaviors.find(
            (item) => item.trigger?.event_key === HAT_SENT_CONTACT_INTELLIGENCE_V1_TRIGGER
          )
          if (canonical) return canonical.id
          if (prev && pageTriggerBehaviors.some((item) => item.id === prev)) return prev
          return ensuredSentContactAutomationId || ''
        })
        applySentMailOnboardingState(sentMailState)
        sentMailStateHydratedRef.current = true
      })

      if (sentMailState?.latest_run?.run_id) {
        const runId = sentMailState.latest_run.run_id
        const active =
          sentMailState.latest_run.status === 'queued' ||
          sentMailState.latest_run.status === 'running'
        if (active) {
          void trackRunStatus({
            runId,
            onDetails: (details) => syncSentMailRunFromDetails(runId, details),
            onStatus: (status) => {
              setSentMailRunStatus(status)
              setIsRunningSentMailOnboarding(status === 'queued' || status === 'running')
            },
            onDone: (status) => {
              setIsRunningSentMailOnboarding(status === 'queued' || status === 'running')
            },
          })
        }
      }
    } finally {
      setIsLoading(false)
    }
  }

  async function runSelectedHatPageTrigger() {
    if (!hatId || !selectedHatPageTriggerAutomationId) return
    setIsRunningHatPageTrigger(true)
    setError(null)
    setSuccess(null)
    try {
      const behavior = hatPageTriggerBehaviors.find(
        (item) => item.id === selectedHatPageTriggerAutomationId
      )
      const triggerId = getPageTriggerId(behavior?.trigger?.event_key || null)
      const response = await runWorkflow(selectedHatPageTriggerAutomationId, {
        trigger: 'event',
        triggerContext: {
          trigger_type: 'page',
          page: 'settings/hats/[id]',
          hat_id: hatId,
          trigger_id: triggerId || null,
          system_generated: true,
          pre_approved: true,
          pre_approved_reason:
            'Hat page button run is system-generated and pre-approved by policy.',
        },
      })
      const runId = String((response?.run as Record<string, unknown> | undefined)?.id || '')
      setSuccess(
        runId
          ? `Behavior queued (system-generated, pre-approved). Run: ${runId}`
          : 'Behavior queued (system-generated, pre-approved).'
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to run selected behavior')
    } finally {
      setIsRunningHatPageTrigger(false)
    }
  }

  async function runSentMailOnboarding() {
    if (!hatId) return
    setIsRunningSentMailOnboarding(true)
    setError(null)
    setSuccess(null)
    setSentMailRunMessage('Starting sent-mail onboarding...')
    setSentMailRunStatus('queued')
    setSentMailRunId(null)
    setSentMailRunStartedAt(null)
    setSentMailRunFinishedAt(null)
    setSentMailRunDiagnostics(null)
    try {
      const automationId =
        selectedSentMailOnboardingAutomationId ||
        (await ensureHatSentMailOnboardingV1Template().then((res) => res.automation_id))
      if (!automationId) {
        throw new Error('Sent-mail onboarding behavior is unavailable for this tenant.')
      }
      if (automationId !== selectedSentMailOnboardingAutomationId) {
        setSelectedSentMailOnboardingAutomationId(automationId)
      }
      const behavior = hatPageTriggerBehaviors.find((item) => item.id === automationId)
      const triggerId =
        getPageTriggerId(behavior?.trigger?.event_key || null) ||
        getPageTriggerId(HAT_SENT_MAIL_ONBOARDING_V1_TRIGGER)
      const senderFilter = sentMailSenderFilter.trim() || mandate.identity?.hat_email || null
      const receiverFilter = sentMailReceiverFilter.trim() || null
      const subjectFilter = sentMailSubjectFilter.trim() || null
      const contentFilter = sentMailContentFilter.trim() || null
      const response = await runWorkflow(automationId, {
        trigger: 'event',
        triggerContext: {
          trigger_type: 'page',
          page: 'settings/hats/[id]',
          hat_id: hatId,
          trigger_id: triggerId ? `${triggerId}:sent-mail` : 'run-hat-sent-mail-onboarding',
          onboarding_sent_emails: true,
          onboarding_sent_email_window: sentMailOnboardingWindow,
          onboarding_hat_email: senderFilter,
          onboarding_receiver_filter: receiverFilter,
          onboarding_subject_filter: subjectFilter,
          onboarding_content_filter: contentFilter,
          onboarding_account_scope: sentMailAccountScope,
          system_generated: true,
          pre_approved: true,
          pre_approved_reason:
            'Sent-mail onboarding run from Hat page button is system-generated and pre-approved by policy.',
        },
      })
      const runId = String((response?.run as Record<string, unknown> | undefined)?.id || '')
      setSentMailRunId(runId || null)
      setSentMailRunStatus('queued')
      setSentMailRunMessage(
        runId
          ? `Queued. Run ID: ${runId}`
          : 'Queued. Awaiting run identifier from workflow runtime.'
      )
      setSuccess(
        runId
          ? `Sent-mail onboarding queued (${sentMailOnboardingWindow}). Run: ${runId}`
          : `Sent-mail onboarding queued (${sentMailOnboardingWindow}).`
      )
      await persistSentMailOnboardingState({
        run_id: runId || null,
        status: 'queued',
        message: runId
          ? `Queued. Run ID: ${runId}`
          : 'Queued. Awaiting run identifier from workflow runtime.',
        started_at: null,
        finished_at: null,
        diagnostics: null,
        automation_id: automationId,
        updated_at: new Date().toISOString(),
      })
      if (runId) {
        void trackRunStatus({
          runId,
          onDetails: (details) => syncSentMailRunFromDetails(runId, details),
          onStatus: (status) => {
            setSentMailRunStatus(status)
            setIsRunningSentMailOnboarding(status === 'queued' || status === 'running')
            if (status === 'queued') setSentMailRunMessage(`Queued. Run ID: ${runId}`)
            if (status === 'running') setSentMailRunMessage(`Running. Run ID: ${runId}`)
            if (status === 'success')
              setSentMailRunMessage(`Completed successfully. Run ID: ${runId}`)
            if (status === 'partial')
              setSentMailRunMessage(`Completed with partial results. Run ID: ${runId}`)
            if (status === 'failed') setSentMailRunMessage(`Failed. Run ID: ${runId}`)
            if (status === 'blocked')
              setSentMailRunMessage(`Blocked by policy/input gate. Run ID: ${runId}`)
            void persistSentMailOnboardingState({
              run_id: runId,
              status,
              message:
                status === 'queued'
                  ? `Queued. Run ID: ${runId}`
                  : status === 'running'
                    ? `Running. Run ID: ${runId}`
                    : status === 'success'
                      ? `Completed successfully. Run ID: ${runId}`
                      : status === 'partial'
                        ? `Completed with partial results. Run ID: ${runId}`
                        : status === 'failed'
                          ? `Failed. Run ID: ${runId}`
                          : status === 'blocked'
                            ? `Blocked by policy/input gate. Run ID: ${runId}`
                            : null,
              automation_id: automationId,
              updated_at: new Date().toISOString(),
            })
          },
          onDone: (status) => {
            setIsRunningSentMailOnboarding(status === 'queued' || status === 'running')
            void loadAll().catch(() => null)
          },
        })
      }
    } catch (err) {
      setIsRunningSentMailOnboarding(false)
      setSentMailRunStatus('failed')
      setSentMailRunMessage(
        err instanceof Error
          ? `Failed to start: ${err.message}`
          : 'Failed to start sent-mail onboarding.'
      )
      await persistSentMailOnboardingState({
        run_id: null,
        status: 'failed',
        message:
          err instanceof Error
            ? `Failed to start: ${err.message}`
            : 'Failed to start sent-mail onboarding.',
        started_at: null,
        finished_at: new Date().toISOString(),
        diagnostics: null,
        automation_id: selectedSentMailOnboardingAutomationId || null,
        updated_at: new Date().toISOString(),
      })
      setError(err instanceof Error ? err.message : 'Failed to run sent-mail onboarding')
    }
  }

  async function loadSentContactCandidates(
    options?: Partial<{ status: 'all' | CandidateStatus; search: string }>
  ) {
    if (!hatId) return
    const headers = await getAuthHeaders()
    const status = options?.status ?? sentContactCandidateStatusFilter
    const search = options?.search ?? sentContactCandidateSearch
    const query = new URLSearchParams()
    query.set('page', '1')
    query.set('page_size', '200')
    if (status !== 'all') query.set('status', status)
    if (search.trim().length > 0) query.set('q', search.trim())
    const response = await fetch(
      `${getApiBaseUrl()}/api/hats/${hatId}/sent-contact-candidates?${query.toString()}`,
      { headers }
    )
    if (!response.ok) {
      const payload = await response.json().catch(() => null)
      throw new Error(payload?.error?.message || 'Failed to load sent-contact candidates')
    }
    const payload = await response.json()
    const items = Array.isArray(payload?.items) ? (payload.items as SentContactCandidate[]) : []
    setSentContactCandidates(items)
    setSentContactCandidateDraftNames(
      Object.fromEntries(
        items.map((candidate) => [candidate.id, (candidate.display_name || '').trim()])
      )
    )
    setSelectedSentContactCandidateIds(new Set())
  }

  async function runSentContactIntelligence() {
    if (!hatId) return
    setIsRunningSentContactIntelligence(true)
    setError(null)
    setSuccess(null)
    setSentContactRunMessage('Starting sent-contact intelligence...')
    setSentContactRunStatus('queued')
    setSentContactRunId(null)
    setSentContactRunStartedAt(null)
    setSentContactRunFinishedAt(null)
    setSentContactRunDiagnostics(null)
    try {
      const automationId =
        selectedSentContactIntelligenceAutomationId ||
        (await ensureHatSentContactIntelligenceV1Template().then((res) => res.automation_id))
      if (!automationId) {
        throw new Error('Sent-contact intelligence behavior is unavailable for this tenant.')
      }
      if (automationId !== selectedSentContactIntelligenceAutomationId) {
        setSelectedSentContactIntelligenceAutomationId(automationId)
      }
      const behavior = hatPageTriggerBehaviors.find((item) => item.id === automationId)
      const triggerId =
        getPageTriggerId(behavior?.trigger?.event_key || null) ||
        getPageTriggerId(HAT_SENT_CONTACT_INTELLIGENCE_V1_TRIGGER)
      const senderFilter = sentMailSenderFilter.trim() || mandate.identity?.hat_email || null
      const receiverFilter = sentMailReceiverFilter.trim() || null
      const subjectFilter = sentMailSubjectFilter.trim() || null
      const contentFilter = sentMailContentFilter.trim() || null
      const response = await runWorkflow(automationId, {
        trigger: 'event',
        triggerContext: {
          trigger_type: 'page',
          page: 'settings/hats/[id]',
          hat_id: hatId,
          trigger_id: triggerId || 'run-hat-sent-contact-intelligence-v1',
          onboarding_sent_emails: true,
          onboarding_sent_email_window: sentMailOnboardingWindow,
          onboarding_hat_email: senderFilter,
          onboarding_receiver_filter: receiverFilter,
          onboarding_subject_filter: subjectFilter,
          onboarding_content_filter: contentFilter,
          onboarding_contact_intelligence: true,
          onboarding_account_scope: sentMailAccountScope,
          system_generated: true,
          pre_approved: true,
          pre_approved_reason:
            'Sent-contact intelligence run from Hat page button is system-generated and pre-approved by policy.',
        },
      })
      const runId = String((response?.run as Record<string, unknown> | undefined)?.id || '')
      setSentContactRunId(runId || null)
      setSentContactRunStatus('queued')
      setSentContactRunMessage(
        runId
          ? `Queued. Run ID: ${runId}`
          : 'Queued. Awaiting run identifier from workflow runtime.'
      )
      setSuccess(
        runId
          ? `Sent-contact intelligence queued (${sentMailOnboardingWindow}). Run: ${runId}`
          : `Sent-contact intelligence queued (${sentMailOnboardingWindow}).`
      )
      if (runId) {
        void trackRunStatus({
          runId,
          onDetails: (details) => {
            const stageState = extractSentMailStageDiagnostics(details)
            setSentContactRunStartedAt(stageState.startedAt)
            setSentContactRunFinishedAt(stageState.finishedAt)
            setSentContactRunDiagnostics(stageState.diagnostics)
          },
          onStatus: (status) => {
            setSentContactRunStatus(status)
            if (status === 'queued') setSentContactRunMessage(`Queued. Run ID: ${runId}`)
            if (status === 'running') setSentContactRunMessage(`Running. Run ID: ${runId}`)
            if (status === 'success')
              setSentContactRunMessage(`Completed successfully. New candidates may be available.`)
            if (status === 'partial')
              setSentContactRunMessage(
                `Completed with partial results. Review generated candidates.`
              )
            if (status === 'failed') setSentContactRunMessage(`Failed. Run ID: ${runId}`)
            if (status === 'blocked')
              setSentContactRunMessage(`Blocked by policy/input gate. Run ID: ${runId}`)
          },
          onDone: () => {
            void loadSentContactCandidates().catch(() => null)
          },
        })
      }
    } catch (err) {
      setSentContactRunStatus('failed')
      setSentContactRunMessage(
        err instanceof Error
          ? `Failed to start: ${err.message}`
          : 'Failed to start sent-contact intelligence.'
      )
      setError(err instanceof Error ? err.message : 'Failed to run sent-contact intelligence')
    } finally {
      setIsRunningSentContactIntelligence(false)
    }
  }

  function getAutoReadyCandidateIds(candidateIds: string[]): string[] {
    const idSet = new Set(candidateIds)
    return sentContactCandidates
      .filter((candidate) => {
        if (!idSet.has(candidate.id)) return false
        if (candidate.status !== 'pending') return false
        const parse = getCandidateNameParse(candidate)
        return !(parse?.requires_review || Number(parse?.confidence ?? 0) < 0.7)
      })
      .map((candidate) => candidate.id)
  }

  async function acceptSentContactCandidates(candidateIds: string[]) {
    if (!hatId || candidateIds.length === 0) return
    setIsSavingSentContactCandidates(true)
    setError(null)
    setSuccess(null)
    setSentContactBlocked([])
    try {
      const headers = await getAuthHeaders()
      const response = await fetch(
        `${getApiBaseUrl()}/api/hats/${hatId}/sent-contact-candidates/accept`,
        {
          method: 'POST',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({ candidate_ids: candidateIds }),
        }
      )
      if (!response.ok) {
        const payload = await response.json().catch(() => null)
        throw new Error(payload?.error?.message || 'Failed to accept sent-contact candidates')
      }
      const payload = await response.json()
      await loadSentContactCandidates()
      const acceptedCount = Number(payload?.accepted_count ?? 0)
      const blockedCount = Number(payload?.blocked_count ?? 0)
      const errorCount = Number(payload?.error_count ?? 0)
      // Each blocked address with its reason is listed below the candidate filters.
      setSentContactBlocked(readSentContactBlocked(payload))
      if (blockedCount > 0 || errorCount > 0) {
        setSuccess(`Accepted ${acceptedCount}, not accepted ${blockedCount}, failed ${errorCount}.`)
      } else {
        setSuccess(`Accepted ${acceptedCount} sent-contact candidate(s).`)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to accept sent-contact candidates')
    } finally {
      setIsSavingSentContactCandidates(false)
    }
  }

  async function updateSentContactCandidateName(candidateId: string, displayName: string) {
    if (!hatId) return
    setIsUpdatingSentContactCandidateId(candidateId)
    setError(null)
    setSuccess(null)
    try {
      const headers = await getAuthHeaders()
      const response = await fetch(
        `${getApiBaseUrl()}/api/hats/${hatId}/sent-contact-candidates/${candidateId}`,
        {
          method: 'PATCH',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            display_name: displayName,
          }),
        }
      )
      if (!response.ok) {
        const payload = await response.json().catch(() => null)
        throw new Error(payload?.error?.message || 'Failed to update sent-contact candidate')
      }
      const payload = await response.json()
      const updated = (payload?.item ?? null) as SentContactCandidate | null
      if (updated?.id) {
        setSentContactCandidates((prev) =>
          prev.map((candidate) =>
            candidate.id === updated.id ? { ...candidate, ...updated } : candidate
          )
        )
        setSentContactCandidateDraftNames((prev) => ({
          ...prev,
          [candidateId]: (updated.display_name || '').trim(),
        }))
      } else {
        await loadSentContactCandidates()
      }
      setSuccess('Candidate name updated.')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update sent-contact candidate')
    } finally {
      setIsUpdatingSentContactCandidateId(null)
    }
  }

  async function mergeSentContactCandidate(candidateId: string, targetContactId: string) {
    if (!hatId || !targetContactId) return
    setIsMergingSentContactCandidateId(candidateId)
    setError(null)
    setSuccess(null)
    try {
      const headers = await getAuthHeaders()
      const response = await fetch(
        `${getApiBaseUrl()}/api/hats/${hatId}/sent-contact-candidates/${candidateId}/merge`,
        {
          method: 'POST',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            target_contact_id: targetContactId,
          }),
        }
      )
      if (!response.ok) {
        const payload = await response.json().catch(() => null)
        throw new Error(payload?.error?.message || 'Failed to merge candidate into contact')
      }
      await loadSentContactCandidates()
      setCandidateMergeTargetById((prev) => ({
        ...prev,
        [candidateId]: '',
      }))
      setSuccess('Candidate merged into existing contact.')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to merge candidate into contact')
    } finally {
      setIsMergingSentContactCandidateId(null)
    }
  }

  async function rejectSentContactCandidates(candidateIds: string[]) {
    if (!hatId || candidateIds.length === 0) return
    setIsSavingSentContactCandidates(true)
    setError(null)
    setSuccess(null)
    try {
      const headers = await getAuthHeaders()
      const response = await fetch(
        `${getApiBaseUrl()}/api/hats/${hatId}/sent-contact-candidates/reject`,
        {
          method: 'POST',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({ candidate_ids: candidateIds }),
        }
      )
      if (!response.ok) {
        const payload = await response.json().catch(() => null)
        throw new Error(payload?.error?.message || 'Failed to reject sent-contact candidates')
      }
      await loadSentContactCandidates()
      setSuccess(`Rejected ${candidateIds.length} sent-contact candidate(s).`)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to reject sent-contact candidates')
    } finally {
      setIsSavingSentContactCandidates(false)
    }
  }

  async function backfillAcceptedSentContactNames() {
    if (!hatId) return
    setIsBackfillingSentContactNames(true)
    setError(null)
    setSuccess(null)
    try {
      const headers = await getAuthHeaders()
      const response = await fetch(
        `${getApiBaseUrl()}/api/hats/${hatId}/sent-contact-candidates/backfill-names`,
        {
          method: 'POST',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({ mode: 'full_auto_rewrite' }),
        }
      )
      if (!response.ok) {
        const payload = await response.json().catch(() => null)
        throw new Error(payload?.error?.message || 'Failed to backfill accepted contact names')
      }
      const payload = await response.json()
      setSuccess(
        `Backfill complete. Scanned ${Number(payload?.scanned ?? 0)}, updated ${Number(payload?.updated ?? 0)}, low-confidence rewritten ${Number(payload?.low_confidence_applied ?? 0)}.`
      )
      await loadSentContactCandidates()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to backfill accepted contact names')
    } finally {
      setIsBackfillingSentContactNames(false)
    }
  }

  async function saveMandateProfile() {
    if (!hatId) return
    setIsSavingMandate(true)
    setError(null)
    setSuccess(null)
    try {
      const headers = await getAuthHeaders()
      const response = await fetch(`${getApiBaseUrl()}/api/hats/${hatId}/mandate`, {
        method: 'PATCH',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify(mandate),
      })
      if (!response.ok) {
        const payload = await response.json().catch(() => null)
        throw new Error(
          payload?.error?.message || payload?.message || 'Failed to save mandate profile'
        )
      }
      const payload = await response.json()
      setMandate(ensureMandate(payload?.mandate_profile as MandateProfile))
      setMandateCompleteness(Number(payload?.mandate_completeness ?? 0))
      setAutonomyLevel((payload?.autonomy_level ?? 'manual') as AutonomyLevel)
      setSuccess('Mandate profile saved.')
      await loadAll()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save mandate profile')
    } finally {
      setIsSavingMandate(false)
    }
  }

  async function addEntityLink() {
    if (!hatId || !tenantId || !newEntityId.trim()) return
    setError(null)
    try {
      const headers = await getAuthHeaders()
      const response = await fetch(`${getApiBaseUrl()}/api/hats/${hatId}/links`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tenant_id: tenantId,
          entity_type: newEntityType,
          entity_id: newEntityId.trim(),
          tag: newTag.trim() || null,
        }),
      })
      if (!response.ok) {
        const payload = await response.json().catch(() => null)
        throw new Error(payload?.error?.message || 'Failed to add link')
      }
      setNewEntityId('')
      setNewTag('')
      await loadAll()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to add link')
    }
  }

  async function removeEntityLink(linkId: string) {
    if (!hatId || !tenantId) return
    setError(null)
    try {
      const headers = await getAuthHeaders()
      const response = await fetch(
        `${getApiBaseUrl()}/api/hats/${hatId}/links/${linkId}?tenant_id=${encodeURIComponent(tenantId)}`,
        {
          method: 'DELETE',
          headers,
        }
      )
      if (!response.ok) throw new Error('Failed to remove link')
      await loadAll()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to remove link')
    }
  }

  async function addContactLink() {
    if (!hatId || !newContactId.trim()) return
    setError(null)
    try {
      const headers = await getAuthHeaders()
      const response = await fetch(`${getApiBaseUrl()}/api/hats/${hatId}/contacts`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contact_id: newContactId.trim(),
          role_in_context: newContactRole.trim() || undefined,
        }),
      })
      if (!response.ok) {
        const payload = await response.json().catch(() => null)
        throw new Error(payload?.error?.message || 'Failed to add contact association')
      }
      setNewContactId('')
      setNewContactRole('')
      await loadAll()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to add contact association')
    }
  }

  async function removeContactLink(contactId: string) {
    if (!hatId) return
    setError(null)
    try {
      const headers = await getAuthHeaders()
      const response = await fetch(`${getApiBaseUrl()}/api/hats/${hatId}/contacts/${contactId}`, {
        method: 'DELETE',
        headers,
      })
      if (!response.ok) throw new Error('Failed to remove contact association')
      await loadAll()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to remove contact association')
    }
  }

  async function addCompanyLink() {
    if (!hatId || !newCompanyId.trim()) return
    setError(null)
    try {
      const headers = await getAuthHeaders()
      const response = await fetch(`${getApiBaseUrl()}/api/hats/${hatId}/companies`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ company_id: newCompanyId.trim() }),
      })
      if (!response.ok) {
        const payload = await response.json().catch(() => null)
        throw new Error(payload?.error?.message || 'Failed to add company association')
      }
      setNewCompanyId('')
      await loadAll()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to add company association')
    }
  }

  async function removeCompanyLink(companyId: string) {
    if (!hatId) return
    setError(null)
    try {
      const headers = await getAuthHeaders()
      const response = await fetch(`${getApiBaseUrl()}/api/hats/${hatId}/companies/${companyId}`, {
        method: 'DELETE',
        headers,
      })
      if (!response.ok) throw new Error('Failed to remove company association')
      await loadAll()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to remove company association')
    }
  }

  async function generateMandateProposal() {
    if (!hatId) return
    setError(null)
    if (!generationModel.trim()) {
      setError('Choose a connected model from Settings > Integrations before generating.')
      return
    }
    setIsGenerating(true)
    try {
      const headers = await getAuthHeaders()
      const response = await fetch(`${getApiBaseUrl()}/api/hats/${hatId}/mandate/proposal`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: generationMode,
          generation_model: generationModel,
          prompt_override: promptOverrideEnabled ? promptOverride.trim() || null : null,
          selected_urls: selectedUrls,
        }),
      })
      if (!response.ok) throw new Error('Failed to generate mandate proposal')
      const payload = await response.json()
      setProposal(payload)
      setProposalAcceptedSections([
        'identity',
        'goals',
        'constraints',
        'operating_model',
        'sources',
      ])
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to generate mandate proposal')
    } finally {
      setIsGenerating(false)
    }
  }

  async function applyMandateProposal() {
    if (!hatId || !proposal?.proposal_id) return
    setError(null)
    try {
      const headers = await getAuthHeaders()
      const response = await fetch(`${getApiBaseUrl()}/api/hats/${hatId}/mandate/apply`, {
        method: 'PATCH',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          proposal_id: proposal.proposal_id,
          selected_sections: proposalAcceptedSections,
        }),
      })
      if (!response.ok) throw new Error('Failed to apply mandate proposal')
      setSuccess('Applied selected mandate sections.')
      await loadAll()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to apply mandate proposal')
    }
  }

  async function loadSectionHistory(section: MandateSection) {
    if (!hatId) return
    const headers = await getAuthHeaders()
    const response = await fetch(
      `${getApiBaseUrl()}/api/hats/${hatId}/mandate/history?section=${encodeURIComponent(section)}&limit=10`,
      {
        headers,
      }
    )
    if (!response.ok) throw new Error('Failed to load section history')
    const payload = await response.json()
    setHistoryRows((prev) => ({
      ...prev,
      [section]: Array.isArray(payload?.rows) ? payload.rows : [],
    }))
  }

  async function revertSection(section: MandateSection, historyId: string) {
    if (!hatId) return
    setError(null)
    try {
      const headers = await getAuthHeaders()
      const response = await fetch(`${getApiBaseUrl()}/api/hats/${hatId}/mandate/revert`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ section, history_id: historyId }),
      })
      if (!response.ok) throw new Error('Failed to revert section')
      const payload = await response.json()
      setMandate(ensureMandate(payload?.mandate_profile as MandateProfile))
      setMandateCompleteness(Number(payload?.mandate_completeness ?? 0))
      setAutonomyLevel((payload?.autonomy_level ?? 'manual') as AutonomyLevel)
      setProvenance((payload?.provenance as Partial<Record<MandateSection, 'human' | 'ai'>>) || {})
      setSuccess(`Reverted ${section} to selected version.`)
      await loadSectionHistory(section)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to revert section')
    }
  }

  async function loadDamDocuments(options?: { reset?: boolean; search?: string }) {
    const reset = options?.reset ?? false
    const search = options?.search ?? damDocSearch
    setDamDocsLoading(true)
    try {
      const response = await assetsAPI.listAssets({
        type: 'document',
        limit: 25,
        search: search || undefined,
        ...(reset ? {} : damDocsCursor ? { cursor: damDocsCursor } : {}),
      })
      const nextItems = Array.isArray(response.items) ? response.items : []
      setDamDocs((prev) => {
        if (reset) return nextItems
        const merged = [...prev]
        const known = new Set(prev.map((item) => item.id))
        for (const item of nextItems) {
          if (!known.has(item.id)) merged.push(item)
        }
        return merged
      })
      setDamDocsCursor(response.next_cursor ?? null)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load documents from Media')
    } finally {
      setDamDocsLoading(false)
    }
  }

  function addSelectedDamDocsToSources() {
    if (damSelectedIds.size === 0) return
    const selected = damDocs.filter((item) => damSelectedIds.has(item.id))
    if (selected.length === 0) return
    const refs = selected.map((item) => {
      const label = (item.title || item.original_filename || 'Document').trim()
      return `${label} (/dam?asset=${item.id})`
    })
    setMandate((prev) => {
      const existing = asStringArray(prev.sources?.docs)
      const merged = Array.from(new Set([...existing, ...refs]))
      return {
        ...prev,
        sources: {
          ...prev.sources!,
          docs: merged,
        },
      }
    })
    setDamSelectedIds(new Set())
    setDamDocsOpen(false)
    setSuccess(`Added ${selected.length} doc${selected.length === 1 ? '' : 's'} from Media.`)
  }

  async function deleteHat() {
    if (!hatId) return
    if (deleteConfirmText.trim().toUpperCase() !== 'DELETE') {
      setError('Type DELETE to confirm hat deletion')
      return
    }
    setIsDeleting(true)
    setError(null)
    try {
      const headers = await getAuthHeaders()
      const response = await fetch(`${getApiBaseUrl()}/api/hats/${hatId}`, {
        method: 'DELETE',
        headers,
      })
      if (!response.ok) {
        const payload = await response.json().catch(() => null)
        const traceId =
          response.headers.get('x-trace-id') || response.headers.get('x-request-id') || null
        const message =
          (typeof payload?.error === 'string' ? payload.error : null) ||
          payload?.error?.message ||
          payload?.message ||
          `Failed to delete hat (${response.status})`
        throw new Error(traceId ? `${message} [trace: ${traceId}]` : message)
      }
      setDeleteDialogOpen(false)
      router.push('/hats')
      router.refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete hat')
    } finally {
      setIsDeleting(false)
    }
  }

  if (!hatId) return <div className="text-sm text-sara-color-text-secondary">Missing hat id.</div>

  const proposedMandate = (proposal?.proposed_mandate || null) as MandateProfile | null
  const proposalDiffCache = useMemo(() => {
    const sections: MandateSection[] = [
      'identity',
      'goals',
      'constraints',
      'operating_model',
      'sources',
    ]
    const cache: Record<
      MandateSection,
      { hasDiff: boolean; currentText: string; proposedText: string }
    > = {
      identity: { hasDiff: false, currentText: 'null', proposedText: 'null' },
      goals: { hasDiff: false, currentText: 'null', proposedText: 'null' },
      constraints: { hasDiff: false, currentText: 'null', proposedText: 'null' },
      operating_model: { hasDiff: false, currentText: 'null', proposedText: 'null' },
      sources: { hasDiff: false, currentText: 'null', proposedText: 'null' },
    }
    for (const section of sections) {
      const currentSection = (mandate as any)?.[section] ?? null
      const proposedSection = (proposedMandate as any)?.[section] ?? null
      const currentText = JSON.stringify(currentSection, null, 2)
      const proposedText = JSON.stringify(proposedSection, null, 2)
      cache[section] = {
        hasDiff: currentText !== proposedText,
        currentText,
        proposedText,
      }
    }
    return cache
  }, [mandate, proposedMandate])

  const completenessTone =
    mandateCompleteness >= 70 ? 'success' : mandateCompleteness >= 40 ? 'warning' : 'danger'
  const sectionBadge = (section: MandateSection) => (
    <Badge size="xs" icon={false}>
      {provenance[section] ?? 'human'}
    </Badge>
  )

  if (hatNotFound) {
    return (
      <div className="mx-auto w-full max-w-2xl py-10">
        <ActionableEmptyState
          title="Hat not found"
          description="This hat does not exist in the active workspace, or it has been removed."
          ctaLabel="Back to Hats"
          onCta={() => router.push('/hats')}
          secondaryCtaLabel="Try again"
          onSecondaryCta={() => void loadAll()}
        />
      </div>
    )
  }

  return (
    <div className={styles.page}>
      <div>
        <Button
          asChild
          variant="ghost"
          appearance="link"
          size="xs"
          flush
          leadingIcon="navigation.back"
        >
          <Link href="/hats">Back to Hats</Link>
        </Button>
      </div>

      <PageHeader
        title={name.trim() || hat?.name || 'Hat Context Hub'}
        description={
          <>
            Executive hats (mandate) control layer. Defines AI authority, success metrics, and
            constraints.
            <span className={styles.headerBadges}>
              <Badge size="xs" tone={completenessTone}>
                Mandate {mandateCompleteness}%
              </Badge>
              <Badge size="xs" icon={false}>
                Autonomy: {autonomyLevel}
              </Badge>
              {companies.length > 0 && (
                <Badge size="xs" icon={false}>
                  {companies[0]?.name}
                </Badge>
              )}
            </span>
          </>
        }
        actions={
          <>
            <Button
              variant="neutral"
              size="sm"
              onClick={() => loadAll()}
              disabled={isLoading}
              title="Refresh/Reload"
              aria-label="Refresh or reload"
              iconOnly
              icon="action.refresh"
            />
            <Button
              variant="neutral"
              size="sm"
              onClick={generateMandateProposal}
              disabled={isGenerating}
              loading={isGenerating}
              leadingIcon="entity.aiModel"
            >
              AI-Generate
            </Button>
            <Button
              variant="neutral"
              size="sm"
              onClick={runSelectedHatPageTrigger}
              disabled={!selectedHatPageTriggerAutomationId || isRunningHatPageTrigger || isLoading}
              title={
                selectedHatPageTriggerAutomationId
                  ? 'Run selected page trigger behavior'
                  : 'No page-trigger behavior configured'
              }
              loading={isRunningHatPageTrigger}
              leadingIcon="action.run"
            >
              Run Trigger
            </Button>
            <Button
              size="sm"
              onClick={saveMandateProfile}
              disabled={isSavingMandate}
              loading={isSavingMandate}
              leadingIcon="action.save"
            >
              Save
            </Button>
            <Button variant="neutral" size="sm" asChild>
              <Link href={`/hats/${hatId}/snippets`}>Review Snippets</Link>
            </Button>
          </>
        }
      />
      {error && (
        <Alert tone="danger" role="alert">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {success && (
        <Alert tone="success">
          <AlertDescription>{success}</AlertDescription>
        </Alert>
      )}

      <div className={styles.sections}>
        <section className={styles.section}>
          <div className={styles.intro}>
            <h2 className={styles.introTitle}>
              <SaraIcon name="entity.contact" size="md" decorative />
              Profile
            </h2>
            <p className={styles.introText}>
              Captures personal and company identity so assistants use correct context, tone, and
              references.
            </p>
          </div>
          <div className={styles.sectionBody}>
            <PanelCard
              as="h3"
              size="lg"
              icon="entity.contact"
              title="Contact"
              actions={
                <>
                  {sectionBadge('identity')}
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={async () => {
                      const next = !historyOpen.identity
                      setHistoryOpen((prev) => ({ ...prev, identity: next }))
                      if (next) {
                        startTransition(() => {
                          void loadSectionHistory('identity').catch((err) =>
                            setError(
                              err instanceof Error ? err.message : 'Failed to load section history'
                            )
                          )
                        })
                      }
                    }}
                  >
                    History
                  </Button>
                </>
              }
            >
              {historyOpen.identity && (
                <Card size="xs" className="space-y-1 text-xs">
                  {(historyRows.identity ?? []).length === 0 ? (
                    <div className="text-sara-color-text-secondary">No history.</div>
                  ) : (
                    (historyRows.identity ?? []).map((row) => (
                      <div key={row.id} className="flex items-center justify-between gap-2">
                        <span>{formatDisplayStamp(null, row.created_at, undefined, { style: STAMP.full })}</span>
                        <Button
                          variant="neutral"
                          size="sm"
                          onClick={() => revertSection('identity', row.id)}
                        >
                          Revert
                        </Button>
                      </div>
                    ))
                  )}
                </Card>
              )}
              <div className="space-y-3">
                <div className={styles.nameRow}>
                  <Field label="Title before">
                    <Input
                      value={mandate.identity?.title_before || ''}
                      onChange={(e) =>
                        setMandate((prev) => ({
                          ...prev,
                          identity: {
                            ...(prev.identity ?? ensureMandate(null).identity!),
                            title_before: e.target.value || null,
                          },
                        }))
                      }
                    />
                  </Field>
                  <Field label="User first name">
                    <Input
                      value={mandate.identity?.user_first_name || ''}
                      onChange={(e) =>
                        setMandate((prev) => ({
                          ...prev,
                          identity: {
                            ...(prev.identity ?? ensureMandate(null).identity!),
                            user_first_name: e.target.value || null,
                          },
                        }))
                      }
                    />
                  </Field>
                  <Field label="User last name">
                    <Input
                      value={mandate.identity?.user_last_name || ''}
                      onChange={(e) =>
                        setMandate((prev) => ({
                          ...prev,
                          identity: {
                            ...(prev.identity ?? ensureMandate(null).identity!),
                            user_last_name: e.target.value || null,
                          },
                        }))
                      }
                    />
                  </Field>
                  <Field label="Title after">
                    <Input
                      value={mandate.identity?.title_after || ''}
                      onChange={(e) =>
                        setMandate((prev) => ({
                          ...prev,
                          identity: {
                            ...(prev.identity ?? ensureMandate(null).identity!),
                            title_after: e.target.value || null,
                          },
                        }))
                      }
                    />
                  </Field>
                </div>
                <div className={styles.nameRowPhone}>
                  <div className={styles.nameRowNarrowFirst}>
                    <Field label="Title before">
                      <Input
                        value={mandate.identity?.title_before || ''}
                        onChange={(e) =>
                          setMandate((prev) => ({
                            ...prev,
                            identity: {
                              ...(prev.identity ?? ensureMandate(null).identity!),
                              title_before: e.target.value || null,
                            },
                          }))
                        }
                      />
                    </Field>
                    <Field label="User first name">
                      <Input
                        value={mandate.identity?.user_first_name || ''}
                        onChange={(e) =>
                          setMandate((prev) => ({
                            ...prev,
                            identity: {
                              ...(prev.identity ?? ensureMandate(null).identity!),
                              user_first_name: e.target.value || null,
                            },
                          }))
                        }
                      />
                    </Field>
                  </div>
                  <div className={styles.nameRowNarrowLast}>
                    <Field label="User last name">
                      <Input
                        value={mandate.identity?.user_last_name || ''}
                        onChange={(e) =>
                          setMandate((prev) => ({
                            ...prev,
                            identity: {
                              ...(prev.identity ?? ensureMandate(null).identity!),
                              user_last_name: e.target.value || null,
                            },
                          }))
                        }
                      />
                    </Field>
                    <Field label="Title after">
                      <Input
                        value={mandate.identity?.title_after || ''}
                        onChange={(e) =>
                          setMandate((prev) => ({
                            ...prev,
                            identity: {
                              ...(prev.identity ?? ensureMandate(null).identity!),
                              title_after: e.target.value || null,
                            },
                          }))
                        }
                      />
                    </Field>
                  </div>
                </div>
              </div>
              <div className="space-y-3">
                <Field label="Hat Email Address">
                  <Input
                    type="email"
                    value={mandate.identity?.hat_email || ''}
                    placeholder="name@company.com"
                    onChange={(e) =>
                      setMandate((prev) => ({
                        ...prev,
                        identity: {
                          ...(prev.identity ?? ensureMandate(null).identity!),
                          hat_email: e.target.value || null,
                        },
                      }))
                    }
                  />
                </Field>
                <HatMailAccountPreferencesCard hatId={hatId} />
                <EntityKnowledgePanel
                  entityType="hat"
                  entityId={hatId}
                  title="Hat AI Knowledge"
                  description="Current canonical AI rollup, evidence, and refresh status for this hat."
                />
                <div className={styles.personRow}>
                  <div className="grid gap-1">
                    <Label>Gender</Label>
                    <Select
                      value={mandate.identity?.gender || '__none__'}
                      onValueChange={(value) =>
                        setMandate((prev) => ({
                          ...prev,
                          identity: {
                            ...(prev.identity ?? ensureMandate(null).identity!),
                            gender:
                              value === 'male' || value === 'female' || value === 'diverse'
                                ? value
                                : null,
                          },
                        }))
                      }
                    >
                      <SelectTrigger fill aria-label="Gender">
                        <SelectValue placeholder="Select gender" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="__none__">Unspecified</SelectItem>
                        <SelectItem value="male">Male (He)</SelectItem>
                        <SelectItem value="female">Female (She)</SelectItem>
                        <SelectItem value="diverse">Diverse (They)</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <Field label="Birthday">
                    <DateInputWithIcon
                      value={mandate.identity?.birthday || ''}
                      ariaLabel="Open birthday date picker"
                      onChange={(e) =>
                        setMandate((prev) => ({
                          ...prev,
                          identity: {
                            ...(prev.identity ?? ensureMandate(null).identity!),
                            birthday: e.target.value || null,
                          },
                        }))
                      }
                    />
                  </Field>
                  <Field label="LinkedIn (Contact)">
                    <Input
                      value={mandate.identity?.person_linkedin || ''}
                      placeholder="https://linkedin.com/in/..."
                      onChange={(e) =>
                        setMandate((prev) => ({
                          ...prev,
                          identity: {
                            ...(prev.identity ?? ensureMandate(null).identity!),
                            person_linkedin: e.target.value || null,
                          },
                        }))
                      }
                    />
                  </Field>
                </div>
                <div className="space-y-2">
                  <div className={styles.labelRow}>
                    <Label>Other links, blogs, websites, social media</Label>
                    <Button
                      variant="neutral"
                      size="sm"
                      onClick={() =>
                        setMandate((prev) => ({
                          ...prev,
                          identity: {
                            ...(prev.identity ?? ensureMandate(null).identity!),
                            person_links: [
                              ...(prev.identity?.person_links ?? []),
                              { label: '', url: '' },
                            ],
                          },
                        }))
                      }
                      leadingIcon="action.create"
                    >
                      Add Link
                    </Button>
                  </div>
                  {(mandate.identity?.person_links ?? []).map((entry, index) => (
                    <div key={`contact-link-${index}`} className={styles.linkRow}>
                      <Input
                        value={entry.label}
                        placeholder="Label"
                        onChange={(e) =>
                          setMandate((prev) => {
                            const rows = [...(prev.identity?.person_links ?? [])]
                            rows[index] = { ...rows[index], label: e.target.value }
                            return {
                              ...prev,
                              identity: {
                                ...(prev.identity ?? ensureMandate(null).identity!),
                                person_links: rows,
                              },
                            }
                          })
                        }
                        aria-label="Label"
                      />
                      <Input
                        value={entry.url}
                        placeholder="URL"
                        onChange={(e) =>
                          setMandate((prev) => {
                            const rows = [...(prev.identity?.person_links ?? [])]
                            rows[index] = { ...rows[index], url: e.target.value }
                            return {
                              ...prev,
                              identity: {
                                ...(prev.identity ?? ensureMandate(null).identity!),
                                person_links: rows,
                              },
                            }
                          })
                        }
                        aria-label="URL"
                      />
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() =>
                          setMandate((prev) => ({
                            ...prev,
                            identity: {
                              ...(prev.identity ?? ensureMandate(null).identity!),
                              person_links: (prev.identity?.person_links ?? []).filter(
                                (_, idx) => idx !== index
                              ),
                            },
                          }))
                        }
                        iconOnly
                        icon="action.delete"
                        aria-label={ta('remove')}
                      />
                    </div>
                  ))}
                </div>
                <div className="space-y-2">
                  <div className={styles.labelRow}>
                    <Label>Other Sources (File upload, Docs/Files from DAM)</Label>
                    <Button
                      variant="neutral"
                      size="sm"
                      onClick={() =>
                        setMandate((prev) => ({
                          ...prev,
                          identity: {
                            ...(prev.identity ?? ensureMandate(null).identity!),
                            person_sources: [...(prev.identity?.person_sources ?? []), ''],
                          },
                        }))
                      }
                      leadingIcon="action.create"
                    >
                      Add Source
                    </Button>
                  </div>
                  {(mandate.identity?.person_sources ?? []).map((entry, index) => (
                    <div key={`contact-source-${index}`} className="flex items-center gap-2">
                      <Input
                        value={entry}
                        placeholder="Source reference"
                        onChange={(e) =>
                          setMandate((prev) => {
                            const rows = [...(prev.identity?.person_sources ?? [])]
                            rows[index] = e.target.value
                            return {
                              ...prev,
                              identity: {
                                ...(prev.identity ?? ensureMandate(null).identity!),
                                person_sources: rows,
                              },
                            }
                          })
                        }
                        aria-label="Source reference"
                      />
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() =>
                          setMandate((prev) => ({
                            ...prev,
                            identity: {
                              ...(prev.identity ?? ensureMandate(null).identity!),
                              person_sources: (prev.identity?.person_sources ?? []).filter(
                                (_, idx) => idx !== index
                              ),
                            },
                          }))
                        }
                        iconOnly
                        icon="action.delete"
                        aria-label={ta('remove')}
                      />
                    </div>
                  ))}
                </div>
              </div>
            </PanelCard>
            <PanelCard
              as="h3"
              size="lg"
              icon="entity.company"
              title="Company"
              actions={sectionBadge('identity')}
            >
              <div className="space-y-3">
                <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
                  <Field label="Legal company name">
                    <Input
                      value={mandate.identity?.company?.legal_name || ''}
                      onChange={(e) =>
                        setMandate((prev) => ({
                          ...prev,
                          identity: {
                            ...(prev.identity ?? ensureMandate(null).identity!),
                            company: {
                              ...(prev.identity?.company ?? ensureMandate(null).identity!.company),
                              legal_name: e.target.value,
                            },
                          },
                        }))
                      }
                    />
                  </Field>
                  <Field label="Company name short">
                    <Input
                      value={mandate.identity?.company?.brand_name || ''}
                      onChange={(e) =>
                        setMandate((prev) => ({
                          ...prev,
                          identity: {
                            ...(prev.identity ?? ensureMandate(null).identity!),
                            company: {
                              ...(prev.identity?.company ?? ensureMandate(null).identity!.company),
                              brand_name: e.target.value || null,
                            },
                          },
                        }))
                      }
                    />
                  </Field>
                  <Field label="Industry">
                    <Input
                      value={mandate.identity?.company?.industry || ''}
                      onChange={(e) =>
                        setMandate((prev) => ({
                          ...prev,
                          identity: {
                            ...(prev.identity ?? ensureMandate(null).identity!),
                            company: {
                              ...(prev.identity?.company ?? ensureMandate(null).identity!.company),
                              industry: e.target.value || null,
                            },
                          },
                        }))
                      }
                    />
                  </Field>
                  <Field label="Website">
                    <Input
                      value={mandate.identity?.company?.website || ''}
                      onChange={(e) =>
                        setMandate((prev) => ({
                          ...prev,
                          identity: {
                            ...(prev.identity ?? ensureMandate(null).identity!),
                            company: {
                              ...(prev.identity?.company ?? ensureMandate(null).identity!.company),
                              website: e.target.value || null,
                            },
                          },
                        }))
                      }
                    />
                  </Field>
                  <Field label="User Role in Company">
                    <Input
                      value={mandate.identity?.role?.title || ''}
                      onChange={(e) =>
                        setMandate((prev) => ({
                          ...prev,
                          identity: {
                            ...(prev.identity ?? ensureMandate(null).identity!),
                            role: {
                              ...(prev.identity?.role ?? ensureMandate(null).identity!.role),
                              title: e.target.value,
                            },
                          },
                        }))
                      }
                    />
                  </Field>
                  <Field label="LinkedIn (Company)">
                    <Input
                      value={mandate.identity?.company?.linkedin || ''}
                      placeholder="https://linkedin.com/company/..."
                      onChange={(e) =>
                        setMandate((prev) => ({
                          ...prev,
                          identity: {
                            ...(prev.identity ?? ensureMandate(null).identity!),
                            company: {
                              ...(prev.identity?.company ?? ensureMandate(null).identity!.company),
                              linkedin: e.target.value || null,
                            },
                          },
                        }))
                      }
                    />
                  </Field>
                </div>
                <div className="space-y-2">
                  <div className={styles.labelRow}>
                    <Label>Other links, blogs, websites, social media</Label>
                    <Button
                      variant="neutral"
                      size="sm"
                      onClick={() =>
                        setMandate((prev) => ({
                          ...prev,
                          identity: {
                            ...(prev.identity ?? ensureMandate(null).identity!),
                            company: {
                              ...(prev.identity?.company ?? ensureMandate(null).identity!.company),
                              links: [
                                ...(prev.identity?.company?.links ?? []),
                                { label: '', url: '' },
                              ],
                            },
                          },
                        }))
                      }
                      leadingIcon="action.create"
                    >
                      Add Link
                    </Button>
                  </div>
                  {(mandate.identity?.company?.links ?? []).map((entry, index) => (
                    <div key={`company-link-${index}`} className={styles.linkRow}>
                      <Input
                        value={entry.label}
                        placeholder="Label"
                        onChange={(e) =>
                          setMandate((prev) => {
                            const rows = [...(prev.identity?.company?.links ?? [])]
                            rows[index] = { ...rows[index], label: e.target.value }
                            return {
                              ...prev,
                              identity: {
                                ...(prev.identity ?? ensureMandate(null).identity!),
                                company: {
                                  ...(prev.identity?.company ??
                                    ensureMandate(null).identity!.company),
                                  links: rows,
                                },
                              },
                            }
                          })
                        }
                        aria-label="Label"
                      />
                      <Input
                        value={entry.url}
                        placeholder="URL"
                        onChange={(e) =>
                          setMandate((prev) => {
                            const rows = [...(prev.identity?.company?.links ?? [])]
                            rows[index] = { ...rows[index], url: e.target.value }
                            return {
                              ...prev,
                              identity: {
                                ...(prev.identity ?? ensureMandate(null).identity!),
                                company: {
                                  ...(prev.identity?.company ??
                                    ensureMandate(null).identity!.company),
                                  links: rows,
                                },
                              },
                            }
                          })
                        }
                        aria-label="URL"
                      />
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() =>
                          setMandate((prev) => ({
                            ...prev,
                            identity: {
                              ...(prev.identity ?? ensureMandate(null).identity!),
                              company: {
                                ...(prev.identity?.company ??
                                  ensureMandate(null).identity!.company),
                                links: (prev.identity?.company?.links ?? []).filter(
                                  (_, idx) => idx !== index
                                ),
                              },
                            },
                          }))
                        }
                        iconOnly
                        icon="action.delete"
                        aria-label={ta('remove')}
                      />
                    </div>
                  ))}
                </div>
                <div className="space-y-2">
                  <div className={styles.labelRow}>
                    <Label>Other Sources (File upload, Docs/Files from DAM)</Label>
                    <Button
                      variant="neutral"
                      size="sm"
                      onClick={() =>
                        setMandate((prev) => ({
                          ...prev,
                          identity: {
                            ...(prev.identity ?? ensureMandate(null).identity!),
                            company: {
                              ...(prev.identity?.company ?? ensureMandate(null).identity!.company),
                              sources: [...(prev.identity?.company?.sources ?? []), ''],
                            },
                          },
                        }))
                      }
                      leadingIcon="action.create"
                    >
                      Add Source
                    </Button>
                  </div>
                  {(mandate.identity?.company?.sources ?? []).map((entry, index) => (
                    <div key={`company-source-${index}`} className="flex items-center gap-2">
                      <Input
                        value={entry}
                        placeholder="Source reference"
                        onChange={(e) =>
                          setMandate((prev) => {
                            const rows = [...(prev.identity?.company?.sources ?? [])]
                            rows[index] = e.target.value
                            return {
                              ...prev,
                              identity: {
                                ...(prev.identity ?? ensureMandate(null).identity!),
                                company: {
                                  ...(prev.identity?.company ??
                                    ensureMandate(null).identity!.company),
                                  sources: rows,
                                },
                              },
                            }
                          })
                        }
                        aria-label="Source reference"
                      />
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() =>
                          setMandate((prev) => ({
                            ...prev,
                            identity: {
                              ...(prev.identity ?? ensureMandate(null).identity!),
                              company: {
                                ...(prev.identity?.company ??
                                  ensureMandate(null).identity!.company),
                                sources: (prev.identity?.company?.sources ?? []).filter(
                                  (_, idx) => idx !== index
                                ),
                              },
                            },
                          }))
                        }
                        iconOnly
                        icon="action.delete"
                        aria-label={ta('remove')}
                      />
                    </div>
                  ))}
                </div>
              </div>
            </PanelCard>
          </div>
        </section>

        <section className={styles.section}>
          <div className={styles.intro}>
            <h2 className={styles.introTitle}>
              <SaraIcon name="entity.goal" size="md" decorative />
              Goals
            </h2>
            <p className={styles.introText}>
              Defines time-bound outcomes and success metrics that steer planning, prioritization,
              and execution.
            </p>
          </div>
          <div className={styles.sectionBody}>
            <PanelCard
              as="h3"
              size="lg"
              icon="entity.work"
              title="Focus / Projects"
              description="Add offerings, projects, and initiatives to show how the company creates value."
            >
              {(mandate.operating_model?.initiatives ?? []).map((item, index) => (
                <PanelCard
                  key={`initiative-${index}`}
                  as="h4"
                  title={<>Item #{index + 1}</>}
                  actions={
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() =>
                        setMandate((prev) => ({
                          ...prev,
                          operating_model: {
                            ...(prev.operating_model ?? ensureMandate(null).operating_model!),
                            initiatives: (prev.operating_model?.initiatives ?? []).filter(
                              (_, idx) => idx !== index
                            ),
                          },
                        }))
                      }
                      iconOnly
                      icon="action.delete"
                      aria-label={ta('remove')}
                    />
                  }
                >
                  <Field label="Name">
                    <Input
                      value={item.name || ''}
                      onChange={(e) =>
                        setMandate((prev) => {
                          const rows = [...(prev.operating_model?.initiatives ?? [])]
                          rows[index] = { ...rows[index], name: e.target.value }
                          return {
                            ...prev,
                            operating_model: {
                              ...(prev.operating_model ?? ensureMandate(null).operating_model!),
                              initiatives: rows,
                            },
                          }
                        })
                      }
                    />
                  </Field>
                  <div className="grid grid-cols-1 items-start gap-2 md:grid-cols-2">
                    <Field label="Purpose internally">
                      <Textarea
                        autoGrow
                        rows={2}
                        value={item.purpose_internal || ''}
                        onChange={(e) =>
                          setMandate((prev) => {
                            const rows = [...(prev.operating_model?.initiatives ?? [])]
                            rows[index] = {
                              ...rows[index],
                              purpose_internal: e.target.value || null,
                            }
                            return {
                              ...prev,
                              operating_model: {
                                ...(prev.operating_model ?? ensureMandate(null).operating_model!),
                                initiatives: rows,
                              },
                            }
                          })
                        }
                      />
                    </Field>
                    <Field label="Which problem(s) does it solve? (Externally)">
                      <Textarea
                        autoGrow
                        rows={2}
                        value={item.problem_external || ''}
                        onChange={(e) =>
                          setMandate((prev) => {
                            const rows = [...(prev.operating_model?.initiatives ?? [])]
                            rows[index] = {
                              ...rows[index],
                              problem_external: e.target.value || null,
                            }
                            return {
                              ...prev,
                              operating_model: {
                                ...(prev.operating_model ?? ensureMandate(null).operating_model!),
                                initiatives: rows,
                              },
                            }
                          })
                        }
                      />
                    </Field>
                  </div>
                  <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
                    <Field label="Target Outcome">
                      <Input
                        value={item.target_outcome || ''}
                        onChange={(e) =>
                          setMandate((prev) => {
                            const rows = [...(prev.operating_model?.initiatives ?? [])]
                            rows[index] = {
                              ...rows[index],
                              target_outcome: e.target.value || null,
                            }
                            return {
                              ...prev,
                              operating_model: {
                                ...(prev.operating_model ?? ensureMandate(null).operating_model!),
                                initiatives: rows,
                              },
                            }
                          })
                        }
                      />
                    </Field>
                    <Field label="Target Date">
                      <DateInputWithIcon
                        value={item.target_date || ''}
                        ariaLabel="Open target date picker"
                        onChange={(e) =>
                          setMandate((prev) => {
                            const rows = [...(prev.operating_model?.initiatives ?? [])]
                            rows[index] = {
                              ...rows[index],
                              target_date: e.target.value || null,
                            }
                            return {
                              ...prev,
                              operating_model: {
                                ...(prev.operating_model ?? ensureMandate(null).operating_model!),
                                initiatives: rows,
                              },
                            }
                          })
                        }
                      />
                    </Field>
                  </div>
                  <Field label="Briefing (How would you explain it to a customer or new employee?)">
                    <Textarea
                      autoGrow
                      rows={3}
                      value={item.briefing || ''}
                      onChange={(e) =>
                        setMandate((prev) => {
                          const rows = [...(prev.operating_model?.initiatives ?? [])]
                          rows[index] = { ...rows[index], briefing: e.target.value || null }
                          return {
                            ...prev,
                            operating_model: {
                              ...(prev.operating_model ?? ensureMandate(null).operating_model!),
                              initiatives: rows,
                            },
                          }
                        })
                      }
                    />
                  </Field>
                </PanelCard>
              ))}
              <div className="flex justify-end">
                <Button
                  variant="neutral"
                  size="sm"
                  onClick={() =>
                    setMandate((prev) => ({
                      ...prev,
                      operating_model: {
                        ...(prev.operating_model ?? ensureMandate(null).operating_model!),
                        initiatives: [
                          ...(prev.operating_model?.initiatives ?? []),
                          {
                            name: '',
                            purpose_internal: null,
                            problem_external: null,
                            target_outcome: null,
                            target_date: null,
                            briefing: null,
                          },
                        ],
                      },
                    }))
                  }
                  leadingIcon="action.create"
                >
                  Add Focus Item
                </Button>
              </div>
            </PanelCard>

            <PanelCard
              as="h3"
              size="lg"
              description="Set goals by period. Sections are automatically sorted by closest end date."
              icon="entity.goal"
              title="Goals"
              actions={
                <>
                  {sectionBadge('goals')}
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={async () => {
                      const next = !historyOpen.goals
                      setHistoryOpen((prev) => ({ ...prev, goals: next }))
                      if (next) {
                        startTransition(() => {
                          void loadSectionHistory('goals').catch((err) =>
                            setError(
                              err instanceof Error ? err.message : 'Failed to load section history'
                            )
                          )
                        })
                      }
                    }}
                  >
                    History
                  </Button>
                </>
              }
            >
              {historyOpen.goals && (
                <Card size="xs" className="space-y-1 text-xs">
                  {(historyRows.goals ?? []).map((row) => (
                    <div key={row.id} className="flex items-center justify-between gap-2">
                      <span>{formatDisplayStamp(null, row.created_at, undefined, { style: STAMP.full })}</span>
                      <Button
                        variant="neutral"
                        size="sm"
                        onClick={() => revertSection('goals', row.id)}
                      >
                        Revert
                      </Button>
                    </div>
                  ))}
                </Card>
              )}
              <div className="flex justify-end">
                <Button
                  variant="neutral"
                  size="sm"
                  onClick={() => {
                    const defaultEndDate = derivePeriodEndDate('quarter')
                    setMandate((prev) => ({
                      ...prev,
                      goals: {
                        ...(prev.goals ?? ensureMandate(null).goals!),
                        period_goals: [
                          ...(prev.goals?.period_goals ?? []),
                          {
                            period_type: 'quarter',
                            end_date: defaultEndDate,
                            goals: [
                              {
                                goal: '',
                                metric: null,
                                definition: null,
                                target: null,
                                cadence: null,
                                deadline: defaultEndDate,
                              },
                            ],
                          },
                        ],
                      },
                    }))
                  }}
                  leadingIcon="action.create"
                >
                  Add Period
                </Button>
              </div>
              {(mandate.goals?.period_goals ?? [])
                .map((group, originalIndex) => ({ group, originalIndex }))
                .sort((a, b) => {
                  const ad = a.group.end_date
                    ? new Date(a.group.end_date).getTime()
                    : Number.MAX_SAFE_INTEGER
                  const bd = b.group.end_date
                    ? new Date(b.group.end_date).getTime()
                    : Number.MAX_SAFE_INTEGER
                  return ad - bd
                })
                .map(({ group, originalIndex }) => (
                  <PanelCard
                    key={`period-group-${originalIndex}`}
                    as="h4"
                    title={
                      <>
                        {periodLabel(group.period_type)}
                        {group.end_date ? ` • Ends ${group.end_date}` : ' • End date not set'}
                      </>
                    }
                    actions={
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() =>
                          setMandate((prev) => ({
                            ...prev,
                            goals: {
                              ...(prev.goals ?? ensureMandate(null).goals!),
                              period_goals: (prev.goals?.period_goals ?? []).filter(
                                (_, idx) => idx !== originalIndex
                              ),
                            },
                          }))
                        }
                        iconOnly
                        icon="action.delete"
                        aria-label={ta('remove')}
                      />
                    }
                  >
                    <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
                      <div className="grid gap-1">
                        <Label>Period Time</Label>
                        <Select
                          value={group.period_type}
                          onValueChange={(value) =>
                            setMandate((prev) => {
                              const rows = [...(prev.goals?.period_goals ?? [])]
                              const nextPeriod =
                                value === 'month' ||
                                value === 'quarter' ||
                                value === 'year' ||
                                value === 'three_years' ||
                                value === 'custom'
                                  ? value
                                  : 'quarter'
                              const autoEndDate = derivePeriodEndDate(nextPeriod)
                              const nextGoals = [...(rows[originalIndex]?.goals ?? [])].map(
                                (entry) => ({
                                  ...entry,
                                  deadline: autoEndDate ?? entry.deadline ?? null,
                                })
                              )
                              rows[originalIndex] = {
                                ...rows[originalIndex],
                                period_type: nextPeriod,
                                end_date: autoEndDate ?? rows[originalIndex]?.end_date ?? null,
                                goals: nextGoals,
                              }
                              return {
                                ...prev,
                                goals: {
                                  ...(prev.goals ?? ensureMandate(null).goals!),
                                  period_goals: rows,
                                },
                              }
                            })
                          }
                        >
                          <SelectTrigger fill aria-label="Period Time">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="month">Month</SelectItem>
                            <SelectItem value="quarter">3 Months</SelectItem>
                            <SelectItem value="year">1 Year</SelectItem>
                            <SelectItem value="three_years">3 Years</SelectItem>
                            <SelectItem value="custom">Custom</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                      <Field label="End Date">
                        <DateInputWithIcon
                          value={group.end_date || ''}
                          ariaLabel="Open end date picker"
                          onChange={(e) =>
                            setMandate((prev) => {
                              const rows = [...(prev.goals?.period_goals ?? [])]
                              const dateValue = e.target.value || null
                              const nextGoals = [...(rows[originalIndex]?.goals ?? [])].map(
                                (entry) => ({
                                  ...entry,
                                  deadline: dateValue,
                                })
                              )
                              rows[originalIndex] = {
                                ...rows[originalIndex],
                                end_date: dateValue,
                                period_type: 'custom',
                                goals: nextGoals,
                              }
                              return {
                                ...prev,
                                goals: {
                                  ...(prev.goals ?? ensureMandate(null).goals!),
                                  period_goals: rows,
                                },
                              }
                            })
                          }
                        />
                      </Field>
                    </div>
                    {(group.goals ?? []).map((goal, goalIndex) => (
                      <PanelCard
                        key={`period-goal-${originalIndex}-${goalIndex}`}
                        as="h4"
                        title={<>Goal #{goalIndex + 1}</>}
                        actions={
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() =>
                              setMandate((prev) => {
                                const groups = [...(prev.goals?.period_goals ?? [])]
                                groups[originalIndex] = {
                                  ...groups[originalIndex],
                                  goals: (groups[originalIndex]?.goals ?? []).filter(
                                    (_, idx) => idx !== goalIndex
                                  ),
                                }
                                return {
                                  ...prev,
                                  goals: {
                                    ...(prev.goals ?? ensureMandate(null).goals!),
                                    period_goals: groups,
                                  },
                                }
                              })
                            }
                            iconOnly
                            icon="action.delete"
                            aria-label={ta('remove')}
                          />
                        }
                      >
                        <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
                          <Field label="Goal title" className="md:col-span-2">
                            <Input
                              value={goal.goal || ''}
                              onChange={(e) =>
                                setMandate((prev) => {
                                  const groups = [...(prev.goals?.period_goals ?? [])]
                                  const goals = [...(groups[originalIndex]?.goals ?? [])]
                                  goals[goalIndex] = {
                                    ...goals[goalIndex],
                                    goal: e.target.value,
                                  }
                                  groups[originalIndex] = { ...groups[originalIndex], goals }
                                  return {
                                    ...prev,
                                    goals: {
                                      ...(prev.goals ?? ensureMandate(null).goals!),
                                      period_goals: groups,
                                    },
                                  }
                                })
                              }
                            />
                          </Field>
                          <Field label="Metric">
                            <Input
                              value={goal.metric || ''}
                              onChange={(e) =>
                                setMandate((prev) => {
                                  const groups = [...(prev.goals?.period_goals ?? [])]
                                  const goals = [...(groups[originalIndex]?.goals ?? [])]
                                  goals[goalIndex] = {
                                    ...goals[goalIndex],
                                    metric: e.target.value || null,
                                  }
                                  groups[originalIndex] = { ...groups[originalIndex], goals }
                                  return {
                                    ...prev,
                                    goals: {
                                      ...(prev.goals ?? ensureMandate(null).goals!),
                                      period_goals: groups,
                                    },
                                  }
                                })
                              }
                            />
                          </Field>
                          <Field label="Target">
                            <Input
                              value={goal.target || ''}
                              onChange={(e) =>
                                setMandate((prev) => {
                                  const groups = [...(prev.goals?.period_goals ?? [])]
                                  const goals = [...(groups[originalIndex]?.goals ?? [])]
                                  goals[goalIndex] = {
                                    ...goals[goalIndex],
                                    target: e.target.value || null,
                                  }
                                  groups[originalIndex] = { ...groups[originalIndex], goals }
                                  return {
                                    ...prev,
                                    goals: {
                                      ...(prev.goals ?? ensureMandate(null).goals!),
                                      period_goals: groups,
                                    },
                                  }
                                })
                              }
                            />
                          </Field>
                          <Field label="Definition" className="md:col-span-2">
                            <Input
                              value={goal.definition || ''}
                              onChange={(e) =>
                                setMandate((prev) => {
                                  const groups = [...(prev.goals?.period_goals ?? [])]
                                  const goals = [...(groups[originalIndex]?.goals ?? [])]
                                  goals[goalIndex] = {
                                    ...goals[goalIndex],
                                    definition: e.target.value || null,
                                  }
                                  groups[originalIndex] = { ...groups[originalIndex], goals }
                                  return {
                                    ...prev,
                                    goals: {
                                      ...(prev.goals ?? ensureMandate(null).goals!),
                                      period_goals: groups,
                                    },
                                  }
                                })
                              }
                            />
                          </Field>
                          <div className="grid gap-1">
                            <Label>Cadence</Label>
                            <Select
                              value={goal.cadence || '__none__'}
                              onValueChange={(value) =>
                                setMandate((prev) => {
                                  const groups = [...(prev.goals?.period_goals ?? [])]
                                  const goals = [...(groups[originalIndex]?.goals ?? [])]
                                  goals[goalIndex] = {
                                    ...goals[goalIndex],
                                    cadence:
                                      value === 'weekly' ||
                                      value === 'monthly' ||
                                      value === 'quarterly'
                                        ? value
                                        : null,
                                  }
                                  groups[originalIndex] = { ...groups[originalIndex], goals }
                                  return {
                                    ...prev,
                                    goals: {
                                      ...(prev.goals ?? ensureMandate(null).goals!),
                                      period_goals: groups,
                                    },
                                  }
                                })
                              }
                            >
                              <SelectTrigger fill aria-label="Cadence">
                                <SelectValue placeholder="Cadence" />
                              </SelectTrigger>
                              <SelectContent>
                                <SelectItem value="__none__">none</SelectItem>
                                <SelectItem value="weekly">weekly</SelectItem>
                                <SelectItem value="monthly">monthly</SelectItem>
                                <SelectItem value="quarterly">quarterly</SelectItem>
                              </SelectContent>
                            </Select>
                          </div>
                        </div>
                      </PanelCard>
                    ))}
                    <div className="flex justify-end">
                      <Button
                        variant="neutral"
                        size="sm"
                        onClick={() =>
                          setMandate((prev) => {
                            const groups = [...(prev.goals?.period_goals ?? [])]
                            groups[originalIndex] = {
                              ...groups[originalIndex],
                              goals: [
                                ...(groups[originalIndex]?.goals ?? []),
                                {
                                  goal: '',
                                  metric: null,
                                  definition: null,
                                  target: null,
                                  cadence: null,
                                  deadline: groups[originalIndex]?.end_date || null,
                                },
                              ],
                            }
                            return {
                              ...prev,
                              goals: {
                                ...(prev.goals ?? ensureMandate(null).goals!),
                                period_goals: groups,
                              },
                            }
                          })
                        }
                        leadingIcon="action.create"
                      >
                        Add Goal
                      </Button>
                    </div>
                  </PanelCard>
                ))}
            </PanelCard>
          </div>
        </section>

        <section className={styles.section}>
          <div className={styles.intro}>
            <h2 className={styles.introTitle}>
              <SaraIcon name="entity.policy" size="md" decorative />
              Governance
            </h2>
            <p className={styles.introText}>
              Sets constraints, operating model, and stakeholder rules for safe and accountable
              decision-making.
            </p>
          </div>
          <div className={styles.sectionBody}>
            <PanelCard
              as="h3"
              size="lg"
              description="Governance guidance only. Constraints are advisory unless policy enforcement is wired."
              icon="entity.policy"
              title="Constraints"
              actions={
                <>
                  {sectionBadge('constraints')}
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={async () => {
                      const next = !historyOpen.constraints
                      setHistoryOpen((prev) => ({ ...prev, constraints: next }))
                      if (next) {
                        startTransition(() => {
                          void loadSectionHistory('constraints').catch((err) =>
                            setError(
                              err instanceof Error ? err.message : 'Failed to load section history'
                            )
                          )
                        })
                      }
                    }}
                  >
                    History
                  </Button>
                </>
              }
            >
              {historyOpen.constraints && (
                <Card size="xs" className="space-y-1 text-xs">
                  {(historyRows.constraints ?? []).map((row) => (
                    <div key={row.id} className="flex items-center justify-between gap-2">
                      <span>{formatDisplayStamp(null, row.created_at, undefined, { style: STAMP.full })}</span>
                      <Button
                        variant="neutral"
                        size="sm"
                        onClick={() => revertSection('constraints', row.id)}
                      >
                        Revert
                      </Button>
                    </div>
                  ))}
                </Card>
              )}
              <PanelCard as="h4" title="Hard Constraints">
                {(mandate.constraints?.constraints ?? []).map((entry, index) => (
                  <div key={`constraint-${index}`} className="flex items-center gap-2">
                    <Input
                      value={entry}
                      onChange={(e) =>
                        setMandate((prev) => {
                          const next = [...(prev.constraints?.constraints ?? [])]
                          next[index] = e.target.value
                          return {
                            ...prev,
                            constraints: { ...prev.constraints!, constraints: next },
                          }
                        })
                      }
                      placeholder="Constraint rule"
                      aria-label="Constraint rule"
                    />
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() =>
                        setMandate((prev) => ({
                          ...prev,
                          constraints: {
                            ...prev.constraints!,
                            constraints: (prev.constraints?.constraints ?? []).filter(
                              (_, idx) => idx !== index
                            ),
                          },
                        }))
                      }
                      iconOnly
                      icon="action.delete"
                      aria-label={ta('remove')}
                    />
                  </div>
                ))}
                <div className="flex justify-end">
                  <Button
                    variant="neutral"
                    size="sm"
                    onClick={() =>
                      setMandate((prev) => ({
                        ...prev,
                        constraints: {
                          ...prev.constraints!,
                          constraints: [...(prev.constraints?.constraints ?? []), ''],
                        },
                      }))
                    }
                    leadingIcon="action.create"
                  >
                    Add Constraint
                  </Button>
                </div>
              </PanelCard>
              <PanelCard as="h4" title="Do Not Touch">
                {(mandate.constraints?.do_not_touch ?? []).map((entry, index) => (
                  <div key={`dnt-${index}`} className="grid grid-cols-1 gap-2 md:grid-cols-2">
                    <Input
                      value={entry.system || ''}
                      placeholder="System"
                      onChange={(e) =>
                        setMandate((prev) => {
                          const next = [...(prev.constraints?.do_not_touch ?? [])]
                          next[index] = { ...next[index], system: e.target.value }
                          return {
                            ...prev,
                            constraints: { ...prev.constraints!, do_not_touch: next },
                          }
                        })
                      }
                      aria-label="System"
                    />
                    <div className="flex items-center gap-2">
                      <Input
                        value={entry.reason || ''}
                        placeholder="Reason"
                        onChange={(e) =>
                          setMandate((prev) => {
                            const next = [...(prev.constraints?.do_not_touch ?? [])]
                            next[index] = { ...next[index], reason: e.target.value }
                            return {
                              ...prev,
                              constraints: { ...prev.constraints!, do_not_touch: next },
                            }
                          })
                        }
                        aria-label="Reason"
                      />
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() =>
                          setMandate((prev) => ({
                            ...prev,
                            constraints: {
                              ...prev.constraints!,
                              do_not_touch: (prev.constraints?.do_not_touch ?? []).filter(
                                (_, idx) => idx !== index
                              ),
                            },
                          }))
                        }
                        iconOnly
                        icon="action.delete"
                        aria-label={ta('remove')}
                      />
                    </div>
                  </div>
                ))}
                <div className="flex justify-end">
                  <Button
                    variant="neutral"
                    size="sm"
                    onClick={() =>
                      setMandate((prev) => ({
                        ...prev,
                        constraints: {
                          ...prev.constraints!,
                          do_not_touch: [
                            ...(prev.constraints?.do_not_touch ?? []),
                            { system: '', reason: '' },
                          ],
                        },
                      }))
                    }
                    leadingIcon="action.create"
                  >
                    Add Do Not Touch
                  </Button>
                </div>
              </PanelCard>
            </PanelCard>
          </div>
        </section>

        <section className={styles.section}>
          <div className={styles.intro}>
            <h2 className={styles.introTitle}>
              <SaraIcon name="entity.database" size="md" decorative />
              Data & Advanced
            </h2>
            <p className={styles.introText}>
              Manages source inputs, AI-generated mandate proposals, associations, debug preview,
              and advanced controls.
            </p>
          </div>
          <div className={styles.sectionBody}>
            <PanelCard
              as="h3"
              size="lg"
              icon="entity.workflow"
              title="Operating Model"
              actions={
                <>
                  {sectionBadge('operating_model')}
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={async () => {
                      const next = !historyOpen.operating_model
                      setHistoryOpen((prev) => ({ ...prev, operating_model: next }))
                      if (next) {
                        startTransition(() => {
                          void loadSectionHistory('operating_model').catch((err) =>
                            setError(
                              err instanceof Error ? err.message : 'Failed to load section history'
                            )
                          )
                        })
                      }
                    }}
                  >
                    History
                  </Button>
                </>
              }
            >
              {historyOpen.operating_model && (
                <Card size="xs" className="space-y-1 text-xs">
                  {(historyRows.operating_model ?? []).map((row) => (
                    <div key={row.id} className="flex items-center justify-between gap-2">
                      <span>{formatDisplayStamp(null, row.created_at, undefined, { style: STAMP.full })}</span>
                      <Button
                        variant="neutral"
                        size="sm"
                        onClick={() => revertSection('operating_model', row.id)}
                      >
                        Revert
                      </Button>
                    </div>
                  ))}
                </Card>
              )}
              <PanelCard
                as="h4"
                title="Page Triggers (Hat)"
                description={
                  <>
                    Configure in Builder with event key format `page.hat.button:&lt;trigger_id&gt;`
                    and run it from this Hat page.
                  </>
                }
              >
                <div className={styles.controlAction}>
                  <Select
                    value={selectedHatPageTriggerAutomationId}
                    onValueChange={setSelectedHatPageTriggerAutomationId}
                  >
                    <SelectTrigger fill aria-label="Select behavior trigger">
                      <SelectValue placeholder="Select behavior trigger" />
                    </SelectTrigger>
                    <SelectContent>
                      {hatPageTriggerBehaviors.length === 0 ? (
                        <SelectItem value="__none__" disabled>
                          No page-trigger behaviors found
                        </SelectItem>
                      ) : (
                        hatPageTriggerBehaviors.map((item) => (
                          <SelectItem key={item.id} value={item.id}>
                            {item.name}
                            {item.trigger?.event_key
                              ? ` (${getPageTriggerId(item.trigger.event_key) || 'no-id'})`
                              : ''}
                            {(item.name || '').toLowerCase().includes('hataware') ||
                            (item.trigger?.event_key || '').toLowerCase().includes('hataware')
                              ? ' · Hat-aware (auto hat_id)'
                              : ''}
                          </SelectItem>
                        ))
                      )}
                    </SelectContent>
                  </Select>
                  <Button
                    variant="secondary"
                    size="md"
                    disabled={
                      !selectedHatPageTriggerAutomationId || isRunningHatPageTrigger || isLoading
                    }
                    onClick={runSelectedHatPageTrigger}
                    loading={isRunningHatPageTrigger}
                  >
                    Run Trigger
                  </Button>
                </div>
              </PanelCard>
              <HatSuggestionPanel hatId={hatId} hat={hat} />
              <PanelCard
                as="h4"
                title="Sent-Mail Onboarding"
                description="Separate run: ingest latest sent emails for onboarding signal extraction."
              >
                <div className="space-y-1">
                  <Label>Behavior</Label>
                  <div className={styles.controlAction}>
                    <Select
                      value={selectedSentMailOnboardingAutomationId}
                      onValueChange={setSelectedSentMailOnboardingAutomationId}
                    >
                      <SelectTrigger fill aria-label="Select sent-mail onboarding behavior">
                        <SelectValue placeholder="Select sent-mail onboarding behavior" />
                      </SelectTrigger>
                      <SelectContent>
                        {sentMailPageTriggerBehaviors.length === 0 ? (
                          <SelectItem value="__none__" disabled>
                            No sent-mail onboarding behavior found
                          </SelectItem>
                        ) : (
                          sentMailPageTriggerBehaviors.map((item) => (
                            <SelectItem key={item.id} value={item.id}>
                              {item.name}
                            </SelectItem>
                          ))
                        )}
                      </SelectContent>
                    </Select>
                    {selectedSentMailOnboardingAutomationId ? (
                      <Button variant="neutral" size="md" asChild>
                        <Link
                          href={`/automations/${selectedSentMailOnboardingAutomationId}/builder`}
                        >
                          Open in Builder
                        </Link>
                      </Button>
                    ) : null}
                  </div>
                </div>
                <div className={styles.runFilters}>
                  <div className="grid gap-1">
                    <Label>Sent Mail Window</Label>
                    <Select
                      value={sentMailOnboardingWindow}
                      onValueChange={(value) =>
                        setSentMailOnboardingWindow(value as SentMailOnboardingWindow)
                      }
                    >
                      <SelectTrigger fill aria-label="Sent Mail Window">
                        <SelectValue placeholder="Select range" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="6m">6 months</SelectItem>
                        <SelectItem value="1y">1 year</SelectItem>
                        <SelectItem value="2y">2 years</SelectItem>
                        <SelectItem value="3y">3 years</SelectItem>
                        <SelectItem value="all">All</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <Field label="Sender Filter">
                    <Input
                      type="text"
                      placeholder={
                        mandate.identity?.hat_email?.trim() ||
                        'name@company.com, second@company.com'
                      }
                      value={sentMailSenderFilter}
                      onChange={(e) => setSentMailSenderFilter(e.target.value)}
                    />
                  </Field>
                  <div className="grid gap-1">
                    <Label>Account Scope</Label>
                    <Select
                      value={sentMailAccountScope}
                      onValueChange={(value) => setSentMailAccountScope(value as AccountScope)}
                    >
                      <SelectTrigger fill aria-label="Account Scope">
                        <SelectValue placeholder="Select scope" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="primary">Primary account only</SelectItem>
                        <SelectItem value="all">All connected accounts</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>

                  <Button
                    variant="secondary"
                    size="md"
                    disabled={isRunningSentMailOnboarding || isLoading}
                    onClick={runSentMailOnboarding}
                    loading={isRunningSentMailOnboarding}
                  >
                    Run Sent-Mail Onboarding
                  </Button>
                </div>
                <div className="grid grid-cols-1 gap-2 md:grid-cols-3">
                  <Field label="Receiver Filter">
                    <Input
                      type="text"
                      placeholder="partner@company.com (optional)"
                      value={sentMailReceiverFilter}
                      onChange={(e) => setSentMailReceiverFilter(e.target.value)}
                    />
                  </Field>
                  <Field label="Subject Filter">
                    <Input
                      type="text"
                      placeholder="Keyword in subject (optional)"
                      value={sentMailSubjectFilter}
                      onChange={(e) => setSentMailSubjectFilter(e.target.value)}
                    />
                  </Field>
                  <Field label="Content Filter">
                    <Input
                      type="text"
                      placeholder="Keyword in body/snippet (optional)"
                      value={sentMailContentFilter}
                      onChange={(e) => setSentMailContentFilter(e.target.value)}
                    />
                  </Field>
                </div>
                <DataScopeBadgeRow
                  provider="Mail integrations"
                  accountScope={sentMailAccountScope}
                  senderFilter={sentMailSenderFilter.trim() || mandate.identity?.hat_email || null}
                  receiverFilter={sentMailReceiverFilter.trim() || null}
                  subjectFilter={sentMailSubjectFilter.trim() || null}
                  contentFilter={sentMailContentFilter.trim() || null}
                  windowLabel={sentMailOnboardingWindow}
                />
                <PanelCard
                  as="h4"
                  title={<>Mailbox source: {mailboxPreferenceSummary.modeLabel}</>}
                  tone="inset"
                >
                  {sentMailAccountScope !== 'all' && !hatMailPreferences ? (
                    <Skeleton size="xs" />
                  ) : (
                    <div>{mailboxPreferenceSummary.targetLabel}</div>
                  )}
                  <div className="text-sm text-sara-color-text-secondary">
                    {mailboxPreferenceSummary.detailsLabel}
                  </div>
                </PanelCard>
                <RunStatusPanel
                  title="Sent-Mail Onboarding run"
                  status={sentMailRunStatus || 'unknown'}
                  summary={
                    sentMailRunMessage ||
                    'Reads sent emails in the selected scope and writes onboarding research.'
                  }
                  runId={sentMailRunId}
                  startedAt={sentMailRunStartedAt}
                  finishedAt={sentMailRunFinishedAt}
                  diagnostics={{
                    output_location: 'Onboarding Research Results',
                    window: sentMailOnboardingWindow,
                    sender_filter:
                      sentMailSenderFilter.trim() || mandate.identity?.hat_email || null,
                    receiver_filter: sentMailReceiverFilter.trim() || null,
                    subject_filter: sentMailSubjectFilter.trim() || null,
                    content_filter: sentMailContentFilter.trim() || null,
                    account_scope: sentMailAccountScope,
                    mailbox_mode: mailboxPreferenceSummary.modeLabel,
                    mailbox_target: mailboxPreferenceSummary.targetLabel,
                    ...(sentMailRunDiagnostics || {}),
                  }}
                />
              </PanelCard>
              <PanelCard
                as="h4"
                title="Sent-Contact Intelligence"
                description="Separate workflow: map sent vs incoming counterparties and generate contact candidates for review."
              >
                <div className="space-y-1">
                  <Label>Behavior</Label>
                  <div className={styles.controlAction}>
                    <Select
                      value={selectedSentContactIntelligenceAutomationId}
                      onValueChange={setSelectedSentContactIntelligenceAutomationId}
                    >
                      <SelectTrigger fill aria-label="Select sent-contact intelligence behavior">
                        <SelectValue placeholder="Select sent-contact intelligence behavior" />
                      </SelectTrigger>
                      <SelectContent>
                        {sentContactIntelligencePageTriggerBehaviors.length === 0 ? (
                          <SelectItem value="__none__" disabled>
                            No sent-contact intelligence behavior found
                          </SelectItem>
                        ) : (
                          sentContactIntelligencePageTriggerBehaviors.map((item) => (
                            <SelectItem key={item.id} value={item.id}>
                              {item.name}
                            </SelectItem>
                          ))
                        )}
                      </SelectContent>
                    </Select>
                    {selectedSentContactIntelligenceAutomationId ? (
                      <Button variant="neutral" size="md" asChild>
                        <Link
                          href={`/automations/${selectedSentContactIntelligenceAutomationId}/builder`}
                        >
                          Open in Builder
                        </Link>
                      </Button>
                    ) : null}
                  </div>
                </div>
                <div className={styles.runFilters}>
                  <div className="grid gap-1">
                    <Label>Sent Mail Window</Label>
                    <Select
                      value={sentMailOnboardingWindow}
                      onValueChange={(value) =>
                        setSentMailOnboardingWindow(value as SentMailOnboardingWindow)
                      }
                    >
                      <SelectTrigger fill aria-label="Sent Mail Window">
                        <SelectValue placeholder="Select range" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="6m">6 months</SelectItem>
                        <SelectItem value="1y">1 year</SelectItem>
                        <SelectItem value="2y">2 years</SelectItem>
                        <SelectItem value="3y">3 years</SelectItem>
                        <SelectItem value="all">All</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <Field label="Sender Filter">
                    <Input
                      type="text"
                      placeholder={
                        mandate.identity?.hat_email?.trim() ||
                        'name@company.com, second@company.com'
                      }
                      value={sentMailSenderFilter}
                      onChange={(e) => setSentMailSenderFilter(e.target.value)}
                    />
                  </Field>
                  <div className="grid gap-1">
                    <Label>Account Scope</Label>
                    <Select
                      value={sentMailAccountScope}
                      onValueChange={(value) => setSentMailAccountScope(value as AccountScope)}
                    >
                      <SelectTrigger fill aria-label="Account Scope">
                        <SelectValue placeholder="Select scope" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="primary">Primary account only</SelectItem>
                        <SelectItem value="all">All connected accounts</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>

                  <Button
                    variant="secondary"
                    size="md"
                    disabled={isRunningSentContactIntelligence || isLoading}
                    onClick={runSentContactIntelligence}
                    loading={isRunningSentContactIntelligence}
                  >
                    Run Sent-Contact Intelligence
                  </Button>
                </div>
                <div className="grid grid-cols-1 gap-2 md:grid-cols-3">
                  <Field label="Receiver Filter">
                    <Input
                      type="text"
                      placeholder="partner@company.com (optional)"
                      value={sentMailReceiverFilter}
                      onChange={(e) => setSentMailReceiverFilter(e.target.value)}
                    />
                  </Field>
                  <Field label="Subject Filter">
                    <Input
                      type="text"
                      placeholder="Keyword in subject (optional)"
                      value={sentMailSubjectFilter}
                      onChange={(e) => setSentMailSubjectFilter(e.target.value)}
                    />
                  </Field>
                  <Field label="Content Filter">
                    <Input
                      type="text"
                      placeholder="Keyword in body/snippet (optional)"
                      value={sentMailContentFilter}
                      onChange={(e) => setSentMailContentFilter(e.target.value)}
                    />
                  </Field>
                </div>
                <DataScopeBadgeRow
                  provider="Mail integrations"
                  accountScope={sentMailAccountScope}
                  senderFilter={sentMailSenderFilter.trim() || mandate.identity?.hat_email || null}
                  receiverFilter={sentMailReceiverFilter.trim() || null}
                  subjectFilter={sentMailSubjectFilter.trim() || null}
                  contentFilter={sentMailContentFilter.trim() || null}
                  windowLabel={sentMailOnboardingWindow}
                />
                <PanelCard
                  as="h4"
                  title={<>Mailbox source: {mailboxPreferenceSummary.modeLabel}</>}
                  tone="inset"
                >
                  {sentMailAccountScope !== 'all' && !hatMailPreferences ? (
                    <Skeleton size="xs" />
                  ) : (
                    <div>{mailboxPreferenceSummary.targetLabel}</div>
                  )}
                  <div className="text-sm text-sara-color-text-secondary">
                    {mailboxPreferenceSummary.detailsLabel}
                  </div>
                </PanelCard>
                <RunStatusPanel
                  title="Sent-Contact Intelligence run"
                  status={sentContactRunStatus || 'unknown'}
                  summary={
                    sentContactRunMessage ||
                    'Maps counterparties and produces contact candidates for review.'
                  }
                  runId={sentContactRunId}
                  startedAt={sentContactRunStartedAt}
                  finishedAt={sentContactRunFinishedAt}
                  diagnostics={{
                    output_location: 'Sent-Contact Candidates',
                    window: sentMailOnboardingWindow,
                    sender_filter:
                      sentMailSenderFilter.trim() || mandate.identity?.hat_email || null,
                    receiver_filter: sentMailReceiverFilter.trim() || null,
                    subject_filter: sentMailSubjectFilter.trim() || null,
                    content_filter: sentMailContentFilter.trim() || null,
                    account_scope: sentMailAccountScope,
                    mailbox_mode: mailboxPreferenceSummary.modeLabel,
                    mailbox_target: mailboxPreferenceSummary.targetLabel,
                    ...(sentContactRunDiagnostics || {}),
                  }}
                />
                <Card size="sm" className="space-y-2">
                  <div className={styles.listFilters}>
                    <Select
                      value={sentContactCandidateStatusFilter}
                      onValueChange={(value) =>
                        setSentContactCandidateStatusFilter(value as 'all' | CandidateStatus)
                      }
                    >
                      <SelectTrigger fill size="sm" aria-label="Filter status">
                        <SelectValue placeholder="Filter status" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="all">All statuses</SelectItem>
                        <SelectItem value="pending">Pending</SelectItem>
                        <SelectItem value="accepted">Accepted</SelectItem>
                        <SelectItem value="rejected">Rejected</SelectItem>
                        <SelectItem value="merged">Merged</SelectItem>
                      </SelectContent>
                    </Select>
                    <Input
                      placeholder="Search name, email, company"
                      value={sentContactCandidateSearch}
                      onChange={(e) => setSentContactCandidateSearch(e.target.value)}
                      size="sm"
                      aria-label="Search name, email, company"
                    />
                    <Button
                      variant="neutral"
                      size="sm"
                      disabled={isSavingSentContactCandidates}
                      onClick={() => {
                        void loadSentContactCandidates({
                          status: sentContactCandidateStatusFilter,
                          search: sentContactCandidateSearch,
                        }).catch((err) =>
                          setError(
                            err instanceof Error
                              ? err.message
                              : 'Failed to load sent-contact candidates'
                          )
                        )
                      }}
                    >
                      Refresh
                    </Button>
                  </div>
                  <SentContactBlockedList
                    entries={sentContactBlocked}
                    onDismiss={() => setSentContactBlocked([])}
                  />
                  {sentContactCandidates.length === 0 ? (
                    <ActionableEmptyState
                      title="No sent-contact candidates yet"
                      description="Run Sent-Contact Intelligence, then refresh this list."
                      ctaLabel="Run Sent-Contact Intelligence"
                      onCta={() => void runSentContactIntelligence()}
                      secondaryCtaLabel="Refresh list"
                      onSecondaryCta={() =>
                        void loadSentContactCandidates({
                          status: sentContactCandidateStatusFilter,
                          search: sentContactCandidateSearch,
                        })
                      }
                    />
                  ) : (
                    <div className="min-w-0">
                      <Table density="compact">
                        <TableHeader>
                          <TableRow>
                            <TableHead>
                              <span className="sr-only">{ta('select')}</span>
                            </TableHead>
                            <TableHead>Contact</TableHead>
                            <TableHead>Email</TableHead>
                            <TableHead>Out/In</TableHead>
                            <TableHead>Last Subject</TableHead>
                            <TableHead>Quality</TableHead>
                            <TableHead>Status</TableHead>
                            <TableHead>Actions</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {sentContactCandidates.map((candidate) => {
                            const checked = selectedSentContactCandidateIds.has(candidate.id)
                            const parse = getCandidateNameParse(candidate)
                            const quality = getCandidateQualityLabel(candidate)
                            const requiresReview = Boolean(
                              parse?.requires_review || Number(parse?.confidence ?? 0) < 0.7
                            )
                            const draftName =
                              sentContactCandidateDraftNames[candidate.id] ??
                              (candidate.display_name || '')
                            return (
                              <TableRow key={candidate.id}>
                                <TableCell>
                                  <Checkbox
                                    size="sm"
                                    aria-label={candidate.display_name || candidate.email_norm}
                                    checked={checked}
                                    onCheckedChange={(checked) =>
                                      setSelectedSentContactCandidateIds((prev) => {
                                        const next = new Set(prev)
                                        if (checked === true) next.add(candidate.id)
                                        else next.delete(candidate.id)
                                        return next
                                      })
                                    }
                                  />
                                </TableCell>
                                <TableCell>
                                  <div className={styles.candidateName}>
                                    <Input
                                      value={draftName}
                                      onChange={(event) =>
                                        setSentContactCandidateDraftNames((prev) => ({
                                          ...prev,
                                          [candidate.id]: event.target.value,
                                        }))
                                      }
                                      placeholder={candidate.suggested_contact_name || 'Full name'}
                                      aria-label="Full name"
                                      size="sm"
                                    />
                                    <div className="flex items-center gap-2">
                                      <Button
                                        variant="neutral"
                                        size="sm"
                                        besideField
                                        disabled={
                                          isUpdatingSentContactCandidateId === candidate.id ||
                                          (draftName || '').trim() ===
                                            (candidate.display_name || '').trim()
                                        }
                                        onClick={() => {
                                          void updateSentContactCandidateName(
                                            candidate.id,
                                            (draftName || '').trim()
                                          )
                                        }}
                                        loading={isUpdatingSentContactCandidateId === candidate.id}
                                      >
                                        Save Name
                                      </Button>
                                      <Badge size="xs" tone={quality.tone}>
                                        {quality.label}
                                      </Badge>
                                    </div>
                                    {Array.isArray(parse?.reasons) && parse.reasons.length > 0 ? (
                                      <p className="text-xs text-sara-color-text-muted">
                                        {parse.reasons.slice(0, 2).join(', ')}
                                      </p>
                                    ) : null}
                                  </div>
                                </TableCell>
                                <TableCell>
                                  <div>{candidate.email_norm}</div>
                                  <div className="text-sara-color-text-secondary">
                                    {candidate.company_name || '-'}
                                  </div>
                                </TableCell>
                                <TableCell>
                                  {candidate.outbound_count} / {candidate.inbound_count}
                                </TableCell>
                                <TableCell>{candidate.last_subject || '-'}</TableCell>
                                <TableCell>
                                  {requiresReview ? (
                                    <Badge size="xs" tone="warning">
                                      Needs review
                                    </Badge>
                                  ) : (
                                    <Badge size="xs" tone="success">
                                      Auto-ready
                                    </Badge>
                                  )}
                                </TableCell>
                                <TableCell>
                                  <Badge size="xs" icon={false}>
                                    {candidate.status}
                                  </Badge>
                                </TableCell>
                                <TableCell>
                                  <div className={styles.rowActions}>
                                    <div className="flex items-center gap-1">
                                      <Button
                                        variant="neutral"
                                        size="sm"
                                        disabled={
                                          isSavingSentContactCandidates ||
                                          isUpdatingSentContactCandidateId === candidate.id ||
                                          candidate.status !== 'pending' ||
                                          requiresReview
                                        }
                                        onClick={() => {
                                          void acceptSentContactCandidates([candidate.id])
                                        }}
                                      >
                                        Add
                                      </Button>
                                      <Button
                                        variant="ghost"
                                        size="sm"
                                        disabled={isSavingSentContactCandidates}
                                        onClick={() => {
                                          void rejectSentContactCandidates([candidate.id])
                                        }}
                                      >
                                        Reject
                                      </Button>
                                    </div>
                                    <div className={styles.mergeRow}>
                                      <Combobox
                                        label="Merge into contact"
                                        options={contactOptions.filter(
                                          (option) =>
                                            option.value !== candidate.suggested_contact_id
                                        )}
                                        value={candidateMergeTargetById[candidate.id] || null}
                                        onValueChange={(next) => {
                                          const value = next ?? ''
                                          return setCandidateMergeTargetById((prev) => ({
                                            ...prev,
                                            [candidate.id]: value,
                                          }))
                                        }}
                                        placeholder="Merge into contact"
                                        searchLabel="Search contact..."
                                        searchPlaceholder="Search contact..."
                                        emptyMessage="No contacts found."
                                        size="sm"
                                      />
                                      <Button
                                        variant="neutral"
                                        size="sm"
                                        disabled={
                                          isMergingSentContactCandidateId === candidate.id ||
                                          !(candidateMergeTargetById[candidate.id] || '').trim()
                                        }
                                        onClick={() =>
                                          void mergeSentContactCandidate(
                                            candidate.id,
                                            candidateMergeTargetById[candidate.id]
                                          )
                                        }
                                        loading={isMergingSentContactCandidateId === candidate.id}
                                      >
                                        Merge
                                      </Button>
                                    </div>
                                  </div>
                                </TableCell>
                              </TableRow>
                            )
                          })}
                        </TableBody>
                      </Table>
                    </div>
                  )}
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="text-xs text-sara-color-text-secondary">
                      {selectedSentContactCandidateIds.size} selected
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        variant="neutral"
                        size="sm"
                        disabled={isBackfillingSentContactNames || isSavingSentContactCandidates}
                        onClick={() => void backfillAcceptedSentContactNames()}
                        loading={isBackfillingSentContactNames}
                      >
                        Backfill names
                      </Button>
                      <Button
                        variant="neutral"
                        size="sm"
                        disabled={
                          selectedSentContactCandidateIds.size === 0 ||
                          isSavingSentContactCandidates
                        }
                        onClick={() => {
                          const ids = getAutoReadyCandidateIds([...selectedSentContactCandidateIds])
                          if (ids.length === 0) {
                            setError(
                              'No auto-ready candidates selected. Save/verify names marked "Needs review" first.'
                            )
                            return
                          }
                          void acceptSentContactCandidates(ids)
                        }}
                      >
                        Add selected contacts
                      </Button>
                      <Button
                        variant="neutral"
                        size="sm"
                        disabled={
                          sentContactCandidates.length === 0 || isSavingSentContactCandidates
                        }
                        onClick={() => {
                          const ids = getAutoReadyCandidateIds(
                            sentContactCandidates.map((candidate) => candidate.id)
                          )
                          if (ids.length === 0) {
                            setError(
                              'No auto-ready candidates in the current list. Correct names first.'
                            )
                            return
                          }
                          void acceptSentContactCandidates(ids)
                        }}
                      >
                        Add all listed
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={
                          selectedSentContactCandidateIds.size === 0 ||
                          isSavingSentContactCandidates
                        }
                        onClick={() =>
                          void rejectSentContactCandidates([...selectedSentContactCandidateIds])
                        }
                      >
                        Reject selected
                      </Button>
                    </div>
                  </div>
                </Card>
              </PanelCard>
              <PanelCard
                as="h4"
                title="Onboarding Research Results"
                actions={
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      void loadAll()
                    }}
                  >
                    Refresh
                  </Button>
                }
              >
                {researchReports.length === 0 ? (
                  <ActionableEmptyState
                    title="No research reports yet"
                    description="Run Sent-Mail Onboarding to generate the first report."
                    ctaLabel="Run Sent-Mail Onboarding"
                    onCta={() => void runSentMailOnboarding()}
                    secondaryCtaLabel="Refresh"
                    onSecondaryCta={() => void loadAll()}
                  />
                ) : (
                  <div className="space-y-3">
                    {researchReports.slice(0, 5).map((report) => {
                      const quality = asRecord(report.quality_json)
                      const reportJson = asRecord(report.report_json)
                      const findings = asRecordArray(reportJson.findings)
                      return (
                        <Card key={report.id} size="sm">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="text-xs text-sara-color-text-secondary">
                              {formatDisplayStamp(null, report.created_at, undefined, { style: STAMP.full })}
                            </div>
                            <div className="flex items-center gap-2 text-xs">
                              <Badge size="xs" icon={false}>
                                confidence {Number(quality.confidence ?? 0)}
                              </Badge>
                              <Badge size="xs" icon={false}>
                                evidence {report.evidence_count}
                              </Badge>
                              <Badge size="xs" icon={false}>
                                findings {findings.length}
                              </Badge>
                            </div>
                          </div>
                          <p className="mt-2 text-sm text-sara-color-text-primary">
                            {String(reportJson.summary || 'No summary generated.')}
                          </p>
                          <div className="min-w-0">
                            <Table density="compact">
                              <TableHeader>
                                <TableRow>
                                  <TableHead>Domain</TableHead>
                                  <TableHead>Type</TableHead>
                                  <TableHead>Confidence</TableHead>
                                  <TableHead>Summary</TableHead>
                                </TableRow>
                              </TableHeader>
                              <TableBody>
                                {report.evidence_preview.length === 0 ? (
                                  <TableRow>
                                    <TableCell colSpan={4}>No evidence rows.</TableCell>
                                  </TableRow>
                                ) : (
                                  report.evidence_preview.map((row) => (
                                    <TableRow key={row.id}>
                                      <TableCell>
                                        {row.source_domain || row.source_url || '-'}
                                      </TableCell>
                                      <TableCell>{row.source_type}</TableCell>
                                      <TableCell>{row.confidence ?? '-'}</TableCell>
                                      <TableCell>{row.summary || '-'}</TableCell>
                                    </TableRow>
                                  ))
                                )}
                              </TableBody>
                            </Table>
                          </div>
                        </Card>
                      )
                    })}
                  </div>
                )}
              </PanelCard>
              <PanelCard as="h4" title="Intake Process">
                <Textarea
                  autoGrow
                  value={mandate.operating_model?.workflows?.intake || ''}
                  rows={3}
                  onChange={(e) =>
                    setMandate((prev) => ({
                      ...prev,
                      operating_model: {
                        ...prev.operating_model!,
                        workflows: {
                          ...prev.operating_model!.workflows,
                          intake: e.target.value,
                        },
                      },
                    }))
                  }
                />
              </PanelCard>
              {[
                { key: 'triage_rules', label: 'Triage Rules' },
                { key: 'approval_rules', label: 'Approval Rules' },
                { key: 'default_templates', label: 'Default Templates' },
              ].map((group) => (
                <PanelCard key={group.key} as="h4" title={group.label}>
                  {asStringArray(
                    (mandate.operating_model?.workflows as Record<string, unknown> | undefined)?.[
                      group.key
                    ]
                  ).map((entry, index) => (
                    <div key={`${group.key}-${index}`} className="flex items-center gap-2">
                      <Input
                        value={entry}
                        onChange={(e) =>
                          setMandate((prev) => {
                            const workflow = { ...prev.operating_model!.workflows }
                            const next = [
                              ...asStringArray((workflow as Record<string, unknown>)[group.key]),
                            ]
                            next[index] = e.target.value
                            ;(workflow as Record<string, unknown>)[group.key] = next
                            return {
                              ...prev,
                              operating_model: {
                                ...prev.operating_model!,
                                workflows: workflow,
                              },
                            }
                          })
                        }
                        placeholder={`${group.label} entry`}
                        aria-label={`${group.label} entry`}
                      />
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() =>
                          setMandate((prev) => {
                            const workflow = { ...prev.operating_model!.workflows }
                            ;(workflow as Record<string, unknown>)[group.key] = asStringArray(
                              (workflow as Record<string, unknown>)[group.key]
                            ).filter((_, idx) => idx !== index)
                            return {
                              ...prev,
                              operating_model: {
                                ...prev.operating_model!,
                                workflows: workflow,
                              },
                            }
                          })
                        }
                        iconOnly
                        icon="action.delete"
                        aria-label={ta('remove')}
                      />
                    </div>
                  ))}
                  <div className="flex justify-end">
                    <Button
                      variant="neutral"
                      size="sm"
                      onClick={() =>
                        setMandate((prev) => {
                          const workflow = { ...prev.operating_model!.workflows }
                          ;(workflow as Record<string, unknown>)[group.key] = [
                            ...asStringArray((workflow as Record<string, unknown>)[group.key]),
                            '',
                          ]
                          return {
                            ...prev,
                            operating_model: { ...prev.operating_model!, workflows: workflow },
                          }
                        })
                      }
                      leadingIcon="action.create"
                    >
                      Add {group.label.slice(0, -1)}
                    </Button>
                  </div>
                </PanelCard>
              ))}
              <PanelCard
                as="h4"
                title="Stakeholders"
                description="Define who is involved and how they should be engaged."
              >
                {(mandate.operating_model?.stakeholders ?? []).map((stakeholder, index) => (
                  <Card key={`stakeholder-${index}`} size="sm">
                    <div className="grid grid-cols-1 gap-3 md:grid-cols-12">
                      <div className="grid content-start gap-1 md:col-span-4">
                        <Label>Stakeholder</Label>
                        <Combobox
                          label="Select stakeholder"
                          options={contactOptions}
                          value={stakeholder.person_id || null}
                          onValueChange={(next) => {
                            const value = next ?? ''
                            return setMandate((prev) => {
                              const next = [...(prev.operating_model?.stakeholders ?? [])]
                              next[index] = {
                                ...next[index],
                                person_id: value || null,
                                name: value
                                  ? (contactLabelById.get(value) ?? next[index].name)
                                  : '',
                              }
                              return {
                                ...prev,
                                operating_model: {
                                  ...prev.operating_model!,
                                  stakeholders: next,
                                },
                              }
                            })
                          }}
                          placeholder="Select stakeholder"
                          searchLabel="Type to find a contact..."
                          searchPlaceholder="Type to find a contact..."
                          emptyMessage="No contacts found."
                        />
                      </div>
                      <div className="grid content-start gap-1 md:col-span-3">
                        <Label>Role</Label>
                        <Input
                          value={stakeholder.role || ''}
                          placeholder="Role in this operating model"
                          onChange={(e) =>
                            setMandate((prev) => {
                              const next = [...(prev.operating_model?.stakeholders ?? [])]
                              next[index] = { ...next[index], role: e.target.value }
                              return {
                                ...prev,
                                operating_model: {
                                  ...prev.operating_model!,
                                  stakeholders: next,
                                },
                              }
                            })
                          }
                          aria-label="Role in this operating model"
                        />
                      </div>
                      <div className="grid content-start gap-1 md:col-span-2">
                        <Label>Influence</Label>
                        <Select
                          value={stakeholder.influence}
                          onValueChange={(value) =>
                            setMandate((prev) => {
                              const next = [...(prev.operating_model?.stakeholders ?? [])]
                              next[index] = {
                                ...next[index],
                                influence: value as 'low' | 'medium' | 'high',
                              }
                              return {
                                ...prev,
                                operating_model: {
                                  ...prev.operating_model!,
                                  stakeholders: next,
                                },
                              }
                            })
                          }
                        >
                          <SelectTrigger fill aria-label="Influence">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="low">Low</SelectItem>
                            <SelectItem value="medium">Medium</SelectItem>
                            <SelectItem value="high">High</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                      <div className="grid content-start gap-1 md:col-span-2">
                        <Label>Communication</Label>
                        <Select
                          value={stakeholder.comms_style}
                          onValueChange={(value) =>
                            setMandate((prev) => {
                              const next = [...(prev.operating_model?.stakeholders ?? [])]
                              next[index] = {
                                ...next[index],
                                comms_style: value as 'direct' | 'formal' | 'async' | 'sync',
                              }
                              return {
                                ...prev,
                                operating_model: {
                                  ...prev.operating_model!,
                                  stakeholders: next,
                                },
                              }
                            })
                          }
                        >
                          <SelectTrigger fill aria-label="Communication">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="direct">Direct</SelectItem>
                            <SelectItem value="formal">Formal</SelectItem>
                            <SelectItem value="async">Async</SelectItem>
                            <SelectItem value="sync">Sync</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                      <div className="flex items-end justify-end md:col-span-1">
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() =>
                            setMandate((prev) => ({
                              ...prev,
                              operating_model: {
                                ...prev.operating_model!,
                                stakeholders: (prev.operating_model?.stakeholders ?? []).filter(
                                  (_, idx) => idx !== index
                                ),
                              },
                            }))
                          }
                          iconOnly
                          icon="action.delete"
                          aria-label={ta('remove')}
                        />
                      </div>
                    </div>
                  </Card>
                ))}
                <div className="flex justify-end">
                  <Button
                    variant="neutral"
                    size="sm"
                    onClick={() =>
                      setMandate((prev) => ({
                        ...prev,
                        operating_model: {
                          ...prev.operating_model!,
                          stakeholders: [
                            ...(prev.operating_model?.stakeholders ?? []),
                            {
                              person_id: null,
                              name: '',
                              role: '',
                              influence: 'medium',
                              comms_style: 'async',
                            },
                          ],
                        },
                      }))
                    }
                    leadingIcon="action.create"
                  >
                    Add Stakeholder
                  </Button>
                </div>
              </PanelCard>
            </PanelCard>

            <PanelCard
              as="h3"
              size="lg"
              icon="entity.database"
              title="Sources"
              actions={
                <>
                  {sectionBadge('sources')}
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={async () => {
                      const next = !historyOpen.sources
                      setHistoryOpen((prev) => ({ ...prev, sources: next }))
                      if (next) {
                        startTransition(() => {
                          void loadSectionHistory('sources').catch((err) =>
                            setError(
                              err instanceof Error ? err.message : 'Failed to load section history'
                            )
                          )
                        })
                      }
                    }}
                  >
                    History
                  </Button>
                </>
              }
            >
              {historyOpen.sources && (
                <Card size="xs" className="space-y-1 text-xs">
                  {(historyRows.sources ?? []).map((row) => (
                    <div key={row.id} className="flex items-center justify-between gap-2">
                      <span>{formatDisplayStamp(null, row.created_at, undefined, { style: STAMP.full })}</span>
                      <Button
                        variant="neutral"
                        size="sm"
                        onClick={() => revertSection('sources', row.id)}
                      >
                        Revert
                      </Button>
                    </div>
                  ))}
                </Card>
              )}
              {[
                { key: 'folders', label: 'Folders' },
                { key: 'docs', label: 'Docs' },
                { key: 'systems', label: 'Systems' },
                { key: 'urls', label: 'URLs' },
              ].map((group) => (
                <PanelCard
                  key={group.key}
                  as="h4"
                  title={group.label}
                  actions={
                    group.key === 'docs' && (
                      <Button
                        variant="neutral"
                        size="sm"
                        onClick={async () => {
                          const next = !damDocsOpen
                          setDamDocsOpen(next)
                          if (next && damDocs.length === 0) {
                            await loadDamDocuments({ reset: true })
                          }
                        }}
                      >
                        Add Docs from Media
                      </Button>
                    )
                  }
                >
                  {group.key === 'docs' && damDocsOpen && (
                    <Card size="xs" className="space-y-2">
                      <div className="flex items-center gap-2">
                        <Input
                          value={damDocSearch}
                          onChange={(e) => setDamDocSearch(e.target.value)}
                          placeholder="Search Media documents"
                          aria-label="Search Media documents"
                        />
                        <Button
                          variant="neutral"
                          size="sm"
                          onClick={() =>
                            loadDamDocuments({ reset: true, search: damDocSearch.trim() })
                          }
                          disabled={damDocsLoading}
                        >
                          Search
                        </Button>
                      </div>
                      <Card size="xs" className={styles.scrollList}>
                        {damDocs.length === 0 && damDocsLoading ? (
                          <Skeleton size="xs" />
                        ) : damDocs.length === 0 ? (
                          <p className="text-xs text-sara-color-text-secondary">
                            No documents found.
                          </p>
                        ) : (
                          damDocs.map((doc) => {
                            const checked = damSelectedIds.has(doc.id)
                            const label = (doc.title || doc.original_filename || 'Document').trim()
                            return (
                              <label
                                key={doc.id}
                                className="flex items-start gap-2 rounded p-1 hover:bg-sara-color-bg-hover"
                              >
                                <Checkbox
                                  flush
                                  size="sm"
                                  checked={checked}
                                  onCheckedChange={(checked) =>
                                    setDamSelectedIds((prev) => {
                                      const next = new Set(prev)
                                      if (checked === true) next.add(doc.id)
                                      else next.delete(doc.id)
                                      return next
                                    })
                                  }
                                />
                                <span className="min-w-0 text-xs">
                                  <span className="block truncate font-medium">{label}</span>
                                  <span className="block truncate text-sara-color-text-secondary">
                                    {doc.original_filename}
                                  </span>
                                </span>
                              </label>
                            )
                          })
                        )}
                      </Card>
                      <div className="flex items-center justify-between gap-2">
                        <Button
                          variant="neutral"
                          size="sm"
                          onClick={() => loadDamDocuments({ reset: false })}
                          disabled={damDocsLoading || !damDocsCursor}
                        >
                          Load More
                        </Button>
                        <Button
                          size="sm"
                          onClick={addSelectedDamDocsToSources}
                          disabled={damSelectedIds.size === 0}
                        >
                          Add Selected ( {damSelectedIds.size} )
                        </Button>
                      </div>
                    </Card>
                  )}
                  {asEditableStringArray(
                    (mandate.sources as Record<string, unknown> | null)?.[group.key]
                  ).map((entry, index) => (
                    <div key={`${group.key}-${index}`} className="flex items-center gap-2">
                      <Input
                        value={entry}
                        onChange={(e) =>
                          setMandate((prev) => {
                            const next = asEditableStringArray(
                              (prev.sources as Record<string, unknown> | null)?.[group.key]
                            )
                            next[index] = e.target.value
                            return {
                              ...prev,
                              sources: {
                                ...prev.sources!,
                                [group.key]: next,
                              } as MandateProfile['sources'],
                            }
                          })
                        }
                        placeholder={`${group.label} entry`}
                        aria-label={`${group.label} entry`}
                      />
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() =>
                          setMandate((prev) => {
                            const next = asEditableStringArray(
                              (prev.sources as Record<string, unknown> | null)?.[group.key]
                            ).filter((_, idx) => idx !== index)
                            return {
                              ...prev,
                              sources: {
                                ...prev.sources!,
                                [group.key]: next,
                              } as MandateProfile['sources'],
                            }
                          })
                        }
                        iconOnly
                        icon="action.delete"
                        aria-label={ta('remove')}
                      />
                    </div>
                  ))}
                  <div className="flex justify-end">
                    <Button
                      variant="neutral"
                      size="sm"
                      onClick={() =>
                        setMandate((prev) => ({
                          ...prev,
                          sources: {
                            ...prev.sources!,
                            [group.key]: [
                              ...asEditableStringArray(
                                (prev.sources as Record<string, unknown> | null)?.[group.key]
                              ),
                              '',
                            ],
                          } as MandateProfile['sources'],
                        }))
                      }
                      leadingIcon="action.create"
                    >
                      Add {group.label.slice(0, -1)}
                    </Button>
                  </div>
                </PanelCard>
              ))}
            </PanelCard>
          </div>
        </section>

        <Button
          size="sm"
          onClick={saveMandateProfile}
          disabled={isSavingMandate}
          loading={isSavingMandate}
        >
          Save Mandate Profile
        </Button>
      </div>

      <Accordion type="single" collapsible variant="card">
        <AccordionItem value="content">
          <AccordionTrigger>Generate Mandate from Sources</AccordionTrigger>
          <AccordionContent>
            <div className="mb-4 text-sm text-sara-color-text-secondary">
              Generation-only controls. No runtime execution settings are changed here.
            </div>
            <div className="space-y-4">
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                <div className="grid gap-1">
                  <Label>Generation Model</Label>
                  <Select
                    value={selectedGenerationModel}
                    onValueChange={(value) => {
                      setGenerationModel(value === '__none__' ? '' : value)
                    }}
                  >
                    <SelectTrigger fill aria-label="Generation Model">
                      <SelectValue placeholder="Select model" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="__none__">Select a model from Integrations</SelectItem>
                      {availableModels.length > 0
                        ? availableModels.map((model) => (
                            <SelectItem key={model.id} value={model.id}>
                              {model.name}
                            </SelectItem>
                          ))
                        : null}
                    </SelectContent>
                  </Select>
                </div>
                <div className="grid gap-1">
                  <Label>Mode</Label>
                  <Select
                    value={generationMode}
                    onValueChange={(value) =>
                      setGenerationMode(value as 'conservative' | 'strategic')
                    }
                  >
                    <SelectTrigger fill aria-label="Mode">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="conservative">Conservative</SelectItem>
                      <SelectItem value="strategic">Strategic</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>

              <div className="space-y-2">
                <div className={styles.labelRow}>
                  <Label>Prompt Override (Generation Only)</Label>
                  <Button
                    variant="neutral"
                    aria-pressed={promptOverrideEnabled}
                    size="sm"
                    onClick={() => setPromptOverrideEnabled((prev) => !prev)}
                  >
                    {promptOverrideEnabled ? 'Enabled' : 'Disabled'}
                  </Button>
                </div>
                <Textarea
                  autoGrow
                  value={promptOverride}
                  onChange={(e) => setPromptOverride(e.target.value.slice(0, 2000))}
                  rows={4}
                  disabled={!promptOverrideEnabled}
                  placeholder="Optional generation-only prompt override (max 2000 chars)."
                  aria-label="Optional generation-only prompt override (max 2000 chars)."
                />
              </div>

              <div className="space-y-2">
                <Label>Selected URLs</Label>
                <Card size="xs" className={styles.scrollList}>
                  {allSourceUrls.length === 0 ? (
                    <p className="text-xs text-sara-color-text-secondary">No URLs available.</p>
                  ) : (
                    allSourceUrls.map((url) => {
                      const checked = selectedUrls.includes(url)
                      return (
                        <label key={url} className="flex items-center gap-2 text-xs">
                          <Checkbox
                            flush
                            size="sm"
                            checked={checked}
                            onCheckedChange={(checked) => {
                              if (checked === true) {
                                setSelectedUrls((prev) =>
                                  prev.includes(url) ? prev : [...prev, url]
                                )
                              } else {
                                setSelectedUrls((prev) => prev.filter((item) => item !== url))
                              }
                            }}
                          />
                          <span className="truncate">{url}</span>
                        </label>
                      )
                    })
                  )}
                </Card>
              </div>

              <div className="flex gap-2">
                <Button
                  size="sm"
                  onClick={generateMandateProposal}
                  disabled={isGenerating}
                  loading={isGenerating}
                  leadingIcon="entity.aiModel"
                >
                  Generate
                </Button>
                <Button
                  variant="neutral"
                  size="sm"
                  onClick={applyMandateProposal}
                  disabled={!proposal?.proposal_id || proposalAcceptedSections.length === 0}
                >
                  Apply Selected Sections
                </Button>
              </div>

              {!proposedMandate ? (
                <p className="text-sm text-sara-color-text-secondary">No proposal generated yet.</p>
              ) : (
                <div className="space-y-3">
                  {(
                    [
                      'identity',
                      'goals',
                      'constraints',
                      'operating_model',
                      'sources',
                    ] as MandateSection[]
                  ).map((section) => {
                    const confidence = Number(proposal?.confidence_by_section?.[section] ?? 0)
                    const accepted = proposalAcceptedSections.includes(section)
                    const evidenceRows = Array.isArray(proposal?.evidence)
                      ? proposal.evidence.filter((row: any) => row?.section === section)
                      : []
                    const diff = proposalDiffCache[section]
                    return (
                      <Card key={section} size="sm">
                        <div className="mb-2 flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <span className="font-medium">{section}</span>
                            <Badge size="xs" icon={false}>
                              confidence: {confidence.toFixed(2)}
                            </Badge>
                          </div>
                          <Button
                            variant="neutral"
                            aria-pressed={accepted}
                            size="sm"
                            onClick={() =>
                              setProposalAcceptedSections((prev) =>
                                prev.includes(section)
                                  ? prev.filter((item) => item !== section)
                                  : [...prev, section]
                              )
                            }
                          >
                            {accepted ? 'Accept' : 'Reject'}
                          </Button>
                        </div>
                        <Accordion type="single" collapsible>
                          <AccordionItem value="content">
                            <AccordionTrigger>Evidence ({evidenceRows.length})</AccordionTrigger>
                            <AccordionContent>
                              <div className="space-y-1">
                                {evidenceRows.length === 0 ? (
                                  <div className="text-sara-color-text-secondary">
                                    No evidence rows.
                                  </div>
                                ) : (
                                  evidenceRows.map((row: any, idx: number) => (
                                    <PanelCard
                                      key={`${section}-evidence-${idx}`}
                                      as="h4"
                                      title={row.field}
                                    >
                                      <div className="text-sara-color-text-secondary">
                                        {row.source_url}
                                      </div>
                                      <div>{row.snippet}</div>
                                    </PanelCard>
                                  ))
                                )}
                              </div>
                            </AccordionContent>
                          </AccordionItem>
                        </Accordion>
                        <Accordion type="single" collapsible className="mt-2">
                          <AccordionItem value="content">
                            <AccordionTrigger>
                              Diff preview ({diff.hasDiff ? 'changes detected' : 'no changes'})
                            </AccordionTrigger>
                            <AccordionContent>
                              <div className="mt-2 grid grid-cols-1 gap-2 md:grid-cols-2">
                                <CodeBlock label={ta('currentVersion')} maxHeight="sm">
                                  {diff.currentText}
                                </CodeBlock>
                                <CodeBlock label={ta('proposedVersion')} maxHeight="sm">
                                  {diff.proposedText}
                                </CodeBlock>
                              </div>
                            </AccordionContent>
                          </AccordionItem>
                        </Accordion>
                      </Card>
                    )
                  })}
                </div>
              )}
            </div>
          </AccordionContent>
        </AccordionItem>
      </Accordion>

      <Accordion type="single" collapsible variant="card">
        <AccordionItem value="content">
          <AccordionTrigger>Associations</AccordionTrigger>
          <AccordionContent>
            <div className="space-y-4">
              <PanelCard
                as="h3"
                size="lg"
                title="Contact Associations"
                description="Normalized contacts linked to this mandate."
              >
                <div className={styles.addRow}>
                  <Combobox
                    label="Select contact"
                    options={contactOptions}
                    value={newContactId || null}
                    onValueChange={(next) => setNewContactId(next ?? '')}
                    placeholder="Select contact"
                    searchLabel="Type to find a contact..."
                    searchPlaceholder="Type to find a contact..."
                    emptyMessage="No contacts found."
                  />

                  <Input
                    value={newContactRole}
                    onChange={(e) => setNewContactRole(e.target.value)}
                    placeholder="Role in context (optional)"
                    aria-label="Role in context (optional)"
                  />
                  <Button
                    size="sm"
                    onClick={addContactLink}
                    iconOnly
                    icon="action.create"
                    aria-label={ta('add')}
                  />
                </div>
                <div className="space-y-2">
                  {contacts.length === 0 ? (
                    <p className="text-sm text-sara-color-text-secondary">No linked contacts.</p>
                  ) : (
                    contacts.map((row) => (
                      <Card key={row.id} size="xs" className="flex items-center justify-between">
                        <div className="text-sm">
                          <span>
                            {`${row.first_name} ${row.last_name}`.trim() || 'Unnamed contact'}
                          </span>
                        </div>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => removeContactLink(row.id)}
                          iconOnly
                          icon="action.delete"
                          aria-label={ta('remove')}
                        />
                      </Card>
                    ))
                  )}
                </div>
              </PanelCard>

              <PanelCard
                as="h3"
                size="lg"
                title="Company Associations"
                description="Normalized companies linked to this mandate."
              >
                <div className={styles.addRow}>
                  <Combobox
                    label="Select company"
                    options={companyOptions}
                    value={newCompanyId || null}
                    onValueChange={(next) => setNewCompanyId(next ?? '')}
                    placeholder="Select company"
                    searchLabel="Type to find a company..."
                    searchPlaceholder="Type to find a company..."
                    emptyMessage="No companies found."
                  />

                  <Button
                    size="sm"
                    onClick={addCompanyLink}
                    iconOnly
                    icon="action.create"
                    aria-label={ta('add')}
                  />
                </div>
                <div className="space-y-2">
                  {companies.length === 0 ? (
                    <p className="text-sm text-sara-color-text-secondary">No linked companies.</p>
                  ) : (
                    companies.map((row) => (
                      <Card key={row.id} size="xs" className="flex items-center justify-between">
                        <div className="text-sm">
                          <span>{row.name || 'Unnamed company'}</span>
                        </div>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => removeCompanyLink(row.id)}
                          iconOnly
                          icon="action.delete"
                          aria-label={ta('remove')}
                        />
                      </Card>
                    ))
                  )}
                </div>
              </PanelCard>

              <PanelCard
                as="h3"
                size="lg"
                title="Relationships"
                description="Generic graph links to additional entities."
              >
                <div className={styles.addRow}>
                  <Select
                    value={newEntityType}
                    onValueChange={(value) => setNewEntityType(value as HatEntityType)}
                  >
                    <SelectTrigger fill aria-label="Entity type">
                      <SelectValue placeholder="Entity type" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="contact">contact</SelectItem>
                      <SelectItem value="company">company</SelectItem>
                      <SelectItem value="project">project</SelectItem>
                      <SelectItem value="task">task</SelectItem>
                      <SelectItem value="note">note</SelectItem>
                      <SelectItem value="email_thread">email_thread</SelectItem>
                      <SelectItem value="calendar_event">calendar_event</SelectItem>
                      <SelectItem value="interaction">interaction</SelectItem>
                    </SelectContent>
                  </Select>

                  <Input
                    value={newEntityId}
                    onChange={(e) => setNewEntityId(e.target.value)}
                    placeholder="Entity ID"
                    aria-label="Entity ID"
                  />
                  <Input
                    value={newTag}
                    onChange={(e) => setNewTag(e.target.value)}
                    placeholder="Tag (optional)"
                    aria-label="Tag (optional)"
                  />
                  <Button
                    size="sm"
                    onClick={addEntityLink}
                    iconOnly
                    icon="action.create"
                    aria-label={ta('add')}
                  />
                </div>

                <div className="space-y-2">
                  {linkRows.length === 0 ? (
                    <p className="text-sm text-sara-color-text-secondary">
                      No linked entities yet.
                    </p>
                  ) : (
                    linkRows.map((row) => (
                      <Card key={row.id} size="xs" className="flex items-center justify-between">
                        <div className="space-x-2">
                          <Badge size="xs" icon={false}>
                            {row.entity_type}
                          </Badge>
                          <span className="text-xs font-mono">{row.entity_id}</span>
                          {row.tag && (
                            <Badge size="xs" icon={false}>
                              {row.tag}
                            </Badge>
                          )}
                        </div>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => removeEntityLink(row.id)}
                          iconOnly
                          icon="action.delete"
                          aria-label={ta('remove')}
                        />
                      </Card>
                    ))
                  )}
                </div>
              </PanelCard>
            </div>
          </AccordionContent>
        </AccordionItem>
      </Accordion>

      <Accordion type="single" collapsible variant="card">
        <AccordionItem value="content">
          <AccordionTrigger>Context Pack Preview</AccordionTrigger>
          <AccordionContent>
            <PanelCard
              as="h3"
              size="lg"
              title="Runtime + Debug Preview"
              description="Runtime is what AI receives. Debug is full diagnostics for inspection."
              actions={
                <Button
                  variant="neutral"
                  size="sm"
                  onClick={() => loadAll()}
                  disabled={isLoading}
                  leadingIcon="action.refresh"
                >
                  Refresh
                </Button>
              }
            >
              <div className="grid gap-2 sm:grid-cols-2">
                <StatTile
                  size="sm"
                  label="Hat"
                  value={contextPackSummary.hatName || hat?.name || 'n/a'}
                  hint={
                    <>
                      Mandate: {contextPackSummary.mandateCompleteness ?? 0}% · Autonomy:{' '}
                      {contextPackSummary.autonomyLevel || 'n/a'}
                    </>
                  }
                />
                <StatTile
                  size="sm"
                  label="Identity"
                  value={contextPackSummary.fullName || 'n/a'}
                  hint={
                    <>
                      <div>
                        {contextPackSummary.roleTitle || 'Role n/a'} ·{' '}
                        {contextPackSummary.companyLegalName || 'Company n/a'}
                      </div>
                      <div>Industry: {contextPackSummary.companyIndustry || 'n/a'}</div>
                    </>
                  }
                />
                <StatTile
                  size="sm"
                  label="Goals"
                  value={
                    <>
                      90-day: {contextPackSummary.goals90d} · Year: {contextPackSummary.goalsYear}
                    </>
                  }
                />
                <StatTile
                  size="sm"
                  label="Linked Entities"
                  value={
                    <>
                      Contacts: {contextPackSummary.linkedContacts} · Companies:{' '}
                      {contextPackSummary.linkedCompanies} · Pr:{contextPackSummary.linkedProjects}{' '}
                      · T:{contextPackSummary.linkedTasks}
                    </>
                  }
                />
                <StatTile
                  size="sm"
                  label="Sources"
                  value={
                    <>
                      Docs: {contextPackSummary.sourceCounts.docs} · URLs:{' '}
                      {contextPackSummary.sourceCounts.urls} · Folders:{' '}
                      {contextPackSummary.sourceCounts.folders} · Systems:{' '}
                      {contextPackSummary.sourceCounts.systems}
                    </>
                  }
                  className="sm:col-span-2"
                />
              </div>
              <Accordion type="single" collapsible>
                <AccordionItem value="content">
                  <AccordionTrigger>Runtime Pack (AI input JSON)</AccordionTrigger>
                  <AccordionContent>
                    <CodeBlock label="Runtime Pack (AI input JSON)" maxHeight="sm">
                      {contextPackRuntimeText}
                    </CodeBlock>
                  </AccordionContent>
                </AccordionItem>
              </Accordion>
              <Accordion type="single" collapsible>
                <AccordionItem value="content">
                  <AccordionTrigger>Debug Pack (full)</AccordionTrigger>
                  <AccordionContent>
                    <CodeBlock label="Debug Pack (full)" maxHeight="md">
                      {contextPackDebugText}
                    </CodeBlock>
                  </AccordionContent>
                </AccordionItem>
              </Accordion>
              <Accordion type="single" collapsible>
                <AccordionItem value="content">
                  <AccordionTrigger>Debug: trace_id + execution</AccordionTrigger>
                  <AccordionContent>
                    <div className="space-y-2 text-xs">
                      <div>
                        <span className="font-medium">trace_id:</span> {contextPackTrace || '-'}
                      </div>
                      <div>
                        <span className="font-medium">injection_hash:</span>{' '}
                        {(contextPackRuntime as any)?.injection_hash ||
                          (contextPackDebug as any)?.injection_hash ||
                          '-'}
                      </div>
                      <CodeBlock label="Debug: trace_id + execution" maxHeight="sm">
                        {JSON.stringify(contextPackExecution ?? {}, null, 2)}
                      </CodeBlock>
                    </div>
                  </AccordionContent>
                </AccordionItem>
              </Accordion>
            </PanelCard>
          </AccordionContent>
        </AccordionItem>
      </Accordion>

      <PanelCard
        as="h2"
        size="lg"
        title="Danger Zone"
        description="Delete this hat permanently. This action cannot be undone."
        actions={
          <Button
            variant="danger"
            size="sm"
            onClick={() => {
              setDeleteConfirmText('')
              setDeleteDialogOpen(true)
            }}
            leadingIcon="action.delete"
          >
            Delete Hat
          </Button>
        }
      />

      <AlertDialog
        open={deleteDialogOpen}
        onOpenChange={(open) => {
          setDeleteDialogOpen(open)
          if (!open) setDeleteConfirmText('')
        }}
      >
        <AlertDialogContent
          title={<>Delete hat "{name || hat?.name}"?</>}
          description="This will permanently delete this hat. To confirm, type DELETE below."
          cancelLabel="Cancel"
          confirmLabel="Delete permanently"
          confirmLoading={isDeleting}
          confirmDisabled={isDeleting || deleteConfirmText.trim().toUpperCase() !== 'DELETE'}
          onConfirm={(e) => {
            e.preventDefault()
            void deleteHat()
          }}
        >
          <Field label="Type DELETE to confirm">
            <Input
              id="delete-confirm"
              value={deleteConfirmText}
              onChange={(e) => setDeleteConfirmText(e.target.value)}
              placeholder="DELETE"
              autoComplete="off"
            />
          </Field>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
