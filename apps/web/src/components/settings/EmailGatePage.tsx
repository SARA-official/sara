'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { SectionHeader } from '@/components/settings/SectionHeader'
import { StepBModelPanel } from '@/components/settings/StepBModelPanel'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Alert,
  AlertDescription,
  Badge,
  Button,
  Card,
  CodeBlock,
  Combobox,
  InfoPopover,
  Input,
  Label,
  ListRow,
  PanelCard,
  Progress,
  SegmentedControl,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  StackedBar,
  StackedBarSwatch,
  StateNotice,
  StatTile as CanonicalStatTile,
  Switch,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  cn,
  type ComboboxOption,
  type IconName,
  type StackedBarTone,
} from '@/design-system'
import styles from './EmailGatePage.module.css'
import {
  getEmailGateScope,
  getEmailGateRunStatus,
  archiveEmailGateLaneCModel,
  getEmailGateLaneAItemDetail,
  getEmailGateLaneAItems,
  getEmailGateLaneAMetricDrilldown,
  getEmailGateLaneAMetrics,
  getEmailGateLaneARuntime,
  getEmailGateLaneASettings,
  getEmailGateLaneBItemDetail,
  getEmailGateLaneBItems,
  getEmailGateLaneBMetricDrilldown,
  getEmailGateLaneBMetrics,
  getEmailGateLaneBRuntime,
  getEmailGateLaneBSettings,
  getEmailGateLaneCModelDetail,
  getEmailGateLaneCModels,
  getEmailGateLaneCReadiness,
  getEmailGateLaneCRuntime,
  getEmailGateLaneCSettings,
  getEmailGateLaneDItemDetail,
  getEmailGateLaneDItems,
  getEmailGateLaneDMetricDrilldown,
  getEmailGateLaneDMetrics,
  getEmailGateLaneDRuntime,
  getEmailGateLaneDSettings,
  previewEmailGateLaneB,
  previewEmailGateLaneD,
  previewEmailGateLaneCCorpus,
  publishEmailGateLaneCModel,
  replayEmailGateLaneB,
  replayEmailGateLaneD,
  previewEmailGateLaneA,
  replayEmailGateLaneA,
  replayEmailGateSpamCheck,
  trainEmailGateLaneCModel,
  startEmailGateRun,
  updateEmailGateLaneCSettings,
  updateEmailGateScope,
  validateEmailGateLaneCModel,
  type EmailGateMailboxOption,
  type EmailGateLaneAItem,
  type EmailGateLaneAMetricDrilldownResponse,
  type EmailGateLaneAMetricsResponse,
  type EmailGateLaneARuntimeResponse,
  type EmailGateLaneASettings,
  type EmailGateLaneASettingsResponse,
  type EmailGateLaneBItem,
  type EmailGateLaneBMetricDrilldownResponse,
  type EmailGateLaneBMetricsResponse,
  type EmailGateLaneBRuntimeResponse,
  type EmailGateLaneBSettings,
  type EmailGateLaneBSettingsResponse,
  type EmailGateRunState,
  type EmailGateRunLaneState,
  type EmailGateLaneCSettings,
  type EmailGateLaneCSettingsResponse,
  type EmailGateLaneCRuntimeResponse,
  type EmailGateLaneDItem,
  type EmailGateLaneDMetricDrilldownResponse,
  type EmailGateLaneDMetricsResponse,
  type EmailGateLaneDRuntimeResponse,
  type EmailGateLaneDSettings,
  type EmailGateLaneDSettingsResponse,
  type EmailGateScopeResponse,
  type EmailGateScopeSettings,
} from '@/lib/api/settings-email-gate'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

const EMPTY_SETTINGS: EmailGateLaneASettings = {
  enabled: true,
  trust_drop_threshold: 15,
  trust_quarantine_threshold: 30,
  relevance_keep_high_threshold: 70,
  relevance_keep_normal_threshold: 35,
  salvage_min_relevance: 45,
  rspamd_score_multiplier: 1,
  rspamd_soft_reject_penalty: 5,
  rspamd_add_header_penalty: 8,
  rspamd_reject_penalty: 20,
  known_correspondent_trust_bonus: 12,
  reply_thread_relevance_bonus: 25,
  allow_salvage: true,
  include_auto_generated: true,
  bulk_band_enabled: true,
  sender_policy_deny_decisive: true,
  processing_lookback_days: 0,
  preview_limit: 50,
}

const EMPTY_LANE_B_SETTINGS: EmailGateLaneBSettings = {
  enabled: true,
  embedding_provider: 'sentence_transformers',
  embedding_model: '',
  embedding_version: '2026-03-22',
  top_hat_count: 5,
  route_priority_threshold: 0.78,
  route_normal_threshold: 0.55,
  route_hold_threshold: 0.38,
  cluster_margin_threshold: 0.05,
  lane_a_keep_normal_bonus: 0.05,
  lane_a_keep_high_bonus: 0.1,
  known_sender_route_bonus: 0.05,
  reply_route_bonus: 0.08,
  invitation_route_bonus: 0.07,
  transactional_route_bonus: 0.06,
  assigned_cluster_bonus: 0,
  high_similarity_cluster_bonus: 0,
  high_similarity_threshold: 0.82,
  cold_outreach_penalty: 0.18,
  newsletter_penalty: 0.08,
  low_confidence_lane_a_penalty: 0.05,
  preview_limit: 50,
}

const EMPTY_LANE_C_SETTINGS: EmailGateLaneCSettings = {
  enabled: false,
  topic_provider: 'bertopic',
  topic_model_name: 'bertopic-bge-small-v1',
  spacy_model: 'en_core_web_sm',
  language_mode: 'segmented',
  min_total_docs: 150,
  min_docs_per_language: 25,
  min_mean_text_length: 120,
  max_duplicate_ratio: 0.35,
  cluster_margin_threshold: 0.05,
  corpus_preview_limit: 200,
}

const EMPTY_LANE_D_SETTINGS: EmailGateLaneDSettings = {
  enabled: true,
  preview_limit: 100,
  lane_a_relevance_weight: 0.35,
  lane_a_trust_weight: 0.12,
  lane_b_semantic_weight: 0.43,
  relationship_weight: 0.25,
  sent_volume_weight: 0.08,
  thread_reciprocity_weight: 0.12,
  exclusion_penalty_weight: 0.2,
  lane_a_drop_blocks: true,
  lane_a_quarantine_blocks: true,
  sent_reference_window: '90d',
  relationship_count_cap: 3,
  sent_reference_max_emails: 500,
  sent_reference_mailbox_mode: 'scope',
  sent_reference_mailbox_id: null,
  ai_takeover_enabled: true,
  ai_takeover_min_confidence: 0.68,
}

const EMPTY_SCOPE: EmailGateScopeSettings = {
  window: '180d',
  max_emails: 250,
  provider: 'all',
  mailbox_id: 'all',
  direction: 'inbound',
  spam_state: 'done',
  only_stale: false,
}

function createEmptyRunLaneState(): EmailGateRunLaneState {
  return {
    status: 'idle',
    progress: 0,
    current_step: null,
    started_at: null,
    finished_at: null,
    duration_ms: 0,
    config_hash: null,
    totals: {},
    message: null,
  }
}

const EMPTY_RUN_STATUS: EmailGateRunState = {
  run_id: null,
  mode: null,
  status: 'idle',
  overall_progress: 0,
  started_at: null,
  finished_at: null,
  duration_ms: 0,
  current_lane: null,
  current_step: null,
  scope: null,
  lane_a: createEmptyRunLaneState(),
  lane_b: createEmptyRunLaneState(),
  lane_c: createEmptyRunLaneState(),
  lane_d: createEmptyRunLaneState(),
  message: null,
}

const LANE_C_SETTING_HELP: Record<string, { label: string; description: string; body: string }> = {
  topic_provider: {
    label: 'Topic provider',
    description: 'Topic-model backend used for Lane C training and publication.',
    body: 'Keep this pinned while collecting operator feedback. Changing provider or algorithm midstream breaks comparability across topic versions.',
  },
  topic_model_name: {
    label: 'Topic model name',
    description: 'Operator-visible model identifier for the current Lane C training recipe.',
    body: 'Use a stable, explicit name so published models can be compared later without guessing what training stack produced them.',
  },
  spacy_model: {
    label: 'spaCy model',
    description: 'spaCy preprocessing model used during Lane C corpus preparation.',
    body: 'This controls tokenization and lightweight linguistic cleanup before clustering. Keep it stable unless you intentionally want a new topic baseline.',
  },
  language_mode: {
    label: 'Language mode',
    description: 'Controls whether Lane C trains segmented by language or as a mixed corpus.',
    body: 'Segmented mode is safer when the corpus has meaningful multi-language volume. Mixed mode is only appropriate when language split would starve the corpus.',
  },
  corpus_preview_limit: {
    label: 'Corpus preview limit',
    description: 'Maximum number of documents shown in the Lane C corpus preview.',
    body: 'This is a UI/operator cap. Keep it large enough for inspection, but not so large that previews become unreadable.',
  },
  min_total_docs: {
    label: 'Min total docs',
    description: 'Minimum corpus size required before the corpus is considered training-ready.',
    body: 'Do not lower this casually. A small corpus produces unstable clusters and misleading publication confidence.',
  },
  min_docs_per_language: {
    label: 'Min docs per language',
    description:
      'Minimum language-specific document volume before segmented training is considered healthy.',
    body: 'This protects against publishing clusters from thin language slices that are not statistically useful.',
  },
  min_mean_text_length: {
    label: 'Min mean text length',
    description: 'Minimum average visible-text length required for the Lane C corpus.',
    body: 'This guards against training on bodies that are mostly signatures, fragments, or empty transport shells.',
  },
  max_duplicate_ratio: {
    label: 'Max duplicate ratio',
    description: 'Upper duplicate-ratio boundary before the corpus is considered unhealthy.',
    body: 'Keep this conservative. Too many duplicates make BERTopic clusters look stronger than they really are.',
  },
  cluster_margin_threshold: {
    label: 'Cluster margin',
    description: 'Margin threshold used later when Lane B assigns published Lane C clusters.',
    body: 'This is the bridge between Lane C publication and Lane B assignment confidence. Changing it affects downstream assignment strictness.',
  },
}

const SELECTED_EMAIL_STORAGE_KEY = 'sara.email-gate.lane-a.selected-email'
const TRUST_REASON_CODES = new Set([
  'rspamd_score',
  'rspamd_action',
  'sender_policy_allow',
  'sender_policy_deny',
  // Without this entry the decisive-deny drop would carry no visible reason in this panel, which
  // would break the invariant that dropped mail stays explainable in the gate surfaces.
  'sender_policy_deny_decisive',
  'sender_policy_review',
  'auto_generated',
  'auth_pass',
  'known_correspondent',
  'provider_operational_trust',
  // These two were emitted by Lane A but missing here, so the panel
  // silently dropped them.
  'bulk_band',
  'quarantine_conflict',
])
const RELEVANCE_REASON_CODES = new Set([
  'attachments_present',
  'thread_context',
  'reply_thread',
  'invitation_context',
  'transactional_context',
  'provider_operational_context',
  'dedup_status',
])

// Codes Core emits but this page does not recognize must stay visible.
// Unknown codes render verbatim with an "unrecognized" hint instead of being dropped,
// so a Core-side addition can never silently disappear from the gate surfaces.
function isKnownReasonCode(code: string) {
  return TRUST_REASON_CODES.has(code) || RELEVANCE_REASON_CODES.has(code)
}

function JsonBlock({ label, value }: { label: string; value: unknown }) {
  return (
    <CodeBlock label={label} maxHeight="md">
      {JSON.stringify(value, null, 2)}
    </CodeBlock>
  )
}

function RawJsonDetails({ title, value }: { title: string; value: unknown }) {
  return (
    <Accordion type="single" collapsible variant="card">
      <AccordionItem value="payload">
        <AccordionTrigger>{title}</AccordionTrigger>
        <AccordionContent>
          <JsonBlock label={title} value={value} />
        </AccordionContent>
      </AccordionItem>
    </Accordion>
  )
}

function MetricPill({ label, value }: { label: string; value: string | number }) {
  return (
    <Badge size="xs" icon={false}>
      <strong>{label}:</strong> {value}
    </Badge>
  )
}

function StatTile({
  label,
  value,
  tone = 'default',
}: {
  label: string
  value: string | number
  tone?: 'default' | 'success' | 'danger' | 'muted'
}) {
  return (
    <CanonicalStatTile
      size="sm"
      label={label}
      value={value}
      tone={tone === 'success' || tone === 'danger' ? tone : 'neutral'}
    />
  )
}

/** Rows in the shape of the list that is still loading. */
function LoadingRows({ count = 3 }: { count?: number }) {
  return (
    <div className="space-y-sara-2" aria-busy="true">
      {Array.from({ length: count }, (_, index) => (
        <Skeleton key={index} size="lg" />
      ))}
    </div>
  )
}

function SummaryList({
  title,
  values,
  onSelect,
}: {
  title: string
  values: Record<string, number | string>
  onSelect?: (key: string) => void
}) {
  const entries = Object.entries(values)
  return (
    <PanelCard as="h4" tone="inset" title={title}>
      {entries.length === 0 ? (
        <StateNotice kind="empty" message="No data yet." />
      ) : (
        <div className="[--sara-hit-neighbour-gap-block:var(--sara-space-1)] space-y-sara-1">
          {entries.map(([key, value]) =>
            onSelect ? (
              <Button
                key={key}
                variant="neutral"
                size="sm"
                align="start"
                onClick={() => onSelect(key)}
              >
                <span className={styles.pair}>
                  <span>{key.replace(/_/g, ' ')}</span>
                  <strong className={styles.number}>{value}</strong>
                </span>
              </Button>
            ) : (
              <div key={key} className={cn(styles.text, styles.pair)}>
                <span>{key.replace(/_/g, ' ')}</span>
                <strong className={styles.number}>{value}</strong>
              </div>
            )
          )}
        </div>
      )}
    </PanelCard>
  )
}

function ConfigField({
  label,
  description,
  helpTitle,
  helpBody,
  children,
}: {
  label: string
  description?: string
  helpTitle?: string
  helpBody?: string
  children: React.ReactNode
}) {
  return (
    <div className={styles.configField}>
      <div className="flex items-start justify-between gap-sara-2">
        <div>
          <Label>{label}</Label>
          {description ? <p className={styles.meta}>{description}</p> : null}
        </div>
        {helpTitle && helpBody ? <HelpPopover title={helpTitle} body={helpBody} /> : null}
      </div>
      {children}
    </div>
  )
}

function HelpPopover({ title, body }: { title: string; body: string }) {
  return (
    <InfoPopover label={title}>
      <div className={styles.strong}>{title}</div>
      <div className={cn(styles.secondary, 'mt-sara-2 whitespace-pre-line')}>{body}</div>
    </InfoPopover>
  )
}

function formatReasonCodeLabel(code: string) {
  return code.replace(/_/g, ' ')
}

function formatEmailSubject(value: unknown): string {
  if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    if (typeof record.subject === 'string' && record.subject.trim().length > 0) {
      return record.subject.trim()
    }
  }
  return '(no subject)'
}

function formatEmailSender(value: unknown): string {
  if (!value) return '-'
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : '-'
  }
  if (Array.isArray(value) && value.length > 0) {
    return formatEmailSender(value[0])
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    const email =
      typeof record.email === 'string'
        ? record.email.trim()
        : typeof record.address === 'string'
          ? record.address.trim()
          : ''
    const name = typeof record.name === 'string' ? record.name.trim() : ''
    if (name && email) return `${name} <${email}>`
    if (email) return email
    if (name) return name
  }
  return '-'
}

function shortHash(value: unknown) {
  return typeof value === 'string' && value.length > 0 ? value.slice(0, 12) : '-'
}

function formatDurationMs(value: unknown): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return '-'
  if (value < 1000) return `${Math.round(value)} ms`
  const seconds = Math.round(value / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  const remainderSeconds = seconds % 60
  if (minutes < 60) return `${minutes}m ${remainderSeconds}s`
  const hours = Math.floor(minutes / 60)
  const remainderMinutes = minutes % 60
  return `${hours}h ${remainderMinutes}m`
}

const RUN_STATE_TONE: Record<string, 'neutral' | 'info' | 'success' | 'warning' | 'danger'> = {
  running: 'info',
  done: 'success',
  error: 'danger',
  not_ready: 'warning',
}

const RUN_STATE_ICON: Record<string, IconName> = {
  running: 'status.running',
  processing: 'status.running',
  pending: 'status.pending',
  waiting: 'status.pending',
  done: 'status.success',
  error: 'status.failed',
  not_ready: 'status.warning',
}

function RunStateBadge({ status, children }: { status: string; children: React.ReactNode }) {
  return (
    <Badge
      size="xs"
      tone={RUN_STATE_TONE[status] ?? 'neutral'}
      icon={RUN_STATE_ICON[status] ?? 'status.notStarted'}
    >
      {children}
    </Badge>
  )
}

/** One mail of a lane list: subject, sender and the states of the lanes as chips. */
function EmailRow({
  subject,
  sender,
  selected,
  onSelect,
  children,
}: {
  subject: string
  sender: string
  selected: boolean
  onSelect: () => void
  children: React.ReactNode
}) {
  return (
    <ListRow selected={selected} onClick={onSelect} title={subject} preview={sender}>
      <span className="flex flex-wrap gap-sara-1">{children}</span>
    </ListRow>
  )
}

function renderMetricPills(values: Record<string, unknown>) {
  return Object.entries(values)
    .filter(([, value]) => ['string', 'number', 'boolean'].includes(typeof value))
    .map(([key, value]) => (
      <MetricPill key={key} label={key.replace(/_/g, ' ')} value={String(value)} />
    ))
}

function RunStepCard({
  title,
  status,
  description,
  children,
}: {
  title: string
  status: EmailGateRunLaneState['status']
  description: string
  children?: React.ReactNode
}) {
  return (
    <PanelCard
      as="h5"
      title={title}
      description={description}
      actions={<RunStateBadge status={status}>{status.replace(/_/g, ' ')}</RunStateBadge>}
    >
      {children}
    </PanelCard>
  )
}

function ProgressBar({
  label,
  value,
  tone = 'info',
}: {
  label: string
  value: number
  tone?: 'info' | 'success' | 'warning'
}) {
  return (
    <Progress
      visuallyHiddenHeader
      size="sm"
      label={label}
      statusText={`${value}%`}
      value={value}
      tone={tone}
    />
  )
}

const REASON_CODE_HELP: Record<string, { title: string; body: string }> = {
  rspamd_score: {
    title: 'Rspamd score',
    body: 'Penalty from the spam engine score. Higher positive Rspamd scores reduce trust. This is an input signal, not a final spam verdict.',
  },
  rspamd_action: {
    title: 'Rspamd action',
    body: 'Penalty from the spam engine action such as `soft reject` or `reject`. This affects trust, but it does not automatically mean the email is unwanted.',
  },
  auth_pass: {
    title: 'Auth pass',
    body: 'Authentication pass means SPF, DKIM, and/or DMARC checks passed on the sender infrastructure. This says the sender domain/infrastructure authenticated correctly. It does not mean the content is good, relevant, or non-spam.',
  },
  thread_context: {
    title: 'Thread context',
    body: 'This bonus only means the email belongs to a persisted thread in SARA (`thread_id` with multiple stored messages). It does not mean the thread is legitimate, useful, or desired.',
  },
  reply_thread: {
    title: 'Reply thread',
    body: 'This bonus now requires two things: a reply-like subject prefix (`Re:` / `AW:` / `WG:`) and actual prior message context in the persisted thread. The prefix alone is not enough.',
  },
  dedup_status: {
    title: 'Dedup status',
    body: 'Dedup is the current duplicate/near-duplicate assessment for the message content fingerprint. Weight 0 means it explains state but does not directly move the score.',
  },
  known_correspondent: {
    title: 'Known correspondent',
    body: 'The sender email already exists in SARA contact points. This is a trust-supporting signal, not proof that the current message is wanted.',
  },
  provider_operational_trust: {
    title: 'Provider operational trust',
    body: 'Trust bonus for authenticated provider-operational mail such as hosting, billing, policy, or SaaS account notices.',
  },
  bulk_band: {
    title: 'Bulk band',
    body: 'Explains the presentational bulk-band assessment for this message. Weight 0: it gates LLM enrichment only and never drops mail.',
  },
  quarantine_conflict: {
    title: 'Quarantine conflict',
    body: 'Lane A only quarantines low-trust mail when conflicting keep-signals make an outright drop unsafe. Weight 0: this explains the quarantine decision, it does not move the score.',
  },
}

function summarizeReasonValue(code: string, value: unknown): string | null {
  if (value == null) return null
  if (code === 'auth_pass' && value && typeof value === 'object') {
    const row = value as Record<string, unknown>
    const parts = ['spf', 'dkim', 'dmarc'].filter((key) => row[`${key}_pass`] === true)
    const source = typeof row.source === 'string' ? row.source : null
    return parts.length > 0 ? `${parts.join(' + ')}${source ? ` · ${source}` : ''}` : source
  }
  if (code === 'thread_context' && value && typeof value === 'object') {
    const row = value as Record<string, unknown>
    return `${String(row.thread_message_count ?? '?')} msgs${row.source ? ` · ${String(row.source)}` : ''}`
  }
  if (code === 'reply_thread' && value && typeof value === 'object') {
    const row = value as Record<string, unknown>
    return `prior msgs ${String(row.prior_message_count ?? '?')}, outbound ${String(row.prior_outbound_count ?? 0)}, other sender ${String(row.prior_other_sender_count ?? 0)}`
  }
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value)
  }
  return null
}

function ReasonCodeList({ value }: { value: unknown }) {
  if (!Array.isArray(value) || value.length === 0) {
    return <span>-</span>
  }

  return (
    <div className="flex flex-wrap gap-2">
      {value.map((entry, index) => {
        if (!entry || typeof entry !== 'object') {
          return (
            <Badge key={index} size="xs" icon={false}>
              {String(entry)}
            </Badge>
          )
        }

        const reason = entry as Record<string, unknown>
        const code = typeof reason.code === 'string' ? reason.code : `reason_${index + 1}`
        const known = isKnownReasonCode(code)
        const weight =
          typeof reason.weight === 'number'
            ? `${reason.weight > 0 ? '+' : ''}${reason.weight}`
            : null
        const valueSummary = summarizeReasonValue(code, reason.value)
        const help = REASON_CODE_HELP[code]

        return (
          <span key={`${code}-${index}`} className="inline-flex items-center">
            <Badge size="xs" tone={known ? 'neutral' : 'warning'} icon={known ? false : undefined}>
              {known ? formatReasonCodeLabel(code) : code}
              {weight ? ` (${weight})` : ''}
              {valueSummary ? ` · ${valueSummary}` : ''}
              {known ? null : ' · unrecognized code'}
            </Badge>
            {help ? (
              <HelpPopover title={help.title} body={help.body} />
            ) : known ? null : (
              <HelpPopover
                title="Unrecognized reason code"
                body="Core emitted this reason code, but this page has no label for it yet. It is shown verbatim so no gate reasoning is ever hidden. If it appears regularly, add it to the reason-code lists in EmailGatePage."
              />
            )}
          </span>
        )
      })}
    </div>
  )
}

function filterReasonCodes(value: unknown, bucket: 'trust' | 'relevance') {
  if (!Array.isArray(value)) return []
  const allowed = bucket === 'trust' ? TRUST_REASON_CODES : RELEVANCE_REASON_CODES
  return value.filter((entry) => {
    // Malformed entries surface once (trust panel) via ReasonCodeList's raw-string
    // fallback instead of vanishing.
    if (!entry || typeof entry !== 'object') return bucket === 'trust'
    const code =
      typeof (entry as Record<string, unknown>).code === 'string'
        ? String((entry as Record<string, unknown>).code)
        : ''
    if (allowed.has(code)) return true
    // Unknown codes must never be hidden. They are surfaced once, in the
    // trust panel, marked as unrecognized by ReasonCodeList.
    return bucket === 'trust' && !isKnownReasonCode(code)
  })
}

function ScoreList({ value }: { value: unknown }) {
  if (!Array.isArray(value) || value.length === 0) {
    return <span>-</span>
  }
  return (
    <div className="flex flex-wrap gap-2">
      {value.map((entry, index) => {
        if (!entry || typeof entry !== 'object') {
          return null
        }
        const row = entry as Record<string, unknown>
        const label =
          typeof row.hat_name === 'string'
            ? row.hat_name
            : typeof row.cluster_uuid === 'string'
              ? row.cluster_uuid
              : `score_${index + 1}`
        const score =
          typeof row.score === 'number'
            ? row.score
            : typeof row.similarity === 'number'
              ? row.similarity
              : null
        return (
          <Badge key={`${label}-${index}`} size="xs" icon={false}>
            {label}
            {score != null ? ` (${score})` : ''}
          </Badge>
        )
      })}
    </div>
  )
}

function RouteComponentList({ value }: { value: unknown }) {
  if (!Array.isArray(value) || value.length === 0) {
    return <span>-</span>
  }

  return (
    <div className="flex flex-wrap gap-2">
      {value.map((entry, index) => {
        if (!entry || typeof entry !== 'object') return null
        const row = entry as Record<string, unknown>
        const code = typeof row.code === 'string' ? row.code : `component_${index + 1}`
        const delta =
          typeof row.delta === 'number'
            ? `${row.delta > 0 ? '+' : ''}${row.delta.toFixed(2)}`
            : null
        const rawValue =
          typeof row.value === 'number'
            ? row.value.toFixed(4)
            : row.value != null
              ? String(row.value)
              : null
        return (
          <Badge key={`${code}-${index}`} size="xs" icon={false}>
            {formatReasonCodeLabel(code)}
            {delta ? ` (${delta})` : ''}
            {rawValue ? ` [${rawValue}]` : ''}
          </Badge>
        )
      })}
    </div>
  )
}

function DistributionBar({
  title,
  values,
  toneMap = {},
  helpTitle,
  helpBody,
}: {
  title: string
  values: Record<string, number | string>
  toneMap?: Record<string, StackedBarTone>
  helpTitle?: string
  helpBody?: string
}) {
  const entries = Object.entries(values).filter(([, value]) => typeof value === 'number')
  const total = entries.reduce((sum, [, value]) => sum + Number(value), 0)
  return (
    <PanelCard
      as="h4"
      tone="inset"
      title={title}
      actions={
        helpTitle && helpBody ? <HelpPopover title={helpTitle} body={helpBody} /> : undefined
      }
    >
      {entries.length === 0 || total === 0 ? (
        <StateNotice kind="empty" message="No data yet." />
      ) : (
        <>
          <StackedBar
            label={title}
            segments={entries.map(([key, value]) => ({
              key,
              label: key.replace(/_/g, ' '),
              count: Number(value),
              tone: toneMap[key] ?? 'open',
            }))}
          />
          <div className="space-y-sara-1">
            {entries.map(([key, value]) => (
              <div key={key} className={cn(styles.meta, styles.pair)}>
                <span className="flex items-center gap-sara-2">
                  <StackedBarSwatch tone={toneMap[key] ?? 'open'} />
                  <span>{key.replace(/_/g, ' ')}</span>
                </span>
                <strong className={styles.number}>
                  {value} · {Math.round((Number(value) / total) * 100)}%
                </strong>
              </div>
            ))}
          </div>
        </>
      )}
    </PanelCard>
  )
}

function ClusterSummaryList({ value }: { value: unknown }) {
  if (!Array.isArray(value) || value.length === 0) {
    return <StateNotice kind="empty" message="No published clusters stored on this model yet." />
  }

  return (
    <div className="grid gap-sara-3 md:grid-cols-2">
      {value.map((entry, index) => {
        if (!entry || typeof entry !== 'object') return null
        const cluster = entry as Record<string, unknown>
        const keywords = Array.isArray(cluster.keywords) ? cluster.keywords : []
        return (
          <PanelCard
            key={`${String(cluster.cluster_uuid || index)}`}
            as="h5"
            tone="inset"
            title={String(cluster.label || cluster.cluster_uuid || `cluster_${index + 1}`)}
          >
            <div className="flex flex-wrap gap-sara-2">
              <MetricPill label="Docs" value={String(cluster.doc_count ?? 0)} />
              <MetricPill label="P10" value={String(cluster.similarity_p10 ?? '-')} />
            </div>
            {keywords.length > 0 ? <TermList terms={keywords} /> : null}
          </PanelCard>
        )
      })}
    </div>
  )
}

function TermList({
  terms,
  tone = 'neutral',
}: {
  terms: readonly unknown[]
  tone?: 'neutral' | 'success'
}) {
  return (
    <div className="flex flex-wrap gap-sara-1">
      {terms.map((term, index) => (
        <Badge key={`${String(term)}-${index}`} size="xs" tone={tone} icon={false}>
          {String(term)}
        </Badge>
      ))}
    </div>
  )
}

function ValidationIssueList({
  issues,
  tone,
  emptyLabel,
}: {
  issues: unknown
  tone: 'danger' | 'warning'
  emptyLabel: string
}) {
  if (!Array.isArray(issues) || issues.length === 0) {
    return <span className={styles.meta}>{emptyLabel}</span>
  }

  return (
    <span className="flex flex-wrap gap-sara-1">
      {issues.map((entry, index) => (
        <Badge key={`${String(entry)}-${index}`} size="xs" tone={tone}>
          {String(entry).replace(/_/g, ' ')}
        </Badge>
      ))}
    </span>
  )
}

function ClusterQualityInspector({ value }: { value: unknown }) {
  if (!Array.isArray(value) || value.length === 0) {
    return <StateNotice kind="empty" message="No cluster-quality diagnostics stored yet." />
  }

  return (
    <div className="grid gap-sara-3">
      {value.map((entry, index) => {
        if (!entry || typeof entry !== 'object') return null
        const cluster = entry as Record<string, unknown>
        const rawTerms = Array.isArray(cluster.top_terms_raw) ? cluster.top_terms_raw : []
        const filteredTerms = Array.isArray(cluster.top_terms_filtered)
          ? cluster.top_terms_filtered
          : []
        const warnings = Array.isArray(cluster.warnings) ? cluster.warnings : []
        const stopwordRatio =
          typeof cluster.stopword_ratio === 'number' ? cluster.stopword_ratio : null

        return (
          <PanelCard
            key={`${String(cluster.cluster_uuid || index)}`}
            as="h5"
            tone="inset"
            title={String(cluster.label || cluster.cluster_uuid || `cluster_${index + 1}`)}
            actions={
              <ValidationIssueList
                issues={warnings}
                tone={warnings.includes('stopword_dominant') ? 'danger' : 'warning'}
                emptyLabel="No cluster warnings."
              />
            }
          >
            <div className="flex flex-wrap gap-sara-2">
              <MetricPill label="Docs" value={String(cluster.doc_count ?? 0)} />
              <MetricPill
                label="Stopword ratio"
                value={stopwordRatio != null ? stopwordRatio.toFixed(2) : '-'}
              />
            </div>
            <div className="grid gap-sara-4 lg:grid-cols-2">
              <div className="space-y-sara-2">
                <div className={styles.label}>Raw top terms</div>
                {rawTerms.length > 0 ? (
                  <TermList terms={rawTerms} />
                ) : (
                  <span className={styles.meta}>No raw terms stored.</span>
                )}
              </div>
              <div className="space-y-sara-2">
                <div className={styles.label}>Filtered topic terms</div>
                {filteredTerms.length > 0 ? (
                  <TermList terms={filteredTerms} tone="success" />
                ) : (
                  <span className={styles.meta}>No distinct filtered terms survived.</span>
                )}
              </div>
            </div>
          </PanelCard>
        )
      })}
    </div>
  )
}

function formatSignedDelta(current: number, previous: number) {
  const delta = current - previous
  if (delta === 0) return '0'
  return `${delta > 0 ? '+' : ''}${delta.toFixed(2)}`
}

function summarizeVectorizerConfig(value: unknown) {
  if (!value || typeof value !== 'object') return '-'
  const row = value as Record<string, unknown>
  const ngram = Array.isArray(row.ngram_range) ? row.ngram_range.join('-') : 'n/a'
  const minDf = row.min_df != null ? String(row.min_df) : 'n/a'
  const maxDf = row.max_df != null ? String(row.max_df) : 'n/a'
  const reduce = row.reduce_frequent_words === true ? 'reduce frequent' : 'default c-TF-IDF'
  return `${ngram}gram · min_df ${minDf} · max_df ${maxDf} · ${reduce}`
}

function formatModelTimestamp(value: unknown) {
  if (typeof value !== 'string' || !value) return null
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return null
  return formatDisplayStamp(null, date, undefined, { style: STAMP.short })
}

function ModelComparisonPanel({
  current,
  previous,
}: {
  current: Record<string, any> | null
  previous: Record<string, any> | null
}) {
  if (!current || !previous) {
    return (
      <StateNotice
        kind="empty"
        message="Need at least two stored Lane C model versions before comparison is meaningful."
      />
    )
  }

  const currentValidation = (current.validation_json || {}) as Record<string, any>
  const previousValidation = (previous.validation_json || {}) as Record<string, any>

  const comparisons = [
    {
      label: 'Clusters',
      current: Number(current.cluster_count || 0),
      previous: Number(previous.cluster_count || 0),
    },
    {
      label: 'Assigned docs',
      current: Number(currentValidation.assigned_doc_count || 0),
      previous: Number(previousValidation.assigned_doc_count || 0),
    },
    {
      label: 'Outlier ratio',
      current: Number(currentValidation.outlier_ratio || 0),
      previous: Number(previousValidation.outlier_ratio || 0),
    },
    {
      label: 'Stopword fails',
      current: Number(current.stopword_fail_count || 0),
      previous: Number(previous.stopword_fail_count || 0),
    },
  ]

  return (
    <div className="space-y-sara-4">
      <div className="flex flex-wrap gap-sara-2">
        <MetricPill label="Current" value={String(current.version_key || '-')} />
        <MetricPill label="Previous" value={String(previous.version_key || '-')} />
        <MetricPill label="Current routing-safe" value={String(Boolean(current.routing_safe))} />
        <MetricPill label="Previous routing-safe" value={String(Boolean(previous.routing_safe))} />
      </div>
      <div className="grid gap-sara-3 md:grid-cols-2 xl:grid-cols-4">
        {comparisons.map((entry) => (
          <CanonicalStatTile
            key={entry.label}
            size="sm"
            label={entry.label}
            value={`current ${entry.current}`}
            hint={`previous ${entry.previous} · delta ${formatSignedDelta(entry.current, entry.previous)}`}
          />
        ))}
      </div>
      <div className="grid gap-sara-4 lg:grid-cols-2">
        <PanelCard as="h4" title="Current critical checks">
          <ValidationIssueList
            issues={current.validation_result_json?.critical_checks}
            tone="danger"
            emptyLabel="No current critical checks."
          />
          <div className={styles.label}>Current warnings</div>
          <ValidationIssueList
            issues={current.validation_result_json?.warnings}
            tone="warning"
            emptyLabel="No current warnings."
          />
        </PanelCard>
        <PanelCard as="h4" title="Training recipe comparison">
          <div className="flex flex-wrap gap-sara-2">
            <MetricPill
              label="Current vectorizer"
              value={summarizeVectorizerConfig(currentValidation.vectorizer_config)}
            />
            <MetricPill
              label="Previous vectorizer"
              value={summarizeVectorizerConfig(previousValidation.vectorizer_config)}
            />
          </div>
        </PanelCard>
      </div>
    </div>
  )
}

const LABEL_COLOR = {
  cyan: 'hsl(var(--sara-color-label-cyan))',
  blue: 'hsl(var(--sara-color-label-blue))',
  purple: 'hsl(var(--sara-color-label-purple))',
  orange: 'hsl(var(--sara-color-label-orange))',
  red: 'hsl(var(--sara-color-label-red))',
  green: 'hsl(var(--sara-color-label-green))',
  pink: 'hsl(var(--sara-color-label-pink))',
  amber: 'hsl(var(--sara-color-label-amber))',
  slate: 'hsl(var(--sara-color-label-slate))',
} as const

function semanticColorForKey(key: string, palette: string[]) {
  let hash = 0
  for (let index = 0; index < key.length; index += 1) {
    hash = (hash * 31 + key.charCodeAt(index)) >>> 0
  }
  return palette[hash % palette.length]
}

function LaneCSemanticMapPanel({ model }: { model: Record<string, any> | null }) {
  const [colorMode, setColorMode] = useState<'cluster' | 'language' | 'outlier'>('cluster')
  const [selectedClusterUuid, setSelectedClusterUuid] = useState<string | null>(null)
  const [selectedEmailId, setSelectedEmailId] = useState<string | null>(null)

  const points = useMemo(() => {
    const raw = (model?.inspection?.points || []) as Array<Record<string, unknown>>
    return raw.filter(
      (entry) =>
        entry &&
        typeof entry === 'object' &&
        typeof entry.x === 'number' &&
        typeof entry.y === 'number'
    ) as Array<Record<string, any>>
  }, [model])

  const clusters = useMemo(
    () =>
      Array.isArray(model?.clusters)
        ? (model?.clusters as Array<Record<string, any>>)
        : ([] as Array<Record<string, any>>),
    [model]
  )

  const clusterMembers = useMemo(() => {
    const raw = Array.isArray(model?.inspection?.cluster_members)
      ? (model?.inspection?.cluster_members as Array<Record<string, any>>)
      : []
    return raw
  }, [model])

  useEffect(() => {
    if (!clusters.length) {
      setSelectedClusterUuid(null)
      return
    }
    setSelectedClusterUuid((current) => {
      if (current && clusters.some((cluster) => cluster.cluster_uuid === current)) return current
      return String(clusters[0]?.cluster_uuid || '')
    })
  }, [clusters])

  useEffect(() => {
    if (!points.length) {
      setSelectedEmailId(null)
      return
    }
    setSelectedEmailId((current) => {
      if (current && points.some((point) => point.email_id === current)) return current
      return String(points[0]?.email_id || '')
    })
  }, [points])

  if (!model) {
    return <StateNotice kind="empty" message="Select a Lane C model to inspect." />
  }

  if (points.length === 0) {
    return (
      <StateNotice
        kind="empty"
        message="This model does not yet have persisted inspection points. Train a fresh Lane C model with the current runtime to populate the semantic map."
      />
    )
  }

  const xValues = points.map((point) => Number(point.x))
  const yValues = points.map((point) => Number(point.y))
  const xMin = Math.min(...xValues)
  const xMax = Math.max(...xValues)
  const yMin = Math.min(...yValues)
  const yMax = Math.max(...yValues)
  const xSpan = xMax - xMin || 1
  const ySpan = yMax - yMin || 1

  /* One fixed colour per cluster or language, from the label tokens, so light and dark both work. */
  const clusterPalette = [
    LABEL_COLOR.cyan,
    LABEL_COLOR.blue,
    LABEL_COLOR.purple,
    LABEL_COLOR.orange,
    LABEL_COLOR.red,
    LABEL_COLOR.green,
    LABEL_COLOR.pink,
    LABEL_COLOR.amber,
  ]
  const languagePalette: Record<string, string> = {
    de: LABEL_COLOR.cyan,
    en: LABEL_COLOR.blue,
    unknown: LABEL_COLOR.slate,
  }

  const selectedCluster =
    clusters.find((cluster) => cluster.cluster_uuid === selectedClusterUuid) || null
  const selectedClusterMembers =
    clusterMembers.find((cluster) => cluster.cluster_uuid === selectedClusterUuid)?.members || []
  const selectedPoint = points.find((point) => point.email_id === selectedEmailId) || null

  function pointFill(point: Record<string, any>) {
    if (colorMode === 'outlier') {
      return point.is_outlier ? LABEL_COLOR.red : LABEL_COLOR.cyan
    }
    if (colorMode === 'language') {
      const language = String(point.language || 'unknown').toLowerCase()
      return languagePalette[language] || LABEL_COLOR.purple
    }
    if (point.is_outlier) return LABEL_COLOR.red
    return semanticColorForKey(
      String(point.cluster_uuid || point.topic_id || 'cluster'),
      clusterPalette
    )
  }

  return (
    <div className="space-y-sara-4">
      <div className="flex flex-wrap items-center justify-between gap-sara-3">
        <div>
          <div className={styles.strong}>Semantic map</div>
          <p className={styles.meta}>
            One dot per Lane C training email. This is the real reduced embedding layout stored on
            the model, not a synthetic cluster summary.
          </p>
        </div>
        <SegmentedControl
          semantics="group"
          size="sm"
          label="Semantic map"
          value={colorMode}
          onValueChange={(mode) => setColorMode(mode as typeof colorMode)}
          options={(['cluster', 'language', 'outlier'] as const).map((mode) => ({
            value: mode,
            label: mode,
          }))}
        />
      </div>

      <Card flush>
        <svg viewBox="0 0 1000 560" className={styles.map}>
          {points.map((point) => {
            const px = 40 + ((Number(point.x) - xMin) / xSpan) * 920
            const py = 40 + ((Number(point.y) - yMin) / ySpan) * 480
            const isSelected = point.email_id === selectedEmailId
            const isSelectedCluster =
              selectedClusterUuid &&
              point.cluster_uuid &&
              point.cluster_uuid === selectedClusterUuid
            return (
              <circle
                key={String(point.email_id)}
                cx={px}
                cy={py}
                r={isSelected ? 7 : isSelectedCluster ? 5 : 4}
                fill={pointFill(point)}
                fillOpacity={isSelected || isSelectedCluster ? 0.95 : 0.75}
                className={styles.mapPoint}
                data-selected={isSelected || undefined}
                strokeWidth={isSelected ? 2 : 1}
                onClick={() => {
                  setSelectedEmailId(String(point.email_id))
                  if (point.cluster_uuid) setSelectedClusterUuid(String(point.cluster_uuid))
                }}
              >
                <title>
                  {`${String(point.subject || '(no subject)')} · ${String(point.language || 'unknown')} · ${
                    point.is_outlier
                      ? 'outlier'
                      : String(point.cluster_label || point.cluster_uuid || point.topic_id)
                  }`}
                </title>
              </circle>
            )
          })}
        </svg>
      </Card>

      <div className="grid items-start gap-sara-4 xl:grid-cols-2">
        <PanelCard as="h4" tone="inset" title="Clusters on the map">
          <div className="grid gap-sara-2">
            {clusters.map((cluster, index) => {
              const quality = cluster.quality || {}
              const warnings = Array.isArray(quality.warnings) ? quality.warnings : []
              return (
                <Card
                  key={String(cluster.cluster_uuid || index)}
                  size="sm"
                  interactive
                  selected={cluster.cluster_uuid === selectedClusterUuid}
                  onActivate={() => setSelectedClusterUuid(String(cluster.cluster_uuid || ''))}
                >
                  <div className="flex flex-wrap items-start justify-between gap-sara-3">
                    <div className="space-y-sara-2">
                      <div className={styles.strong}>
                        {String(cluster.label || cluster.cluster_uuid || `cluster_${index + 1}`)}
                      </div>
                      <div className="flex flex-wrap gap-sara-2">
                        <MetricPill
                          label="Docs"
                          value={String(cluster.metadata?.doc_count || quality.doc_count || 0)}
                        />
                        <MetricPill
                          label="Stopword ratio"
                          value={
                            typeof quality.stopword_ratio === 'number'
                              ? quality.stopword_ratio.toFixed(2)
                              : '-'
                          }
                        />
                      </div>
                    </div>
                    <ValidationIssueList
                      issues={warnings}
                      tone={warnings.includes('stopword_dominant') ? 'danger' : 'warning'}
                      emptyLabel="No warnings."
                    />
                  </div>
                </Card>
              )
            })}
          </div>
        </PanelCard>

        <div className="space-y-sara-4">
          <PanelCard as="h4" title="Selected cluster">
            {selectedCluster ? (
              <>
                <div className="flex flex-wrap gap-sara-2">
                  <MetricPill label="Label" value={String(selectedCluster.label || '-')} />
                  <MetricPill
                    label="Docs"
                    value={String(
                      selectedCluster.metadata?.doc_count || selectedCluster.quality?.doc_count || 0
                    )}
                  />
                  <MetricPill label="P10" value={String(selectedCluster.similarity_p10 ?? '-')} />
                </div>
                <div className={styles.label}>Filtered terms</div>
                <TermList
                  terms={selectedCluster.quality?.top_terms_filtered || []}
                  tone="success"
                />
                <div className={styles.label}>Representative members</div>
                {selectedClusterMembers.length > 0 ? (
                  <Card flush>
                    {selectedClusterMembers.map((member: Record<string, any>) => (
                      <ListRow
                        key={String(member.email_id)}
                        selected={selectedEmailId === member.email_id}
                        onClick={() => setSelectedEmailId(String(member.email_id))}
                        title={String(member.subject || '(no subject)')}
                        meta={`${String(member.language || 'unknown')} · ${
                          member.is_outlier ? 'outlier' : 'cluster member'
                        }`}
                      />
                    ))}
                  </Card>
                ) : (
                  <StateNotice kind="empty" message="No member sample stored for this cluster." />
                )}
              </>
            ) : (
              <StateNotice kind="empty" message="Select a cluster on the left." />
            )}
          </PanelCard>

          <PanelCard as="h4" tone="inset" title="Selected email point">
            {selectedPoint ? (
              <>
                <div className={styles.strong}>
                  {String(selectedPoint.subject || '(no subject)')}
                </div>
                <div className="flex flex-wrap gap-sara-2">
                  <MetricPill
                    label="Language"
                    value={String(selectedPoint.language || 'unknown')}
                  />
                  <MetricPill
                    label="Cluster"
                    value={String(
                      selectedPoint.cluster_label ||
                        selectedPoint.cluster_uuid ||
                        selectedPoint.topic_id
                    )}
                  />
                  <MetricPill label="Outlier" value={String(Boolean(selectedPoint.is_outlier))} />
                </div>
              </>
            ) : (
              <StateNotice kind="empty" message="Click a point on the semantic map." />
            )}
          </PanelCard>
        </div>
      </div>
    </div>
  )
}

function CanonicalInboundEmailSettingsNotice({
  relationshipWindow,
  relationshipCountCap,
  settingsLoaded,
  settingsLoading,
}: {
  relationshipWindow?: EmailGateLaneDSettings['sent_reference_window']
  relationshipCountCap?: number
  settingsLoaded?: boolean
  settingsLoading?: boolean
}) {
  const t = useTranslations('settings.inboundEmail.expert.gateSummary')
  const showRelationshipSettings = settingsLoaded !== undefined
  const windowLabel = relationshipWindow
    ? relationshipWindow === 'all'
      ? t('allHistory')
      : t('days', { count: Number.parseInt(relationshipWindow, 10) })
    : t('unavailable')
  const countCapLabel =
    typeof relationshipCountCap === 'number'
      ? t('countCap', { count: relationshipCountCap })
      : t('countCapUnavailable')

  return (
    <PanelCard size="lg" as="h3" icon="entity.experiment" title="Configuration ownership">
      <p className={styles.secondary}>
        User-facing rating choices and operational configuration have moved to their canonical
        settings pages. This operator workspace remains the owner of diagnostics, model lifecycle,
        previews, and replay controls.
      </p>
      {showRelationshipSettings ? (
        <div className={cn(styles.text, 'mt-sara-3 space-y-sara-1')}>
          {settingsLoading || !settingsLoaded ? (
            <p>{settingsLoading ? null : t('unavailable')}</p>
          ) : (
            <>
              <p>{t('window', { value: windowLabel })}</p>
              <p>{countCapLabel}</p>
            </>
          )}
        </div>
      ) : null}
      <div className="flex flex-wrap gap-sara-2">
        <Button variant="neutral" size="sm" asChild>
          <Link href="/settings/inbound-email/rules">Open Rules</Link>
        </Button>
        <Button variant="neutral" size="sm" asChild>
          <Link href="/settings/inbound-email/expert">
            {showRelationshipSettings ? t('edit') : 'Open Expert settings'}
          </Link>
        </Button>
      </div>
    </PanelCard>
  )
}

export function EmailGatePage() {
  const [tab, setTab] = useState('lane-a')
  const [scopeCollapsed, setScopeCollapsed] = useState(false)
  const [scopeResponse, setScopeResponse] = useState<EmailGateScopeResponse | null>(null)
  const [scopeDraft, setScopeDraft] = useState<EmailGateScopeSettings>(EMPTY_SCOPE)
  const [scopeSaving, setScopeSaving] = useState(false)
  const [runStatus, setRunStatus] = useState<EmailGateRunState>(EMPTY_RUN_STATUS)
  const [runStatusLoading, setRunStatusLoading] = useState(false)
  const [settingsResponse, setSettingsResponse] = useState<EmailGateLaneASettingsResponse | null>(
    null
  )
  const [settingsDraft, setSettingsDraft] = useState<EmailGateLaneASettings>(EMPTY_SETTINGS)
  const [runtime, setRuntime] = useState<EmailGateLaneARuntimeResponse | null>(null)
  const [metrics, setMetrics] = useState<EmailGateLaneAMetricsResponse | null>(null)
  const [items, setItems] = useState<EmailGateLaneAItem[]>([])
  const [selectedEmailId, setSelectedEmailId] = useState<string | null>(() => {
    if (typeof window === 'undefined') return null
    return window.localStorage.getItem(SELECTED_EMAIL_STORAGE_KEY)
  })
  const [selectedDetail, setSelectedDetail] = useState<Record<string, unknown> | null>(null)
  const [selectedDetailEmailId, setSelectedDetailEmailId] = useState<string | null>(null)
  const [preview, setPreview] = useState<Record<string, unknown> | null>(null)
  const [previewEmailId, setPreviewEmailId] = useState<string | null>(null)
  const [metricDrilldown, setMetricDrilldown] =
    useState<EmailGateLaneAMetricDrilldownResponse | null>(null)
  const [metricDrilldownLoading, setMetricDrilldownLoading] = useState(false)
  const [itemFilter, setItemFilter] = useState<
    'eligible' | 'spam_error' | 'qualified' | 'needs_replay' | 'all'
  >('eligible')
  const [loading, setLoading] = useState(true)
  const [detailLoading, setDetailLoading] = useState(false)
  const [previewing, setPreviewing] = useState(false)
  const [replaying, setReplaying] = useState(false)
  const [spamChecking, setSpamChecking] = useState(false)
  const [laneBSettingsResponse, setLaneBSettingsResponse] =
    useState<EmailGateLaneBSettingsResponse | null>(null)
  const [laneBSettingsDraft, setLaneBSettingsDraft] =
    useState<EmailGateLaneBSettings>(EMPTY_LANE_B_SETTINGS)
  const [laneBRuntime, setLaneBRuntime] = useState<EmailGateLaneBRuntimeResponse | null>(null)
  const [laneBMetrics, setLaneBMetrics] = useState<EmailGateLaneBMetricsResponse | null>(null)
  const [laneBItems, setLaneBItems] = useState<EmailGateLaneBItem[]>([])
  const [laneBDetail, setLaneBDetail] = useState<Record<string, unknown> | null>(null)
  const [laneBDetailEmailId, setLaneBDetailEmailId] = useState<string | null>(null)
  const [laneBPreview, setLaneBPreview] = useState<Record<string, unknown> | null>(null)
  const [laneBPreviewEmailId, setLaneBPreviewEmailId] = useState<string | null>(null)
  const [laneBMetricDrilldown, setLaneBMetricDrilldown] =
    useState<EmailGateLaneBMetricDrilldownResponse | null>(null)
  const [laneBMetricDrilldownLoading, setLaneBMetricDrilldownLoading] = useState(false)
  const [laneBLoading, setLaneBLoading] = useState(false)
  const [laneBDetailLoading, setLaneBDetailLoading] = useState(false)
  const [laneBPreviewing, setLaneBPreviewing] = useState(false)
  const [laneBReplaying, setLaneBReplaying] = useState(false)
  const [laneCSettingsResponse, setLaneCSettingsResponse] =
    useState<EmailGateLaneCSettingsResponse | null>(null)
  const [laneCSettingsDraft, setLaneCSettingsDraft] =
    useState<EmailGateLaneCSettings>(EMPTY_LANE_C_SETTINGS)
  const [laneCRuntime, setLaneCRuntime] = useState<EmailGateLaneCRuntimeResponse | null>(null)
  const [laneCReadiness, setLaneCReadiness] = useState<Record<string, unknown> | null>(null)
  const [laneCModels, setLaneCModels] = useState<Record<string, unknown>[]>([])
  const [laneCSelectedModelId, setLaneCSelectedModelId] = useState<string | null>(null)
  const [laneCModelDetail, setLaneCModelDetail] = useState<Record<string, unknown> | null>(null)
  const [laneCModelDetailLoading, setLaneCModelDetailLoading] = useState(false)
  const [laneCCorpusPreview, setLaneCCorpusPreview] = useState<Record<string, unknown> | null>(null)
  const [laneCLoading, setLaneCLoading] = useState(false)
  const [laneCSaving, setLaneCSaving] = useState(false)
  const [laneCCorpusLoading, setLaneCCorpusLoading] = useState(false)
  const [laneCTraining, setLaneCTraining] = useState(false)
  const [laneDSettingsResponse, setLaneDSettingsResponse] =
    useState<EmailGateLaneDSettingsResponse | null>(null)
  const [laneDSettingsDraft, setLaneDSettingsDraft] =
    useState<EmailGateLaneDSettings>(EMPTY_LANE_D_SETTINGS)
  const [laneDRuntime, setLaneDRuntime] = useState<EmailGateLaneDRuntimeResponse | null>(null)
  const [laneDMetrics, setLaneDMetrics] = useState<EmailGateLaneDMetricsResponse | null>(null)
  const [laneDMetricDrilldown, setLaneDMetricDrilldown] =
    useState<EmailGateLaneDMetricDrilldownResponse | null>(null)
  const [laneDMetricDrilldownLoading, setLaneDMetricDrilldownLoading] = useState(false)
  const [laneDItems, setLaneDItems] = useState<EmailGateLaneDItem[]>([])
  const [laneDDetail, setLaneDDetail] = useState<Record<string, unknown> | null>(null)
  const [laneDDetailEmailId, setLaneDDetailEmailId] = useState<string | null>(null)
  const [laneDPreview, setLaneDPreview] = useState<Record<string, unknown> | null>(null)
  const [laneDPreviewEmailId, setLaneDPreviewEmailId] = useState<string | null>(null)
  const [laneDLoading, setLaneDLoading] = useState(false)
  const [laneDDetailLoading, setLaneDDetailLoading] = useState(false)
  const [laneDPreviewing, setLaneDPreviewing] = useState(false)
  const [laneDReplaying, setLaneDReplaying] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const [scope, runState, settings, runtimeData, metricsData, itemsData] = await Promise.all([
        getEmailGateScope(),
        getEmailGateRunStatus(),
        getEmailGateLaneASettings(),
        getEmailGateLaneARuntime(),
        getEmailGateLaneAMetrics(30),
        getEmailGateLaneAItems(50),
      ])
      setScopeResponse(scope)
      setRunStatus(runState)
      setScopeDraft(scope.scope)
      setSettingsResponse(settings)
      setSettingsDraft(settings.settings)
      setRuntime(runtimeData)
      setMetrics(metricsData)
      setItems(itemsData.items)
      const currentConfigHash = settings.config_hash
      const filteredItems = itemsData.items.filter((item) => {
        const qualification = item.qualification as Record<string, unknown> | null
        const configHash = qualification?.config_hash
        switch (itemFilter) {
          case 'eligible':
            return item.spam_state === 'done'
          case 'spam_error':
            return item.spam_state === 'error'
          case 'qualified':
            return Boolean(item.qualification)
          case 'needs_replay':
            return (
              item.spam_state === 'done' && (!qualification || configHash !== currentConfigHash)
            )
          case 'all':
          default:
            return true
        }
      })
      const selectionPool = filteredItems.length > 0 ? filteredItems : itemsData.items
      setSelectedEmailId((currentSelected) => {
        const persistedSelected =
          typeof window === 'undefined'
            ? null
            : window.localStorage.getItem(SELECTED_EMAIL_STORAGE_KEY)
        const preferredSelected = currentSelected || persistedSelected
        if (preferredSelected && itemsData.items.some((item) => item.id === preferredSelected)) {
          return preferredSelected
        }
        return selectionPool[0]?.id || null
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [itemFilter])

  const loadLaneB = useCallback(async () => {
    setLaneBLoading(true)
    setError(null)
    try {
      const [settings, runtimeData, metricsData, itemsData] = await Promise.all([
        getEmailGateLaneBSettings(),
        getEmailGateLaneBRuntime(),
        getEmailGateLaneBMetrics(30),
        getEmailGateLaneBItems(50),
      ])
      setLaneBSettingsResponse(settings)
      setLaneBSettingsDraft(settings.settings)
      setLaneBRuntime(runtimeData)
      setLaneBMetrics(metricsData)
      setLaneBItems(itemsData.items)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLaneBLoading(false)
    }
  }, [])

  const loadLaneC = useCallback(async () => {
    setLaneCLoading(true)
    setError(null)
    try {
      const [settings, runtimeData, readinessData, modelsData] = await Promise.all([
        getEmailGateLaneCSettings(),
        getEmailGateLaneCRuntime(),
        getEmailGateLaneCReadiness(),
        getEmailGateLaneCModels(),
      ])
      setLaneCSettingsResponse(settings)
      setLaneCSettingsDraft(settings.settings)
      setLaneCRuntime(runtimeData)
      setLaneCReadiness(readinessData)
      setLaneCModels(modelsData.models)
      setLaneCSelectedModelId((current) => {
        if (current && modelsData.models.some((model) => String(model.id) === current))
          return current
        const published = modelsData.models.find(
          (model) => String((model as any).status || '') === 'published'
        )
        return published
          ? String((published as any).id)
          : String((modelsData.models[0] as any)?.id || '')
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLaneCLoading(false)
    }
  }, [])

  const loadLaneD = useCallback(async () => {
    setLaneDLoading(true)
    setError(null)
    try {
      const [settings, runtimeData, metricsData, itemsData] = await Promise.all([
        getEmailGateLaneDSettings(),
        getEmailGateLaneDRuntime(),
        getEmailGateLaneDMetrics(),
        getEmailGateLaneDItems(50),
      ])
      setLaneDSettingsResponse(settings)
      setLaneDSettingsDraft(settings.settings)
      setLaneDRuntime(runtimeData)
      setLaneDMetrics(metricsData)
      setLaneDItems(itemsData.items)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLaneDLoading(false)
    }
  }, [])

  const loadLaneCModelDetail = useCallback(async (modelId: string) => {
    setLaneCModelDetailLoading(true)
    setError(null)
    try {
      const response = await getEmailGateLaneCModelDetail(modelId)
      setLaneCModelDetail(response.model)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLaneCModelDetailLoading(false)
    }
  }, [])

  async function saveScope() {
    setScopeSaving(true)
    setError(null)
    try {
      const response = await updateEmailGateScope(scopeDraft)
      setScopeResponse(response)
      setScopeDraft(response.scope)
      setRunStatus(EMPTY_RUN_STATUS)
      setMetricDrilldown(null)
      setLaneBMetricDrilldown(null)
      setPreview(null)
      setPreviewEmailId(null)
      setLaneBPreview(null)
      setLaneBPreviewEmailId(null)
      setLaneDMetricDrilldown(null)
      setLaneDPreview(null)
      setLaneDPreviewEmailId(null)
      await Promise.all([load(), loadLaneB(), loadLaneC(), loadLaneD()])
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setScopeSaving(false)
    }
  }

  const refreshRunStatus = useCallback(async () => {
    setRunStatusLoading(true)
    try {
      const state = await getEmailGateRunStatus()
      setRunStatus(state)
      if (state.status !== 'running' && state.run_id) {
        await Promise.all([load(), loadLaneB(), loadLaneC(), loadLaneD()])
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setRunStatusLoading(false)
    }
  }, [load, loadLaneB, loadLaneC, loadLaneD])

  async function startScopeRun(mode: 'lane_a' | 'lane_b' | 'lane_c' | 'lane_d' | 'all') {
    setError(null)
    try {
      const state = await startEmailGateRun(mode)
      setRunStatus(state)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  async function runLaneABatch() {
    await startScopeRun('lane_a')
  }

  async function runLaneBBatch() {
    await startScopeRun('lane_b')
  }

  async function runLaneCBatch() {
    await startScopeRun('lane_c')
  }

  async function runLaneDBatch() {
    await startScopeRun('lane_d')
  }

  async function runFullScopeReplay() {
    await startScopeRun('all')
  }

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    if (runStatus.status !== 'running') return
    const timer = window.setInterval(() => {
      void refreshRunStatus()
    }, 1200)
    return () => window.clearInterval(timer)
  }, [runStatus.status, refreshRunStatus])

  useEffect(() => {
    if (tab === 'lane-b' && !laneBSettingsResponse && !laneBLoading) {
      void loadLaneB()
    }
    if (tab === 'lane-c' && !laneCSettingsResponse && !laneCLoading) {
      void loadLaneC()
    }
    if (tab === 'lane-d' && !laneDSettingsResponse && !laneDLoading) {
      void loadLaneD()
    }
  }, [
    tab,
    laneBSettingsResponse,
    laneBLoading,
    laneCSettingsResponse,
    laneCLoading,
    laneDSettingsResponse,
    laneDLoading,
    loadLaneB,
    loadLaneC,
    loadLaneD,
  ])

  useEffect(() => {
    if (tab !== 'lane-c' || !laneCSelectedModelId) return
    if (laneCModelDetail && String(laneCModelDetail.id || '') === laneCSelectedModelId) return
    void loadLaneCModelDetail(laneCSelectedModelId)
  }, [tab, laneCSelectedModelId, laneCModelDetail, loadLaneCModelDetail])

  useEffect(() => {
    if (typeof window === 'undefined') return
    if (selectedEmailId) {
      window.localStorage.setItem(SELECTED_EMAIL_STORAGE_KEY, selectedEmailId)
    } else {
      window.localStorage.removeItem(SELECTED_EMAIL_STORAGE_KEY)
    }
  }, [selectedEmailId])

  useEffect(() => {
    if (!selectedEmailId) {
      setSelectedDetail(null)
      setSelectedDetailEmailId(null)
      return
    }
    setDetailLoading(true)
    void (async () => {
      try {
        const detail = await getEmailGateLaneAItemDetail(selectedEmailId)
        setSelectedDetail(detail)
        setSelectedDetailEmailId(selectedEmailId)
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        setDetailLoading(false)
      }
    })()
  }, [selectedEmailId])

  useEffect(() => {
    if (!selectedEmailId || tab !== 'lane-b') {
      return
    }
    setLaneBDetailLoading(true)
    void (async () => {
      try {
        const detail = await getEmailGateLaneBItemDetail(selectedEmailId)
        setLaneBDetail(detail)
        setLaneBDetailEmailId(selectedEmailId)
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        setLaneBDetailLoading(false)
      }
    })()
  }, [selectedEmailId, tab])

  useEffect(() => {
    if (!selectedEmailId || tab !== 'lane-d') {
      return
    }
    setLaneDDetailLoading(true)
    void (async () => {
      try {
        const detail = await getEmailGateLaneDItemDetail(selectedEmailId)
        setLaneDDetail(detail)
        setLaneDDetailEmailId(selectedEmailId)
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        setLaneDDetailLoading(false)
      }
    })()
  }, [selectedEmailId, tab])

  const selectedItem = useMemo(
    () => items.find((item) => item.id === selectedEmailId) || null,
    [items, selectedEmailId]
  )

  const activeSelectedDetail = selectedDetailEmailId === selectedEmailId ? selectedDetail : null
  const activePreview = previewEmailId === selectedEmailId ? preview : null
  const selectedLaneBItem = useMemo(
    () => laneBItems.find((item) => item.id === selectedEmailId) || null,
    [laneBItems, selectedEmailId]
  )

  const selectedLaneDItem = useMemo(
    () => laneDItems.find((item) => item.id === selectedEmailId) || null,
    [laneDItems, selectedEmailId]
  )
  const activeLaneBDetail = laneBDetailEmailId === selectedEmailId ? laneBDetail : null
  const activeLaneBPreview = laneBPreviewEmailId === selectedEmailId ? laneBPreview : null
  const activeLaneDDetail = laneDDetailEmailId === selectedEmailId ? laneDDetail : null
  const activeLaneDPreview = laneDPreviewEmailId === selectedEmailId ? laneDPreview : null
  const activeLaneDResult = ((activeLaneDPreview || (activeLaneDDetail as any)?.lane_d) ??
    null) as Record<string, any> | null
  const selectedQualification =
    (activeSelectedDetail?.qualification as Record<string, unknown> | null) || null
  const selectedMessage = (activeSelectedDetail?.message as Record<string, unknown> | null) || null
  const selectedLaneBSemantic =
    (activeLaneBDetail?.semantic as Record<string, unknown> | null) || null
  const selectedLaneAForB = (activeLaneBDetail?.lane_a as Record<string, unknown> | null) || null
  const laneBCurrentConfigHash = laneBSettingsResponse?.config_hash ?? null
  const selectedLaneBPersistedConfigHash =
    typeof selectedLaneBSemantic?.config_hash === 'string'
      ? selectedLaneBSemantic.config_hash
      : null
  const selectedLaneBPersistedIsCurrent =
    Boolean(selectedLaneBPersistedConfigHash) &&
    selectedLaneBPersistedConfigHash === laneBCurrentConfigHash
  const selectedPersistedConfigHash = selectedQualification?.config_hash
  const currentConfigHash = settingsResponse?.config_hash ?? null
  const selectedSpamReady = selectedItem?.spam_state === 'done'
  const selectedSpamError = selectedItem?.spam_state === 'error'
  const selectedNeedsReplay = useMemo(() => {
    if (!selectedItem || selectedItem.spam_state !== 'done') return false
    const configHash = (selectedItem.qualification as Record<string, unknown> | null)?.config_hash
    return !selectedItem.qualification || configHash !== settingsResponse?.config_hash
  }, [selectedItem, settingsResponse?.config_hash])

  const filteredItems = useMemo(() => {
    const currentConfigHash = settingsResponse?.config_hash
    return items.filter((item) => {
      const qualification = item.qualification as Record<string, unknown> | null
      const configHash = qualification?.config_hash
      switch (itemFilter) {
        case 'eligible':
          return item.spam_state === 'done'
        case 'spam_error':
          return item.spam_state === 'error'
        case 'qualified':
          return Boolean(item.qualification)
        case 'needs_replay':
          return item.spam_state === 'done' && (!qualification || configHash !== currentConfigHash)
        case 'all':
        default:
          return true
      }
    })
  }, [itemFilter, items, settingsResponse?.config_hash])

  const itemCounts = useMemo(() => {
    const currentConfigHash = settingsResponse?.config_hash
    return {
      eligible: items.filter((item) => item.spam_state === 'done').length,
      spam_error: items.filter((item) => item.spam_state === 'error').length,
      qualified: items.filter((item) => Boolean(item.qualification)).length,
      needs_replay: items.filter((item) => {
        const qualification = item.qualification as Record<string, unknown> | null
        const configHash = qualification?.config_hash
        return item.spam_state === 'done' && (!qualification || configHash !== currentConfigHash)
      }).length,
      all: items.length,
    }
  }, [items, settingsResponse?.config_hash])

  const mailboxOptions = useMemo<ComboboxOption[]>(() => {
    const options = (scopeResponse?.mailboxes || []).map((mailbox: EmailGateMailboxOption) => ({
      value: mailbox.id,
      label: `${mailbox.provider === 'microsoft' ? 'Microsoft' : 'Google'} · ${
        mailbox.account_email || mailbox.account_label
      }${mailbox.is_primary ? ' · Primary' : ''}`,
      searchText: `${mailbox.account_label} ${mailbox.account_email || ''}`,
    }))
    return [{ value: 'all', label: 'All mailboxes' }, ...options]
  }, [scopeResponse?.mailboxes])

  const scopeSummaryPills = useMemo(() => {
    const mailboxLabel =
      scopeDraft.mailbox_id === 'all'
        ? 'All mailboxes'
        : mailboxOptions.find((entry) => entry.value === scopeDraft.mailbox_id)?.label ||
          'Selected mailbox'
    return [
      { label: 'Window', value: scopeDraft.window },
      { label: 'Max', value: String(scopeDraft.max_emails) },
      { label: 'Provider', value: scopeDraft.provider },
      { label: 'Mailbox', value: mailboxLabel },
      { label: 'Direction', value: scopeDraft.direction },
      { label: 'Spam', value: scopeDraft.spam_state },
      { label: 'Stale only', value: String(scopeDraft.only_stale) },
    ]
  }, [mailboxOptions, scopeDraft])

  async function previewSelected() {
    if (!selectedEmailId) return
    if (!selectedSpamReady) {
      setError('Spam-Check must complete successfully before Lane A preview can run.')
      return
    }
    setPreviewing(true)
    setError(null)
    try {
      const response = await previewEmailGateLaneA(selectedEmailId, settingsDraft)
      setPreview(response.preview)
      setPreviewEmailId(selectedEmailId)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setPreviewing(false)
    }
  }

  async function replaySelected() {
    if (!selectedEmailId) return
    if (!selectedSpamReady) {
      setError('Spam-Check must complete successfully before Lane A replay can run.')
      return
    }
    setReplaying(true)
    setError(null)
    try {
      await replayEmailGateLaneA(selectedEmailId)
      await load()
      const detail = await getEmailGateLaneAItemDetail(selectedEmailId)
      setSelectedDetail(detail)
      setSelectedDetailEmailId(selectedEmailId)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setReplaying(false)
    }
  }

  async function replaySpamSelected() {
    if (!selectedEmailId) return
    setSpamChecking(true)
    setError(null)
    try {
      await replayEmailGateSpamCheck(selectedEmailId)
      setPreview(null)
      setPreviewEmailId(null)
      await load()
      const detail = await getEmailGateLaneAItemDetail(selectedEmailId)
      setSelectedDetail(detail)
      setSelectedDetailEmailId(selectedEmailId)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSpamChecking(false)
    }
  }

  async function loadMetricDrilldown(
    metricType: 'gate_decision' | 'extraction_status' | 'dedup_status' | 'language',
    metricValue: string
  ) {
    setMetricDrilldownLoading(true)
    setError(null)
    try {
      setMetricDrilldown(
        await getEmailGateLaneAMetricDrilldown({
          metricType,
          metricValue,
          days: metrics?.days ?? 30,
          limit: 200,
        })
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setMetricDrilldownLoading(false)
    }
  }

  async function previewLaneBSelected() {
    if (!selectedEmailId) return
    setLaneBPreviewing(true)
    setError(null)
    try {
      const response = await previewEmailGateLaneB(selectedEmailId, laneBSettingsDraft)
      setLaneBPreview(response.preview)
      setLaneBPreviewEmailId(selectedEmailId)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLaneBPreviewing(false)
    }
  }

  async function replayLaneBSelected() {
    if (!selectedEmailId) return
    setLaneBReplaying(true)
    setError(null)
    try {
      await replayEmailGateLaneB(selectedEmailId)
      await loadLaneB()
      const detail = await getEmailGateLaneBItemDetail(selectedEmailId)
      setLaneBDetail(detail)
      setLaneBDetailEmailId(selectedEmailId)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLaneBReplaying(false)
    }
  }

  async function loadLaneBMetricDrilldown(input: {
    metricType: 'semantic_status' | 'route_decision' | 'cluster_status' | 'best_hat_score_bucket'
    metricValue: string
  }) {
    setLaneBMetricDrilldownLoading(true)
    setError(null)
    try {
      setLaneBMetricDrilldown(
        await getEmailGateLaneBMetricDrilldown({
          metricType: input.metricType,
          metricValue: input.metricValue,
        })
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLaneBMetricDrilldownLoading(false)
    }
  }

  async function saveLaneCSettings() {
    setLaneCSaving(true)
    setError(null)
    try {
      const response = await updateEmailGateLaneCSettings(laneCSettingsDraft)
      setLaneCSettingsResponse(response)
      setLaneCSettingsDraft(response.settings)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLaneCSaving(false)
    }
  }

  async function previewLaneCCorpus() {
    setLaneCCorpusLoading(true)
    setError(null)
    try {
      setLaneCCorpusPreview(await previewEmailGateLaneCCorpus())
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLaneCCorpusLoading(false)
    }
  }

  async function trainLaneCModel() {
    setLaneCTraining(true)
    setError(null)
    try {
      await trainEmailGateLaneCModel()
      await loadLaneC()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLaneCTraining(false)
    }
  }

  async function runLaneCModelAction(action: 'validate' | 'publish' | 'archive', modelId: string) {
    setError(null)
    try {
      if (action === 'validate') await validateEmailGateLaneCModel(modelId)
      if (action === 'publish') await publishEmailGateLaneCModel(modelId)
      if (action === 'archive') await archiveEmailGateLaneCModel(modelId)
      await loadLaneC()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  async function previewLaneDSelected() {
    if (!selectedEmailId) return
    setLaneDPreviewing(true)
    setError(null)
    try {
      const response = await previewEmailGateLaneD(selectedEmailId, laneDSettingsDraft)
      setLaneDPreview(response.preview)
      setLaneDPreviewEmailId(selectedEmailId)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLaneDPreviewing(false)
    }
  }

  async function replayLaneDSelected() {
    if (!selectedEmailId) return
    setLaneDReplaying(true)
    setError(null)
    try {
      await replayEmailGateLaneD(selectedEmailId)
      await loadLaneD()
      const detail = await getEmailGateLaneDItemDetail(selectedEmailId)
      setLaneDDetail(detail)
      setLaneDDetailEmailId(selectedEmailId)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLaneDReplaying(false)
    }
  }

  async function loadLaneDMetricDrilldown(input: {
    metricType:
      | 'decision_status'
      | 'urgency_band'
      | 'importance_band'
      | 'takeover_status'
      | 'final_hat'
    metricValue: string
  }) {
    setLaneDMetricDrilldownLoading(true)
    setError(null)
    try {
      setLaneDMetricDrilldown(
        await getEmailGateLaneDMetricDrilldown({
          metricType: input.metricType,
          metricValue: input.metricValue,
        })
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLaneDMetricDrilldownLoading(false)
    }
  }

  return (
    <div className="mx-auto max-w-7xl px-sara-4 py-sara-8 sm:px-sara-6 lg:px-sara-8">
      <SectionHeader
        desktopPageTitle
        title="Email Gate"
        description="Parallel-built inbound email qualification lanes. Lane A is the deterministic gate, Lane B is semantic ranking against hat prototypes, Lane C manages corpus readiness plus topic-model publication, and Lane D is the final user-centric router for hats, urgency, importance, and AI-employee takeover recommendations."
      >
        <div className={cn(styles.meta, 'mt-sara-3 flex flex-wrap gap-sara-2')}>
          <MetricPill label="Canonical owner" value="/operations/email-gate" />
          <MetricPill label="Legacy triage" value="Consolidated here" />
          {settingsResponse?.config_version ? (
            <MetricPill label="Config version" value={settingsResponse.config_version} />
          ) : null}
          {settingsResponse?.config_hash ? (
            <MetricPill label="Config hash" value={settingsResponse.config_hash.slice(0, 12)} />
          ) : null}
        </div>
      </SectionHeader>

      {error ? (
        <Alert className="mb-sara-6" tone="danger" icon="status.error">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}

      <PanelCard
        size="lg"
        as="h3"
        icon="entity.table"
        title="Evaluation Scope"
        className="mb-sara-6"
      >
        <div className="space-y-sara-5">
          <PanelCard
            as="h4"
            tone="inset"
            title="Active scope"
            description="One canonical sample definition shared by all lanes."
            actions={
              <Button
                variant="neutral"
                size="sm"
                leadingIcon={scopeCollapsed ? 'action.expand' : 'navigation.chevronUp'}
                aria-expanded={!scopeCollapsed}
                onClick={() => setScopeCollapsed((current) => !current)}
              >
                {scopeCollapsed ? 'Expand scope' : 'Collapse scope'}
              </Button>
            }
          >
            <div className="flex flex-wrap gap-sara-2">
              {scopeSummaryPills.map((pill) => (
                <MetricPill key={pill.label} label={pill.label} value={pill.value} />
              ))}
            </div>
          </PanelCard>

          {!scopeCollapsed ? (
            <>
              <div className="grid gap-sara-4 md:grid-cols-2 xl:grid-cols-4">
                <div className={styles.field}>
                  <Label htmlFor="email-gate-scope-window">Time window</Label>
                  <Select
                    value={scopeDraft.window}
                    onValueChange={(value) =>
                      setScopeDraft((prev) => ({
                        ...prev,
                        window: value as EmailGateScopeSettings['window'],
                      }))
                    }
                  >
                    <SelectTrigger size="sm" fill id="email-gate-scope-window">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {['7d', '30d', '90d', '180d', '365d', 'all'].map((value) => (
                        <SelectItem key={value} value={value}>
                          {value}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className={styles.field}>
                  <Label htmlFor="email-gate-scope-max">Max emails</Label>
                  <Select
                    value={String(scopeDraft.max_emails)}
                    onValueChange={(value) =>
                      setScopeDraft((prev) => ({
                        ...prev,
                        max_emails: Number(value) as EmailGateScopeSettings['max_emails'],
                      }))
                    }
                  >
                    <SelectTrigger size="sm" fill id="email-gate-scope-max">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {[100, 250, 500, 1000].map((value) => (
                        <SelectItem key={value} value={String(value)}>
                          {value}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className={styles.field}>
                  <Label htmlFor="email-gate-scope-provider">Provider</Label>
                  <Select
                    value={scopeDraft.provider}
                    onValueChange={(value) =>
                      setScopeDraft((prev) => ({
                        ...prev,
                        provider: value as EmailGateScopeSettings['provider'],
                        mailbox_id: 'all',
                      }))
                    }
                  >
                    <SelectTrigger size="sm" fill id="email-gate-scope-provider">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">All</SelectItem>
                      <SelectItem value="microsoft">Microsoft</SelectItem>
                      <SelectItem value="google">Google</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className={styles.field}>
                  <Label htmlFor="email-gate-scope-mailbox">Mailbox</Label>
                  <Combobox
                    id="email-gate-scope-mailbox"
                    size="sm"
                    label="Mailbox"
                    searchLabel="Search mailboxes"
                    options={mailboxOptions}
                    value={scopeDraft.mailbox_id}
                    onValueChange={(value) =>
                      setScopeDraft((prev) => ({ ...prev, mailbox_id: value || 'all' }))
                    }
                    placeholder="Select mailbox"
                    searchPlaceholder="Search mailboxes..."
                    emptyMessage="No mailboxes found"
                  />
                </div>
                <div className={styles.field}>
                  <Label htmlFor="email-gate-scope-direction">Direction</Label>
                  <Select
                    value={scopeDraft.direction}
                    onValueChange={(value) =>
                      setScopeDraft((prev) => ({
                        ...prev,
                        direction: value as EmailGateScopeSettings['direction'],
                      }))
                    }
                  >
                    <SelectTrigger size="sm" fill id="email-gate-scope-direction">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="inbound">Inbound</SelectItem>
                      <SelectItem value="outbound">Outbound</SelectItem>
                      <SelectItem value="all">All</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className={styles.field}>
                  <Label htmlFor="email-gate-scope-spam">Spam state</Label>
                  <Select
                    value={scopeDraft.spam_state}
                    onValueChange={(value) =>
                      setScopeDraft((prev) => ({
                        ...prev,
                        spam_state: value as EmailGateScopeSettings['spam_state'],
                      }))
                    }
                  >
                    <SelectTrigger size="sm" fill id="email-gate-scope-spam">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="done">Done only</SelectItem>
                      <SelectItem value="not_done">Not done</SelectItem>
                      <SelectItem value="pending">Pending</SelectItem>
                      <SelectItem value="error">Error</SelectItem>
                      <SelectItem value="all">All</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <Card size="sm" className="xl:col-span-2">
                  <div className="flex items-center justify-between gap-sara-4">
                    <div>
                      <div className="flex items-center gap-sara-2">
                        <Label htmlFor="email-gate-scope-stale">
                          Only stale/missing for current lane
                        </Label>
                        <HelpPopover
                          title="Only stale/missing for current lane"
                          body="This uses the active tab’s own current config or model state. Lane A checks current qualifications, Lane B checks current semantic rows, and Lane C checks current scope-derived corpus/model artifacts."
                        />
                      </div>
                      <p className={cn(styles.meta, 'mt-sara-1')}>
                        Reduces duplicate processing by focusing on rows that still need rerun in
                        the active lane.
                      </p>
                    </div>
                    <Switch
                      id="email-gate-scope-stale"
                      checked={scopeDraft.only_stale}
                      onCheckedChange={(checked) =>
                        setScopeDraft((prev) => ({ ...prev, only_stale: checked }))
                      }
                    />
                  </div>
                </Card>
              </div>

              <PanelCard
                as="h4"
                title="Apply scope changes"
                description="Save the current filters before running or inspecting any lane."
                actions={
                  <>
                    <Button
                      size="sm"
                      leadingIcon="action.save"
                      loading={scopeSaving}
                      onClick={saveScope}
                    >
                      Apply scope
                    </Button>
                    <Button
                      variant="neutral"
                      size="sm"
                      onClick={() => setScopeDraft(scopeResponse?.defaults || EMPTY_SCOPE)}
                      disabled={scopeSaving}
                    >
                      Reset
                    </Button>
                  </>
                }
              />

              <PanelCard
                as="h4"
                title="Scope execution"
                description="Use the master run for a full A→B→C evaluation on the exact active scope. Lane D is kept explicit in v1 so the final recommendation layer stays operator-driven."
              >
                <div>
                  <Button
                    size="sm"
                    leadingIcon="action.run"
                    loading={runStatus.status === 'running' && runStatus.mode === 'all'}
                    onClick={runFullScopeReplay}
                    disabled={scopeSaving || runStatus.status === 'running'}
                  >
                    All lanes
                  </Button>
                </div>
                <div className="[--sara-hit-neighbour-gap-block:var(--sara-space-2)] grid gap-sara-2 md:grid-cols-4">
                  <Button
                    variant="neutral"
                    size="sm"
                    leadingIcon="action.refresh"
                    loading={runStatus.status === 'running' && runStatus.mode === 'lane_a'}
                    onClick={runLaneABatch}
                    disabled={scopeSaving || runStatus.status === 'running'}
                  >
                    Lane A
                  </Button>
                  <Button
                    variant="neutral"
                    size="sm"
                    leadingIcon="action.refresh"
                    loading={runStatus.status === 'running' && runStatus.mode === 'lane_b'}
                    onClick={runLaneBBatch}
                    disabled={scopeSaving || runStatus.status === 'running'}
                  >
                    Lane B
                  </Button>
                  <Button
                    variant="neutral"
                    size="sm"
                    leadingIcon="action.refresh"
                    loading={runStatus.status === 'running' && runStatus.mode === 'lane_c'}
                    onClick={runLaneCBatch}
                    disabled={scopeSaving || runStatus.status === 'running'}
                  >
                    Lane C
                  </Button>
                  <Button
                    variant="neutral"
                    size="sm"
                    leadingIcon="action.refresh"
                    loading={runStatus.status === 'running' && runStatus.mode === 'lane_d'}
                    onClick={runLaneDBatch}
                    disabled={scopeSaving || runStatus.status === 'running'}
                  >
                    Lane D
                  </Button>
                </div>
              </PanelCard>

              <PanelCard
                as="h4"
                title="Run status"
                description={
                  runStatus.message ||
                  'No scope run is active yet. Start one lane or run all lanes to persist visible results.'
                }
                actions={
                  <RunStateBadge status={runStatus.status}>
                    {runStatusLoading
                      ? 'loading'
                      : runStatus.status === 'idle'
                        ? 'ready'
                        : runStatus.status}
                  </RunStateBadge>
                }
              >
                <Card>
                  <div className={cn(styles.meta, 'flex items-center justify-between gap-sara-3')}>
                    <span>Total progress</span>
                    <span>
                      {runStatus.overall_progress}% · {formatDurationMs(runStatus.duration_ms)}
                    </span>
                  </div>
                  <div className="mt-sara-2">
                    <ProgressBar
                      label="Total progress"
                      value={runStatus.overall_progress}
                      tone={
                        runStatus.status === 'done'
                          ? 'success'
                          : runStatus.status === 'error'
                            ? 'warning'
                            : 'info'
                      }
                    />
                  </div>
                  <div className={cn(styles.meta, 'mt-sara-2')}>
                    Current lane:{' '}
                    {runStatus.current_lane ? runStatus.current_lane.replace('_', ' ') : '-'} ·
                    Working on: {runStatus.current_step || '-'}
                  </div>
                </Card>
                <div className="grid gap-sara-3 sm:grid-cols-2 xl:grid-cols-4">
                  <RunStepCard
                    title="Lane A"
                    status={runStatus.lane_a.status}
                    description="Step 0 Spam-Check when needed, then persist Lane A for the active scope."
                  >
                    <div className="space-y-sara-3">
                      <div
                        className={cn(styles.meta, 'flex items-center justify-between gap-sara-3')}
                      >
                        <span>{runStatus.lane_a.current_step || 'ready'}</span>
                        <span>
                          {runStatus.lane_a.progress}% ·{' '}
                          {formatDurationMs(runStatus.lane_a.duration_ms)}
                        </span>
                      </div>
                      <ProgressBar
                        label="Lane A"
                        value={runStatus.lane_a.progress}
                        tone={
                          runStatus.lane_a.status === 'done'
                            ? 'success'
                            : runStatus.lane_a.status === 'not_ready'
                              ? 'warning'
                              : 'info'
                        }
                      />
                      <div className="flex flex-wrap gap-sara-2">
                        <MetricPill
                          label="config"
                          value={shortHash(runStatus.lane_a.config_hash)}
                        />
                        {renderMetricPills(runStatus.lane_a.totals)}
                      </div>
                    </div>
                  </RunStepCard>
                  <RunStepCard
                    title="Lane B"
                    status={runStatus.lane_b.status}
                    description="Uses the same scope, ensures current Lane A state, then persists semantic results."
                  >
                    <div className="space-y-sara-3">
                      <div
                        className={cn(styles.meta, 'flex items-center justify-between gap-sara-3')}
                      >
                        <span>{runStatus.lane_b.current_step || 'ready'}</span>
                        <span>
                          {runStatus.lane_b.progress}% ·{' '}
                          {formatDurationMs(runStatus.lane_b.duration_ms)}
                        </span>
                      </div>
                      <ProgressBar
                        label="Lane B"
                        value={runStatus.lane_b.progress}
                        tone={
                          runStatus.lane_b.status === 'done'
                            ? 'success'
                            : runStatus.lane_b.status === 'not_ready'
                              ? 'warning'
                              : 'info'
                        }
                      />
                      <div className="flex flex-wrap gap-sara-2">
                        <MetricPill
                          label="config"
                          value={shortHash(runStatus.lane_b.config_hash)}
                        />
                        {renderMetricPills(runStatus.lane_b.totals)}
                      </div>
                    </div>
                  </RunStepCard>
                  <RunStepCard
                    title="Lane C"
                    status={runStatus.lane_c.status}
                    description="Uses the same scope for readiness, corpus, training, validation, and publish status."
                  >
                    <div className="space-y-sara-3">
                      <div
                        className={cn(styles.meta, 'flex items-center justify-between gap-sara-3')}
                      >
                        <span>{runStatus.lane_c.current_step || 'ready'}</span>
                        <span>
                          {runStatus.lane_c.progress}% ·{' '}
                          {formatDurationMs(runStatus.lane_c.duration_ms)}
                        </span>
                      </div>
                      <ProgressBar
                        label="Lane C"
                        value={runStatus.lane_c.progress}
                        tone={
                          runStatus.lane_c.status === 'done'
                            ? 'success'
                            : runStatus.lane_c.status === 'not_ready'
                              ? 'warning'
                              : 'info'
                        }
                      />
                      <div className="flex flex-wrap gap-sara-2">
                        <MetricPill
                          label="config"
                          value={shortHash(runStatus.lane_c.config_hash)}
                        />
                        {renderMetricPills(runStatus.lane_c.totals)}
                      </div>
                    </div>
                  </RunStepCard>
                  <RunStepCard
                    title="Lane D"
                    status={runStatus.lane_d.status}
                    description="Consumes current Lane A and Lane B state plus sent-mail relationship evidence to persist final recommendation rows."
                  >
                    <div className="space-y-sara-3">
                      <div
                        className={cn(styles.meta, 'flex items-center justify-between gap-sara-3')}
                      >
                        <span>{runStatus.lane_d.current_step || 'ready'}</span>
                        <span>
                          {runStatus.lane_d.progress}% ·{' '}
                          {formatDurationMs(runStatus.lane_d.duration_ms)}
                        </span>
                      </div>
                      <ProgressBar
                        label="Lane D"
                        value={runStatus.lane_d.progress}
                        tone={
                          runStatus.lane_d.status === 'done'
                            ? 'success'
                            : runStatus.lane_d.status === 'not_ready'
                              ? 'warning'
                              : 'info'
                        }
                      />
                      <div className="flex flex-wrap gap-sara-2">
                        <MetricPill
                          label="config"
                          value={shortHash(runStatus.lane_d.config_hash)}
                        />
                        {renderMetricPills(runStatus.lane_d.totals)}
                      </div>
                    </div>
                  </RunStepCard>
                </div>
              </PanelCard>
            </>
          ) : null}
        </div>
      </PanelCard>

      <Tabs value={tab} onValueChange={setTab} variant="enclosed">
        <TabsList className={styles.laneTabs}>
          <TabsTrigger value="lane-a" className={styles.laneTab}>
            Lane A
          </TabsTrigger>
          <TabsTrigger value="lane-b" className={styles.laneTab}>
            Lane B
          </TabsTrigger>
          <TabsTrigger value="lane-c" className={styles.laneTab}>
            Lane C
          </TabsTrigger>
          <TabsTrigger value="lane-d" className={styles.laneTab}>
            Lane D
          </TabsTrigger>
        </TabsList>

        <TabsContent className="space-y-sara-6" value="lane-a">
          <PanelCard size="lg" as="h3" icon="entity.experiment" title="Lane A Overview">
            <div className="grid gap-sara-4 lg:grid-cols-3">
              <PanelCard
                as="h4"
                tone="inset"
                title="What Lane A does"
                description="Lane A is the deterministic intake gate. It runs after Spam-Check and turns raw inbound mail into an explainable qualification contract: trust, relevance, extraction, dedup, and the first keep/drop decision."
              />
              <PanelCard
                as="h4"
                tone="inset"
                title="What to review first"
                description="Start with runtime and decision metrics. Then inspect one email through Spam-Check, preview, and replay. Use the config section only when you already understand the actual false positives or false negatives."
              />
              <PanelCard
                as="h4"
                tone="inset"
                title="Current best practice"
                description="Keep Lane A explicit and deterministic. Treat Spam-Check as Step 0, keep every threshold visible in the UI, and tune from a real review set instead of hidden backend assumptions."
              />
            </div>
          </PanelCard>

          <PanelCard size="lg" as="h3" icon="navigation.approvals" title="Runtime Status">
            <div className="grid grid-cols-2 gap-sara-3 xl:grid-cols-6">
              <StatTile label="Pending" value={runtime?.counts.pending ?? '-'} tone="muted" />
              <StatTile label="Processing" value={runtime?.counts.processing ?? '-'} />
              <StatTile label="Error" value={runtime?.counts.error ?? '-'} tone="danger" />
              <StatTile label="Done" value={runtime?.counts.done ?? '-'} tone="success" />
              <StatTile label="Queue waiting" value={runtime?.queue?.waiting ?? 0} tone="muted" />
              <StatTile label="Queue active" value={runtime?.queue?.active ?? 0} />
            </div>
            <div className={cn(styles.meta, 'flex flex-wrap gap-sara-2')}>
              <MetricPill
                label="Queue"
                value={runtime?.queue?.queue || runtime?.queue_name || '-'}
              />
              <MetricPill label="Failed" value={runtime?.queue?.failed ?? 0} />
              <MetricPill
                label="Heartbeat enabled"
                value={runtime?.env_heartbeat_enabled ? 'yes' : 'no'}
              />
              <MetricPill label="Lane enabled" value={settingsDraft.enabled ? 'yes' : 'no'} />
            </div>
          </PanelCard>

          <div className="space-y-sara-6">
            <PanelCard size="lg" as="h3" icon="entity.table" title="Decision Metrics">
              <div className="grid grid-cols-2 gap-sara-3 xl:grid-cols-4">
                <StatTile label="Qualified emails" value={metrics?.total ?? 0} />
                <StatTile
                  label="Salvage candidates"
                  value={metrics?.salvage_count ?? 0}
                  tone="muted"
                />
                <StatTile
                  label="Semantic status"
                  value={metrics?.semantic_status ?? 'not active'}
                  tone="muted"
                />
                <StatTile
                  label="Bootstrap readiness"
                  value={metrics?.bootstrap_readiness ?? 'unknown'}
                  tone="muted"
                />
              </div>
              <div className="grid gap-sara-4 md:grid-cols-2 xl:grid-cols-4">
                <SummaryList
                  title="Gate decision"
                  values={metrics?.gate_decision || {}}
                  onSelect={(key) => loadMetricDrilldown('gate_decision', key)}
                />
                <SummaryList
                  title="Extraction status"
                  values={metrics?.extraction_status || {}}
                  onSelect={(key) => loadMetricDrilldown('extraction_status', key)}
                />
                <SummaryList
                  title="Dedup status"
                  values={metrics?.dedup_status || {}}
                  onSelect={(key) => loadMetricDrilldown('dedup_status', key)}
                />
                <SummaryList
                  title="Language"
                  values={metrics?.language || {}}
                  onSelect={(key) => loadMetricDrilldown('language', key)}
                />
              </div>
              <div>
                <div className={cn(styles.strong, 'mb-sara-2')}>Trust vs Relevance matrix</div>
                {metrics?.trust_relevance_matrix?.length ? (
                  <div className="grid grid-cols-2 gap-sara-2 xl:grid-cols-3">
                    {metrics.trust_relevance_matrix.map((cell, index) => (
                      <StatTile
                        key={`${cell.trust_bucket}-${cell.relevance_bucket}-${index}`}
                        label={`${cell.trust_bucket} / ${cell.relevance_bucket}`}
                        value={cell.count}
                      />
                    ))}
                  </div>
                ) : (
                  <StateNotice
                    kind="empty"
                    message="No trust/relevance cells yet for the selected time window."
                  />
                )}
              </div>

              {metricDrilldown ? (
                <PanelCard
                  className="mt-sara-6"
                  as="h4"
                  title="Metric drilldown"
                  description={
                    <>
                      Showing emails for `{metricDrilldown.metric_type.replace(/_/g, ' ')}` = `
                      {metricDrilldown.metric_value}`.
                    </>
                  }
                  actions={
                    <>
                      <MetricPill label="Emails" value={metricDrilldown.total} />
                      <Button
                        variant="neutral"
                        size="sm"
                        onClick={() => setMetricDrilldown(null)}
                      >
                        Close
                      </Button>
                    </>
                  }
                >
                  <Card flush>
                    {metricDrilldownLoading ? (
                      <LoadingRows />
                    ) : metricDrilldown.items.length === 0 ? (
                      <StateNotice kind="empty" message="No emails match this metric bucket." />
                    ) : (
                      <Table>
                        <TableHeader>
                          <TableRow>
                            <TableHead>Received</TableHead>
                            <TableHead>Subject</TableHead>
                            <TableHead>Sender</TableHead>
                            <TableHead>Spam</TableHead>
                            <TableHead>Decision</TableHead>
                            <TableHead>Trust</TableHead>
                            <TableHead>Relevance</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {metricDrilldown.items.map((item) => (
                            <TableRow
                              interactive
                              key={item.id}
                              onClick={() => setSelectedEmailId(item.id)}
                            >
                              <TableCell>
                                {item.received_at
                                  ? formatDisplayStamp(null, item.received_at, undefined, { style: STAMP.full })
                                  : '-'}
                              </TableCell>
                              <TableCell>{formatEmailSubject(item.subject)}</TableCell>
                              <TableCell>{formatEmailSender(item.from_addr)}</TableCell>
                              <TableCell>{item.spam_state}</TableCell>
                              <TableCell>
                                {String((item.qualification as any)?.gate_decision || '-')}
                              </TableCell>
                              <TableCell>
                                {String((item.qualification as any)?.trust_score ?? '-')}
                              </TableCell>
                              <TableCell>
                                {String((item.qualification as any)?.relevance_hint_score ?? '-')}
                              </TableCell>
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                    )}
                  </Card>
                </PanelCard>
              ) : null}
            </PanelCard>
          </div>

          <PanelCard size="lg" as="h3" icon="entity.email" title="Recent Emails Explorer">
            <div className="space-y-sara-6">
              <div className="flex flex-wrap gap-sara-2">
                {[
                  ['eligible', 'Eligible', itemCounts.eligible],
                  ['spam_error', 'Spam errors', itemCounts.spam_error],
                  ['qualified', 'Qualified', itemCounts.qualified],
                  ['needs_replay', 'Needs replay', itemCounts.needs_replay],
                  ['all', 'All', itemCounts.all],
                ].map(([value, label, count]) => (
                  <Button
                    key={value}
                    variant="neutral"
                    size="xs"
                    shape="pill"
                    aria-pressed={itemFilter === value}
                    onClick={() => setItemFilter(value as typeof itemFilter)}
                  >
                    {label} ({count})
                  </Button>
                ))}
              </div>
              <div className={styles.workspace}>
                <Card flush className={styles.mailList}>
                  {loading ? (
                    <LoadingRows />
                  ) : filteredItems.length === 0 ? (
                    <StateNotice kind="empty" message="No emails match the current filter." />
                  ) : (
                    filteredItems.map((item) => {
                      const qualification = item.qualification as Record<string, unknown> | null
                      const configIsCurrent = Boolean(
                        qualification && qualification.config_hash === settingsResponse?.config_hash
                      )
                      return (
                        <EmailRow
                          key={item.id}
                          subject={formatEmailSubject(item.subject)}
                          sender={formatEmailSender(item.from_addr)}
                          selected={selectedEmailId === item.id}
                          onSelect={() => setSelectedEmailId(item.id)}
                        >
                          <RunStateBadge status={item.spam_state}>
                            spam-check: {item.spam_state}
                          </RunStateBadge>
                          <Badge size="xs" icon={false}>
                            lane-a: {item.gate_state}
                          </Badge>
                          <Badge size="xs" icon={false}>
                            decision: {String(qualification?.gate_decision || '-')}
                          </Badge>
                          {item.spam_state === 'done' ? (
                            <Badge size="xs" tone={configIsCurrent ? 'success' : 'warning'}>
                              {configIsCurrent ? 'config: current' : 'config: stale/missing'}
                            </Badge>
                          ) : null}
                        </EmailRow>
                      )
                    })
                  )}
                </Card>

                <div className="space-y-sara-4">
                  <div className="flex flex-wrap items-center justify-between gap-sara-3">
                    <div>
                      <div className={styles.strong}>Selected email</div>
                      <div className={styles.meta}>
                        Step 0: Spam-Check. Step 1: Lane A qualification. Preview and replay always
                        apply to this selected email.
                      </div>
                    </div>
                  </div>

                  {selectedItem ? (
                    <Card>
                      <div className={styles.title}>{formatEmailSubject(selectedItem.subject)}</div>
                      <div className={cn(styles.secondary, 'mt-sara-1')}>
                        {formatEmailSender(selectedItem.from_addr)}
                      </div>
                      <div className={cn(styles.meta, 'mt-sara-3 flex flex-wrap gap-sara-2')}>
                        <MetricPill label="Spam-Check" value={selectedItem.spam_state} />
                        <MetricPill label="Rspamd" value={selectedItem.rspamd_score ?? '-'} />
                        <MetricPill label="Action" value={selectedItem.rspamd_action ?? '-'} />
                        <MetricPill label="Lane A" value={selectedItem.gate_state} />
                        <MetricPill
                          label="Decision"
                          value={String((selectedItem.qualification as any)?.gate_decision || '-')}
                        />
                      </div>

                      <div className="mt-sara-4 grid gap-sara-3 lg:grid-cols-2">
                        <PanelCard
                          as="h4"
                          tone="inset"
                          title="Step 0"
                          actions={
                            <HelpPopover
                              title="Spam-Check"
                              body={
                                'Runs the spam / Rspamd hygiene pass for this single email.\n\nWhat it does:\n- resets or refreshes spam scan state\n- repopulates rspamd score/action\n- determines whether the email is eligible for Lane A\n\nUse this first when Spam-Check is pending or error.'
                              }
                            />
                          }
                        >
                          <div className={styles.strong}>Spam-Check</div>
                          <div className={styles.meta}>
                            Must be `done` before Lane A is treated as valid.
                          </div>
                          <div>
                            <Button
                              variant="neutral"
                              size="sm"
                              leadingIcon="action.refresh"
                              loading={spamChecking}
                              onClick={replaySpamSelected}
                              disabled={!selectedEmailId}
                              title="Re-queue Spam-Check for this email. This resets spam status and rspamd fields, then lets the normal spam lane process it again."
                            >
                              {selectedSpamError ? 'Replay Spam-Check' : 'Run Spam-Check'}
                            </Button>
                          </div>
                        </PanelCard>

                        <PanelCard
                          as="h4"
                          tone="inset"
                          title="Step 1"
                          actions={
                            <HelpPopover
                              title="Lane A Qualification"
                              body={
                                'Lane A is the deterministic intake gate after Spam-Check.\n\nIt computes:\n- trust score\n- relevance score\n- extraction status\n- dedup status\n- gate decision\n\nPreview = compute only, no DB write.\nReplay = compute and save into persisted Lane A state.'
                              }
                            />
                          }
                        >
                          <div className={styles.strong}>Lane A Qualification</div>
                          <div className={styles.meta}>
                            Uses the current Lane A rules after Spam-Check is healthy.
                          </div>
                          <div className="flex flex-wrap gap-sara-2">
                            <Button
                              size="sm"
                              leadingIcon="action.run"
                              loading={previewing}
                              onClick={previewSelected}
                              disabled={!selectedEmailId || !selectedSpamReady}
                              title="Compute a temporary Lane A result for this selected email using the current settings. Does not write to the database."
                            >
                              Preview Lane A
                            </Button>
                            <Button
                              variant="neutral"
                              size="sm"
                              leadingIcon="action.refresh"
                              loading={replaying}
                              onClick={replaySelected}
                              disabled={!selectedEmailId || !selectedSpamReady}
                              title="Run Lane A for this selected email and persist the result into email_qualification. Use this when the preview looks correct and should become saved state."
                            >
                              Replay Lane A
                            </Button>
                          </div>
                          <Alert tone="info" icon="status.info">
                            <AlertDescription>
                              `Preview Lane A` = no write. `Replay Lane A` = save to DB. If the
                              current preview matches the last saved result, `Persisted Detail` and
                              `Preview Result` will look almost identical.
                            </AlertDescription>
                          </Alert>
                        </PanelCard>
                      </div>

                      {selectedSpamError ? (
                        <Alert
                          className="mt-sara-4"
                          tone="danger"
                          icon="status.error"
                          title="This email is not Lane A eligible yet."
                          description="Spam-Check failed or is incomplete. Run `Spam-Check` first, then preview or replay Lane A."
                        />
                      ) : !selectedSpamReady ? (
                        <Alert className="mt-sara-4" tone="warning" icon="status.warning">
                          <AlertDescription>
                            Spam-Check is still `{selectedItem.spam_state}`. Lane A actions stay
                            disabled until Spam-Check reaches `done`.
                          </AlertDescription>
                        </Alert>
                      ) : selectedNeedsReplay ? (
                        <Alert className="mt-sara-4" tone="info" icon="status.info">
                          <AlertDescription>
                            This email is eligible, but its persisted Lane A result is missing or
                            stale against the current config hash. Any saved `quarantine` or other
                            decision shown below may still come from the older harsher tuning until
                            you preview and replay it again.
                          </AlertDescription>
                        </Alert>
                      ) : null}

                      <div className="mt-sara-4 grid gap-sara-4 xl:grid-cols-2">
                        <PanelCard
                          as="h4"
                          title="Persisted Detail"
                          actions={
                            <HelpPopover
                              title="Persisted Detail"
                              body={
                                'This is the last saved Lane A result for the selected email.\n\nSource:\n- email_qualification\n\nIt changes only when you use `Replay Lane A` or when some other persisted Lane A process writes a result.'
                              }
                            />
                          }
                        >
                          {detailLoading ? <LoadingRows /> : null}
                          <div className="grid grid-cols-2 gap-sara-3">
                            <StatTile
                              label="Trust score"
                              value={String(selectedQualification?.trust_score ?? '-')}
                            />
                            <StatTile
                              label="Relevance score"
                              value={String(selectedQualification?.relevance_hint_score ?? '-')}
                            />
                            <StatTile
                              label="Extraction"
                              value={String(selectedQualification?.extraction_status ?? '-')}
                              tone="muted"
                            />
                            <StatTile
                              label="Dedup"
                              value={String(selectedQualification?.dedup_status ?? '-')}
                              tone="muted"
                            />
                          </div>
                          <div className="space-y-sara-3">
                            <PanelCard as="h4" tone="inset" title="Decision">
                              <div className={styles.strong}>
                                {String(selectedQualification?.gate_decision ?? '-')}
                              </div>
                            </PanelCard>
                            <PanelCard as="h4" tone="inset" title="Language">
                              <div className={styles.strong}>
                                {String(
                                  selectedQualification?.language ??
                                    selectedMessage?.language ??
                                    '-'
                                )}
                              </div>
                            </PanelCard>
                            <PanelCard as="h4" tone="inset" title="Trust reasons">
                              <div>
                                <ReasonCodeList
                                  value={filterReasonCodes(
                                    selectedQualification?.reason_codes_json,
                                    'trust'
                                  )}
                                />
                              </div>
                            </PanelCard>
                            <PanelCard as="h4" tone="inset" title="Relevance reasons">
                              <div>
                                <ReasonCodeList
                                  value={filterReasonCodes(
                                    selectedQualification?.reason_codes_json,
                                    'relevance'
                                  )}
                                />
                              </div>
                            </PanelCard>
                            <PanelCard
                              as="h4"
                              tone="inset"
                              title="Language analysis"
                              actions={
                                <HelpPopover
                                  title="Language analysis"
                                  body="Shows how Lane A determined the language. If language is missing or `unknown`, inspect the source, probe length, and fallback reason here before assuming the classifier is correct."
                                />
                              }
                            >
                              <div className={styles.meta}>
                                <JsonBlock
                                  label="Language analysis"
                                  value={
                                    (selectedQualification?.mailbox_context_json as any)
                                      ?.language_analysis || { status: 'missing' }
                                  }
                                />
                              </div>
                            </PanelCard>
                            <RawJsonDetails
                              title="Raw persisted payload"
                              value={activeSelectedDetail || { empty: true }}
                            />
                            <div className={cn(styles.meta, 'flex flex-wrap gap-sara-2')}>
                              <MetricPill
                                label="Persisted config"
                                value={shortHash(selectedPersistedConfigHash)}
                              />
                              <MetricPill
                                label="Current config"
                                value={shortHash(currentConfigHash)}
                              />
                              <Badge
                                size="xs"
                                tone={
                                  selectedQualification &&
                                  selectedPersistedConfigHash === currentConfigHash
                                    ? 'success'
                                    : 'warning'
                                }
                              >
                                {selectedQualification &&
                                selectedPersistedConfigHash === currentConfigHash
                                  ? 'Persisted result is current'
                                  : 'Persisted result is stale or missing'}
                              </Badge>
                            </div>
                            {selectedQualification &&
                            selectedPersistedConfigHash !== currentConfigHash ? (
                              <Alert tone="warning" icon="status.warning">
                                <AlertDescription>
                                  This saved Lane A result was computed under an older config hash.
                                  It can still show stricter outcomes like `quarantine` even when
                                  the current Lane A rules would no longer classify the email that
                                  way.
                                </AlertDescription>
                              </Alert>
                            ) : null}
                          </div>
                        </PanelCard>

                        <PanelCard
                          as="h4"
                          title="Preview Result"
                          actions={
                            <HelpPopover
                              title="Preview Result"
                              body={
                                'This is the temporary Lane A result for the selected email under the current settings.\n\nIt is not saved automatically.\n\nIf it matches the already persisted Lane A record, it will look almost the same as `Persisted Detail`.'
                              }
                            />
                          }
                        >
                          <div className="grid grid-cols-2 gap-sara-3">
                            <StatTile
                              label="Trust score"
                              value={String(activePreview?.trust_score ?? '-')}
                            />
                            <StatTile
                              label="Relevance score"
                              value={String(activePreview?.relevance_hint_score ?? '-')}
                            />
                            <StatTile
                              label="Extraction"
                              value={String(activePreview?.extraction_status ?? '-')}
                              tone="muted"
                            />
                            <StatTile
                              label="Dedup"
                              value={String(activePreview?.dedup_status ?? '-')}
                              tone="muted"
                            />
                          </div>
                          <div className="space-y-sara-3">
                            <PanelCard as="h4" tone="inset" title="Decision">
                              <div className={styles.strong}>
                                {String(activePreview?.gate_decision ?? '-')}
                              </div>
                            </PanelCard>
                            <PanelCard as="h4" tone="inset" title="Language">
                              <div className={styles.strong}>
                                {String(activePreview?.language ?? '-')}
                              </div>
                            </PanelCard>
                            <PanelCard as="h4" tone="inset" title="Trust reasons">
                              <div>
                                <ReasonCodeList
                                  value={filterReasonCodes(
                                    activePreview?.reason_codes_json,
                                    'trust'
                                  )}
                                />
                              </div>
                            </PanelCard>
                            <PanelCard as="h4" tone="inset" title="Relevance reasons">
                              <div>
                                <ReasonCodeList
                                  value={filterReasonCodes(
                                    activePreview?.reason_codes_json,
                                    'relevance'
                                  )}
                                />
                              </div>
                            </PanelCard>
                            <PanelCard
                              as="h4"
                              tone="inset"
                              title="Language analysis"
                              actions={
                                <HelpPopover
                                  title="Language analysis"
                                  body="Shows the exact language-detection path for the preview result. This is where you check why Lane A picked a language or why it could not determine one."
                                />
                              }
                            >
                              <div className={styles.meta}>
                                <JsonBlock
                                  label="Language analysis"
                                  value={
                                    (activePreview?.mailbox_context_json as any)
                                      ?.language_analysis || {
                                      status: 'missing',
                                    }
                                  }
                                />
                              </div>
                            </PanelCard>
                            <RawJsonDetails
                              title="Raw preview payload"
                              value={activePreview || { empty: true }}
                            />
                          </div>
                        </PanelCard>
                      </div>
                    </Card>
                  ) : null}
                </div>
              </div>
            </div>
          </PanelCard>

          <CanonicalInboundEmailSettingsNotice />

          <StepBModelPanel />
        </TabsContent>

        <TabsContent value="lane-b">
          <div className="space-y-sara-6">
            <PanelCard size="lg" as="h3" icon="entity.experiment" title="Lane B Overview">
              <div className="grid gap-sara-4 lg:grid-cols-3">
                <PanelCard
                  as="h4"
                  tone="inset"
                  title="What Lane B does"
                  description="Lane B embeds the selected email’s semantic body, ranks it against active hat prototypes, derives deterministic semantic tags, and then decides a route: `suppress`, `hold`, `normal`, or `priority`."
                />
                <PanelCard
                  as="h4"
                  tone="inset"
                  title="What to review first"
                  description="Use the route and cluster visualizations first. Then inspect one selected email to see body source, top hats, route components, and whether the persisted row is still current against today’s config."
                />
                <PanelCard
                  as="h4"
                  tone="inset"
                  title="Current best practice"
                  description="Keep Lane B operator-visible and review-driven. Tune it against real mail and visible route components, not hidden backend constants."
                />
              </div>
            </PanelCard>

            <PanelCard size="lg" as="h3" icon="navigation.approvals" title="Runtime Status">
              <div className="grid grid-cols-2 gap-sara-3 xl:grid-cols-5">
                <StatTile
                  label="Pending"
                  value={laneBRuntime?.counts.pending ?? '-'}
                  tone="muted"
                />
                <StatTile
                  label="Complete"
                  value={laneBRuntime?.counts.complete ?? '-'}
                  tone="success"
                />
                <StatTile
                  label="Pending retry"
                  value={laneBRuntime?.counts.pending_retry ?? '-'}
                  tone="muted"
                />
                <StatTile
                  label="Unavailable"
                  value={laneBRuntime?.counts.unavailable ?? '-'}
                  tone="danger"
                />
                <StatTile
                  label="Semantic service"
                  value={String((laneBRuntime?.semantic_service as any)?.ok ? 'online' : 'offline')}
                  tone={(laneBRuntime?.semantic_service as any)?.ok ? 'success' : 'danger'}
                />
                <StatTile
                  label="Published topic model"
                  value={String((laneBRuntime?.published_model as any)?.version_key || 'none')}
                  tone={(laneBRuntime?.published_model as any)?.version_key ? 'success' : 'muted'}
                />
                <StatTile
                  label="Cluster routing"
                  value={laneBRuntime?.cluster_routing_enabled ? 'enabled' : 'disabled'}
                  tone={laneBRuntime?.cluster_routing_enabled ? 'success' : 'danger'}
                />
              </div>
              <Alert
                tone="warning"
                icon="status.warning"
                title="Cluster influence on Lane B routing"
              >
                <p className="mt-sara-1">
                  {laneBRuntime?.cluster_routing_enabled
                    ? 'The active published Lane C model is routing-safe, so cluster assignment may contribute to Lane B route scoring when bonuses are re-enabled.'
                    : 'Cluster assignment remains visible for inspection, but cluster-based route boosts are disabled in the effective Lane B config until the active Lane C model is routing-safe.'}
                </p>
                <div className={cn(styles.meta, 'mt-sara-2 flex flex-wrap gap-sara-2')}>
                  <MetricPill
                    label="Inspection-safe"
                    value={String((laneBRuntime?.published_model as any)?.inspection_safe ?? false)}
                  />
                  <MetricPill
                    label="Routing-safe"
                    value={String((laneBRuntime?.published_model as any)?.routing_safe ?? false)}
                  />
                  <MetricPill
                    label="Reason"
                    value={String(laneBRuntime?.cluster_routing_reason || 'n/a')}
                  />
                </div>
              </Alert>
              <div className={cn(styles.meta, 'flex flex-wrap gap-sara-2')}>
                <MetricPill label="Provider" value={laneBSettingsDraft.embedding_provider} />
                <MetricPill label="Model" value={laneBSettingsDraft.embedding_model} />
                <MetricPill label="Version" value={laneBSettingsDraft.embedding_version} />
                <MetricPill
                  label="Config hash"
                  value={shortHash(laneBSettingsResponse?.config_hash)}
                />
              </div>
            </PanelCard>

            <PanelCard size="lg" as="h3" icon="entity.table" title="Semantic Metrics">
              <div className="grid gap-sara-4 xl:grid-cols-4">
                <SummaryList
                  title="Semantic status"
                  values={laneBMetrics?.semantic_status || {}}
                  onSelect={(value) =>
                    void loadLaneBMetricDrilldown({
                      metricType: 'semantic_status',
                      metricValue: value,
                    })
                  }
                />
                <SummaryList
                  title="Route decision"
                  values={laneBMetrics?.route_decision || {}}
                  onSelect={(value) =>
                    void loadLaneBMetricDrilldown({
                      metricType: 'route_decision',
                      metricValue: value,
                    })
                  }
                />
                <SummaryList
                  title="Cluster status"
                  values={laneBMetrics?.cluster_status || {}}
                  onSelect={(value) =>
                    void loadLaneBMetricDrilldown({
                      metricType: 'cluster_status',
                      metricValue: value,
                    })
                  }
                />
                <SummaryList
                  title="Best hat score buckets"
                  values={laneBMetrics?.best_hat_score_buckets || {}}
                  onSelect={(value) =>
                    void loadLaneBMetricDrilldown({
                      metricType: 'best_hat_score_bucket',
                      metricValue: value,
                    })
                  }
                />
              </div>
              <div className="grid gap-sara-4 xl:grid-cols-3">
                <DistributionBar
                  title="Route decision mix"
                  values={laneBMetrics?.route_decision || {}}
                  toneMap={{
                    suppress: 'danger',
                    hold: 'waiting',
                    normal: 'info',
                    priority: 'accepted',
                    manual_review: 'violet',
                  }}
                  helpTitle="Route decision mix"
                  helpBody="This is the live Lane B routing outcome mix. Use it to see whether the semantic lane is too timid, too aggressive, or overly suppressive on the current review window."
                />
                <DistributionBar
                  title="Semantic status mix"
                  values={laneBMetrics?.semantic_status || {}}
                  toneMap={{
                    complete: 'accepted',
                    pending: 'info',
                    pending_retry: 'waiting',
                    unavailable: 'danger',
                    skipped: 'open',
                  }}
                  helpTitle="Semantic status mix"
                  helpBody="This shows whether Lane B is actually processing usable mail or falling back into skipped/retry states. Skips should be rare and explainable."
                />
                <DistributionBar
                  title="Cluster status mix"
                  values={laneBMetrics?.cluster_status || {}}
                  toneMap={{
                    assigned: 'accepted',
                    unknown: 'waiting',
                    uninitialized: 'violet',
                    unavailable: 'danger',
                    skipped: 'open',
                  }}
                  helpTitle="Cluster status mix"
                  helpBody="This shows how often Lane B can confidently assign a published Lane C cluster versus leaving the email unclustered or skipping assignment."
                />
              </div>
              {laneBMetricDrilldown ? (
                <PanelCard
                  className="mt-sara-6"
                  as="h4"
                  tone="inset"
                  title="Lane B metric drilldown"
                  description={
                    <>
                      Showing emails for `{laneBMetricDrilldown.metric_type.replace(/_/g, ' ')}` = `
                      {laneBMetricDrilldown.metric_value}`.
                    </>
                  }
                  actions={
                    <>
                      <MetricPill label="Emails" value={laneBMetricDrilldown.total} />
                      <Button
                        variant="neutral"
                        size="sm"
                        onClick={() => setLaneBMetricDrilldown(null)}
                      >
                        Clear
                      </Button>
                    </>
                  }
                >
                  <Card flush>
                    {laneBMetricDrilldownLoading ? (
                      <LoadingRows />
                    ) : laneBMetricDrilldown.items.length === 0 ? (
                      <StateNotice
                        kind="empty"
                        message="No matching emails in the current scope."
                      />
                    ) : (
                      <div className="overflow-auto">
                        <Table>
                          <TableHeader>
                            <TableRow>
                              <TableHead>Received</TableHead>
                              <TableHead>Subject</TableHead>
                              <TableHead>Sender</TableHead>
                              <TableHead>Lane A</TableHead>
                              <TableHead>Semantic</TableHead>
                              <TableHead>Route</TableHead>
                            </TableRow>
                          </TableHeader>
                          <TableBody>
                            {laneBMetricDrilldown.items.map((item) => (
                              <TableRow
                                interactive
                                key={item.id}
                                onClick={() => {
                                  setSelectedEmailId(item.id)
                                  setLaneBMetricDrilldown(null)
                                }}
                              >
                                <TableCell>
                                  {item.received_at
                                    ? formatDisplayStamp(null, item.received_at, undefined, { style: STAMP.full })
                                    : '-'}
                                </TableCell>
                                <TableCell>{formatEmailSubject(item.subject)}</TableCell>
                                <TableCell>{formatEmailSender(item.from_addr)}</TableCell>
                                <TableCell>{item.lane_a_decision || '-'}</TableCell>
                                <TableCell>
                                  {String((item.semantic as any)?.semantic_status || '-')}
                                </TableCell>
                                <TableCell>
                                  {String((item.semantic as any)?.route_decision || '-')}
                                </TableCell>
                              </TableRow>
                            ))}
                          </TableBody>
                        </Table>
                      </div>
                    )}
                  </Card>
                </PanelCard>
              ) : null}
            </PanelCard>

            <PanelCard size="lg" as="h3" icon="entity.email" title="Lane B Workspace">
              <div className={styles.workspace}>
                <Card flush className={styles.mailList}>
                  {laneBLoading ? (
                    <LoadingRows />
                  ) : laneBItems.length === 0 ? (
                    <StateNotice
                      kind="empty"
                      message="No Lane B-eligible emails yet. Lane B only considers emails that Lane A kept and that have a semantic body available from Lane A or the parser fallback."
                    />
                  ) : (
                    laneBItems.map((item) => (
                      <EmailRow
                        key={item.id}
                        subject={formatEmailSubject(item.subject)}
                        sender={formatEmailSender(item.from_addr)}
                        selected={selectedEmailId === item.id}
                        onSelect={() => setSelectedEmailId(item.id)}
                      >
                        <Badge size="xs" icon={false}>
                          lane-a: {item.lane_a_decision || '-'}
                        </Badge>
                        <Badge size="xs" icon={false}>
                          semantic: {String((item.semantic as any)?.semantic_status || '-')}
                        </Badge>
                        <Badge size="xs" icon={false}>
                          route: {String((item.semantic as any)?.route_decision || '-')}
                        </Badge>
                        <Badge size="xs" icon={false}>
                          cluster: {String((item.semantic as any)?.cluster_status || '-')}
                        </Badge>
                      </EmailRow>
                    ))
                  )}
                </Card>

                <div className="space-y-sara-4">
                  <PanelCard
                    as="h4"
                    title="Selected email"
                    description="Lane B uses the latest Lane A-kept semantic body, falls back to local parsing if Lane A kept the mail but stored no `body_new_only`, ranks against active hat prototypes, and then attempts cluster assignment against the published Lane C model."
                  >
                    {selectedLaneBItem ? (
                      <div className="mt-sara-4">
                        <div className={styles.title}>
                          {formatEmailSubject(selectedLaneBItem.subject)}
                        </div>
                        <div className={cn(styles.secondary, 'mt-sara-1')}>
                          {formatEmailSender(selectedLaneBItem.from_addr)}
                        </div>
                        <div className={cn(styles.meta, 'mt-sara-3 flex flex-wrap gap-sara-2')}>
                          <MetricPill
                            label="Lane A"
                            value={selectedLaneBItem.lane_a_decision || '-'}
                          />
                          <MetricPill
                            label="Persisted semantic"
                            value={String(selectedLaneBSemantic?.semantic_status || '-')}
                          />
                          <MetricPill
                            label="Lane B config"
                            value={
                              selectedLaneBSemantic
                                ? selectedLaneBPersistedIsCurrent
                                  ? 'current'
                                  : 'stale'
                                : 'missing'
                            }
                          />
                        </div>
                        <div className="mt-sara-4 flex flex-wrap gap-sara-2">
                          <Button
                            size="sm"
                            leadingIcon="action.run"
                            loading={laneBPreviewing}
                            onClick={previewLaneBSelected}
                            disabled={!selectedEmailId}
                            title="Compute a temporary Lane B semantic result for this selected email using the current Lane B settings. Does not write to the database."
                          >
                            Preview Lane B
                          </Button>
                          <Button
                            variant="neutral"
                            size="sm"
                            leadingIcon="action.refresh"
                            loading={laneBReplaying}
                            onClick={replayLaneBSelected}
                            disabled={!selectedEmailId}
                            title="Run Lane B for this selected email and persist the semantic row into email_semantic."
                          >
                            Replay Lane B
                          </Button>
                        </div>
                        <div className="mt-sara-4 grid grid-cols-2 gap-sara-3 xl:grid-cols-4">
                          <StatTile
                            label="Lane A body"
                            value={selectedLaneAForB?.body_new_only ? 'present' : 'missing'}
                            tone={selectedLaneAForB?.body_new_only ? 'success' : 'danger'}
                          />
                          <StatTile
                            label="Preview body source"
                            value={String(
                              (activeLaneBPreview?.semantic_relevance_components_json as any)
                                ?.semantic_input_source || '-'
                            )}
                            tone="muted"
                          />
                          <StatTile
                            label="Persisted config hash"
                            value={shortHash(selectedLaneBPersistedConfigHash)}
                            tone="muted"
                          />
                          <StatTile
                            label="Current config hash"
                            value={shortHash(laneBCurrentConfigHash)}
                            tone="muted"
                          />
                        </div>
                      </div>
                    ) : (
                      <StateNotice kind="empty" message="Select an email to inspect Lane B." />
                    )}
                  </PanelCard>

                  <div className="grid gap-sara-4 xl:grid-cols-2">
                    <PanelCard
                      as="h4"
                      title="Persisted Detail"
                      actions={
                        <HelpPopover
                          title="Persisted Lane B detail"
                          body="This is the last saved Lane B semantic row for the selected email. It only changes when Replay Lane B writes to email_semantic or another persisted semantic worker updates the row."
                        />
                      }
                    >
                      {laneBDetailLoading ? (
                        <LoadingRows />
                      ) : (
                        <>
                          <div className="grid grid-cols-2 gap-sara-3">
                            <StatTile
                              label="Route score"
                              value={String(selectedLaneBSemantic?.semantic_relevance_score ?? '-')}
                            />
                            <StatTile
                              label="Best hat score"
                              value={String(selectedLaneBSemantic?.best_hat_score ?? '-')}
                            />
                            <StatTile
                              label="Semantic status"
                              value={String(selectedLaneBSemantic?.semantic_status ?? '-')}
                              tone="muted"
                            />
                            <StatTile
                              label="Cluster status"
                              value={String(selectedLaneBSemantic?.cluster_status ?? '-')}
                              tone="muted"
                            />
                            <StatTile
                              label="Cluster similarity"
                              value={String(selectedLaneBSemantic?.cluster_similarity ?? '-')}
                              tone="muted"
                            />
                          </div>
                          <div className="mt-sara-4 space-y-sara-3">
                            <PanelCard as="h4" tone="inset" title="Route decision">
                              <div className={styles.strong}>
                                {String(selectedLaneBSemantic?.route_decision ?? '-')}
                              </div>
                            </PanelCard>
                            <PanelCard as="h4" tone="inset" title="Route Components">
                              <div>
                                <RouteComponentList
                                  value={
                                    (
                                      selectedLaneBSemantic?.semantic_relevance_components_json as any
                                    )?.route_components
                                  }
                                />
                              </div>
                            </PanelCard>
                            <PanelCard as="h4" tone="inset" title="Top hat scores">
                              <div>
                                <ScoreList value={selectedLaneBSemantic?.hat_scores_json} />
                              </div>
                            </PanelCard>
                            <RawJsonDetails
                              title="Raw persisted semantic payload"
                              value={activeLaneBDetail || { empty: true }}
                            />
                          </div>
                        </>
                      )}
                    </PanelCard>

                    <PanelCard
                      as="h4"
                      title="Preview Result"
                      actions={
                        <HelpPopover
                          title="Preview Lane B result"
                          body="This is the temporary current Lane B result for the selected email under the active settings. It is not saved until you use Replay Lane B."
                        />
                      }
                    >
                      <div className="grid grid-cols-2 gap-sara-3">
                        <StatTile
                          label="Route score"
                          value={String(activeLaneBPreview?.semantic_relevance_score ?? '-')}
                        />
                        <StatTile
                          label="Best hat score"
                          value={String(activeLaneBPreview?.best_hat_score ?? '-')}
                        />
                        <StatTile
                          label="Semantic status"
                          value={String(activeLaneBPreview?.semantic_status ?? '-')}
                          tone="muted"
                        />
                        <StatTile
                          label="Cluster status"
                          value={String(activeLaneBPreview?.cluster_status ?? '-')}
                          tone="muted"
                        />
                        <StatTile
                          label="Cluster similarity"
                          value={String(activeLaneBPreview?.cluster_similarity ?? '-')}
                          tone="muted"
                        />
                      </div>
                      <div className="space-y-sara-3">
                        <PanelCard as="h4" tone="inset" title="Semantic input">
                          <div className="flex flex-wrap gap-sara-2">
                            <MetricPill
                              label="Source"
                              value={String(
                                (activeLaneBPreview?.semantic_relevance_components_json as any)
                                  ?.semantic_input_source || '-'
                              )}
                            />
                            <MetricPill
                              label="Body length"
                              value={String(
                                (activeLaneBPreview?.semantic_relevance_components_json as any)
                                  ?.semantic_body_length || '-'
                              )}
                            />
                            <MetricPill
                              label="Topic model"
                              value={String(activeLaneBPreview?.topic_model_version_id || '-')}
                            />
                          </div>
                        </PanelCard>
                        <PanelCard as="h4" tone="inset" title="Route Components">
                          <div>
                            <RouteComponentList
                              value={
                                (activeLaneBPreview?.semantic_relevance_components_json as any)
                                  ?.route_components
                              }
                            />
                          </div>
                        </PanelCard>
                        <PanelCard as="h4" tone="inset" title="Top hat scores">
                          <div>
                            <ScoreList value={activeLaneBPreview?.hat_scores_json} />
                          </div>
                        </PanelCard>
                        <RawJsonDetails
                          title="Raw preview semantic payload"
                          value={activeLaneBPreview || { empty: true }}
                        />
                      </div>
                    </PanelCard>
                  </div>
                </div>
              </div>
            </PanelCard>

            <CanonicalInboundEmailSettingsNotice />
          </div>
        </TabsContent>

        <TabsContent value="lane-c">
          <div className="space-y-sara-6">
            <PanelCard size="lg" as="h3" icon="entity.experiment" title="Lane C Overview">
              <div className="grid gap-sara-4 lg:grid-cols-3">
                <PanelCard
                  as="h4"
                  tone="inset"
                  title="What Lane C does"
                  description="Lane C builds the offline semantic corpus, trains BERTopic models, validates cluster quality, and publishes the model version that Lane B uses for cluster assignment."
                />
                <PanelCard
                  as="h4"
                  tone="inset"
                  title="What to review first"
                  description="Start with corpus readiness. If the corpus is thin, duplicated, or language imbalanced, the published clusters are not trustworthy no matter how good the semantic service is."
                />
                <PanelCard
                  as="h4"
                  tone="inset"
                  title="Current best practice"
                  description="Keep Lane C operator-driven. Preview the corpus, inspect the model output, then publish only when the readiness gates and cluster summaries look defensible."
                />
              </div>
            </PanelCard>

            <PanelCard size="lg" as="h3" icon="navigation.approvals" title="Runtime Status">
              <div className="grid grid-cols-2 gap-sara-3 xl:grid-cols-4">
                <StatTile
                  label="Semantic service"
                  value={String((laneCRuntime?.semantic_service as any)?.ok ? 'online' : 'offline')}
                  tone={(laneCRuntime?.semantic_service as any)?.ok ? 'success' : 'danger'}
                />
                <StatTile label="Model count" value={laneCRuntime?.model_count ?? 0} />
                <StatTile
                  label="Published model"
                  value={String((laneCRuntime?.published_model as any)?.version_key || 'none')}
                  tone="muted"
                />
                <StatTile
                  label="Corpus ready"
                  value={String((laneCRuntime?.readiness as any)?.ready ? 'yes' : 'no')}
                  tone={(laneCRuntime?.readiness as any)?.ready ? 'success' : 'danger'}
                />
              </div>
              <PanelCard
                as="h4"
                tone="inset"
                title="Published model safety"
                description="Lane C models can be inspection-safe without being routing-safe. Inspection-safe means the model can be reviewed in the UI. Routing-safe is stricter and controls whether Lane B is allowed to treat cluster assignment as route signal."
              >
                <div className="flex flex-wrap gap-sara-2">
                  <MetricPill
                    label="Inspection-safe"
                    value={String((laneCRuntime?.published_model as any)?.inspection_safe ?? false)}
                  />
                  <MetricPill
                    label="Routing-safe"
                    value={String((laneCRuntime?.published_model as any)?.routing_safe ?? false)}
                  />
                  <MetricPill
                    label="Critical fails"
                    value={String((laneCRuntime?.published_model as any)?.critical_fail_count ?? 0)}
                  />
                  <MetricPill
                    label="Warnings"
                    value={String((laneCRuntime?.published_model as any)?.warning_count ?? 0)}
                  />
                </div>
              </PanelCard>
            </PanelCard>

            <PanelCard size="lg" as="h3" icon="entity.table" title="Corpus Readiness">
              <div className="grid grid-cols-2 gap-sara-3 xl:grid-cols-5">
                <StatTile
                  label="Total docs"
                  value={String((laneCReadiness as any)?.total_docs ?? 0)}
                />
                <StatTile
                  label="Eligible docs"
                  value={String((laneCReadiness as any)?.eligible_docs ?? 0)}
                  tone="success"
                />
                <StatTile
                  label="Docs with body"
                  value={String((laneCReadiness as any)?.docs_with_body ?? 0)}
                />
                <StatTile
                  label="Mean text length"
                  value={String((laneCReadiness as any)?.mean_text_length ?? 0)}
                />
                <StatTile
                  label="Duplicate ratio"
                  value={String((laneCReadiness as any)?.duplicate_ratio ?? 0)}
                />
              </div>
              <div className="grid gap-sara-4 xl:grid-cols-3">
                <SummaryList
                  title="Lane A source languages"
                  values={
                    ((laneCReadiness as any)?.source_docs_by_language ||
                      (laneCReadiness as any)?.docs_by_language ||
                      {}) as Record<string, number>
                  }
                />
                <SummaryList
                  title="Lane C eligible languages"
                  values={
                    ((laneCReadiness as any)?.eligible_docs_by_language ||
                      (laneCReadiness as any)?.docs_by_language ||
                      {}) as Record<string, number>
                  }
                />
                <SummaryList
                  title="Thresholds"
                  values={
                    ((laneCReadiness as any)?.thresholds || {}) as Record<string, number | string>
                  }
                />
              </div>
              <div className="grid gap-sara-4 xl:grid-cols-3">
                <DistributionBar
                  title="Lane A source language mix"
                  values={
                    ((laneCReadiness as any)?.source_docs_by_language ||
                      (laneCReadiness as any)?.docs_by_language ||
                      {}) as Record<string, number>
                  }
                  toneMap={{
                    en: 'info',
                    de: 'accepted',
                    unknown: 'open',
                  }}
                  helpTitle="Lane A source language mix"
                  helpBody="This is the raw language distribution inherited from Lane A before Lane C exclusions. Lane C does not own this language detection; it consumes Lane A output."
                />
                <DistributionBar
                  title="Lane C eligible language mix"
                  values={
                    ((laneCReadiness as any)?.eligible_docs_by_language ||
                      (laneCReadiness as any)?.docs_by_language ||
                      {}) as Record<string, number>
                  }
                  toneMap={{
                    en: 'info',
                    de: 'accepted',
                    unknown: 'open',
                  }}
                  helpTitle="Lane C eligible language mix"
                  helpBody="This is the derivative training/corpus language mix after Lane C body and duplicate exclusions. Compare it against the Lane A source mix to understand what Lane C actually trains on."
                />
                <DistributionBar
                  title="Corpus exclusions"
                  values={{
                    eligible: Number((laneCReadiness as any)?.eligible_docs || 0),
                    missing_body: Number((laneCReadiness as any)?.excluded_missing_body || 0),
                    duplicates: Number((laneCReadiness as any)?.excluded_duplicates || 0),
                  }}
                  toneMap={{
                    eligible: 'accepted',
                    missing_body: 'waiting',
                    duplicates: 'danger',
                  }}
                  helpTitle="Corpus exclusions"
                  helpBody="This shows how much of the raw Lane C corpus survives readiness filtering versus being excluded for missing body or duplication."
                />
              </div>
              <div className="flex flex-wrap gap-sara-2">
                <MetricPill
                  label="Excluded missing body"
                  value={String((laneCReadiness as any)?.excluded_missing_body ?? 0)}
                />
                <MetricPill
                  label="Excluded duplicates"
                  value={String((laneCReadiness as any)?.excluded_duplicates ?? 0)}
                />
              </div>
            </PanelCard>

            <PanelCard size="lg" as="h3" icon="entity.experiment" title="Lane C Controls">
              <Alert tone="info" icon="status.info">
                <AlertDescription>
                  Every Lane C control used by the current runtime is visible here. Tooltips explain
                  what each control does and the current best-practice value used in this build.
                </AlertDescription>
              </Alert>
              <div className="grid gap-sara-4 md:grid-cols-2 xl:grid-cols-5">
                {[
                  ['Topic provider', 'topic_provider'],
                  ['Topic model name', 'topic_model_name'],
                  ['spaCy model', 'spacy_model'],
                  ['Language mode', 'language_mode'],
                  ['Corpus preview limit', 'corpus_preview_limit'],
                ].map(([label, key]) => (
                  <ConfigField
                    key={key}
                    label={label}
                    description={LANE_C_SETTING_HELP[key]?.description}
                    helpTitle={LANE_C_SETTING_HELP[key]?.label || String(label)}
                    helpBody={`${LANE_C_SETTING_HELP[key]?.body || ''}\n\nBest practice right now: ${String(label)} = ${String((laneCSettingsDraft as any)[key])}.`}
                  >
                    <Input
                      size="sm"
                      value={String((laneCSettingsDraft as any)[key] ?? '')}
                      onChange={(event) =>
                        setLaneCSettingsDraft((prev) => ({
                          ...prev,
                          [key]:
                            key === 'corpus_preview_limit'
                              ? Number(event.target.value || 0)
                              : event.target.value,
                        }))
                      }
                    />
                  </ConfigField>
                ))}
              </div>
              <div className="grid gap-sara-4 md:grid-cols-2 xl:grid-cols-5">
                {[
                  ['Min total docs', 'min_total_docs'],
                  ['Min docs per language', 'min_docs_per_language'],
                  ['Min mean text length', 'min_mean_text_length'],
                  ['Max duplicate ratio', 'max_duplicate_ratio'],
                  ['Cluster margin', 'cluster_margin_threshold'],
                ].map(([label, key]) => (
                  <ConfigField
                    key={key}
                    label={label}
                    description={LANE_C_SETTING_HELP[key]?.description}
                    helpTitle={LANE_C_SETTING_HELP[key]?.label || String(label)}
                    helpBody={`${LANE_C_SETTING_HELP[key]?.body || ''}\n\nBest practice right now: ${String(label)} = ${String((laneCSettingsDraft as any)[key])}.`}
                  >
                    <Input
                      size="sm"
                      type="number"
                      step={key.includes('ratio') || key.includes('margin') ? '0.01' : '1'}
                      value={String((laneCSettingsDraft as any)[key] ?? '')}
                      onChange={(event) =>
                        setLaneCSettingsDraft((prev) => ({
                          ...prev,
                          [key]: Number(event.target.value || 0),
                        }))
                      }
                    />
                  </ConfigField>
                ))}
              </div>
              <PanelCard
                as="h4"
                tone="inset"
                title="Lane C enabled"
                description="Keep Lane C operator-driven until the Lane A and Lane B corpus is stable."
                actions={
                  <Switch
                    aria-label="Lane C enabled"
                    checked={laneCSettingsDraft.enabled}
                    onCheckedChange={(checked) =>
                      setLaneCSettingsDraft((prev) => ({ ...prev, enabled: checked }))
                    }
                  />
                }
              />
              <div className="flex flex-wrap gap-sara-2">
                <Button
                  size="sm"
                  leadingIcon="action.save"
                  loading={laneCSaving}
                  onClick={saveLaneCSettings}
                >
                  Save settings
                </Button>
                <Button
                  variant="neutral"
                  size="sm"
                  leadingIcon="action.run"
                  loading={laneCCorpusLoading}
                  onClick={previewLaneCCorpus}
                >
                  Preview corpus
                </Button>
                <Button
                  variant="neutral"
                  size="sm"
                  leadingIcon="action.refresh"
                  loading={laneCTraining}
                  onClick={trainLaneCModel}
                >
                  Start training job
                </Button>
                <Button
                  variant="neutral"
                  size="sm"
                  leadingIcon="action.refresh"
                  onClick={() => void loadLaneC()}
                  disabled={laneCLoading}
                >
                  Refresh
                </Button>
              </div>
            </PanelCard>

            <PanelCard size="lg" as="h3" icon="entity.email" title="Corpus Preview">
              {laneCCorpusPreview ? (
                <div className="space-y-sara-4">
                  <div className="grid grid-cols-2 gap-sara-3 xl:grid-cols-4">
                    <StatTile
                      label="Preview docs"
                      value={String(
                        (laneCCorpusPreview as any)?.corpus_summary?.eligible_docs ?? 0
                      )}
                      tone="success"
                    />
                    <StatTile
                      label="Missing body excluded"
                      value={String(
                        (laneCCorpusPreview as any)?.corpus_summary?.excluded_missing_body ?? 0
                      )}
                      tone="muted"
                    />
                    <StatTile
                      label="Duplicates excluded"
                      value={String(
                        (laneCCorpusPreview as any)?.corpus_summary?.excluded_duplicates ?? 0
                      )}
                      tone="muted"
                    />
                    <StatTile
                      label="Semantic service"
                      value={String(
                        (laneCCorpusPreview as any)?.service_preview?.service_status || 'unknown'
                      )}
                      tone="muted"
                    />
                  </div>
                  <RawJsonDetails title="Corpus preview payload" value={laneCCorpusPreview} />
                </div>
              ) : (
                <StateNotice
                  kind="empty"
                  message="Run `Preview corpus` to inspect the exact Lane C input set and the semantic service readiness response."
                />
              )}
            </PanelCard>

            <PanelCard size="lg" as="h3" icon="action.compare" title="Model Comparison">
              <ModelComparisonPanel
                current={(laneCModels[0] as Record<string, any> | undefined) || null}
                previous={(laneCModels[1] as Record<string, any> | undefined) || null}
              />
            </PanelCard>

            <PanelCard size="lg" as="h3" icon="entity.map" title="Semantic Map">
              <div className="space-y-sara-4">
                <div className="flex flex-wrap items-center justify-between gap-sara-3">
                  <div className={styles.secondary}>
                    Inspect the trained Lane C geometry and cluster membership on one canonical
                    model at a time.
                  </div>
                  <div className={styles.modelPicker}>
                    <Combobox
                      size="sm"
                      label="Select model"
                      searchLabel="Search model versions"
                      value={laneCSelectedModelId}
                      onValueChange={(value) => {
                        setLaneCSelectedModelId(value)
                        setLaneCModelDetail(null)
                      }}
                      options={laneCModels.map((model) => ({
                        value: String((model as any).id),
                        label: `${String((model as any).version_key || (model as any).id)} · ${String((model as any).status || '-')} · ${formatModelTimestamp((model as any).created_at) || '-'}`,
                        description: `${String((model as any).model_name || '-')}`,
                      }))}
                      placeholder="Select model"
                      searchPlaceholder="Search model versions"
                      emptyMessage="No model versions"
                    />
                  </div>
                </div>
                {laneCModelDetailLoading ? (
                  <LoadingRows />
                ) : (
                  <LaneCSemanticMapPanel model={laneCModelDetail} />
                )}
              </div>
            </PanelCard>

            <PanelCard size="lg" as="h3" icon="entity.table" title="Topic Model Versions">
              {laneCLoading ? (
                <LoadingRows />
              ) : laneCModels.length === 0 ? (
                <StateNotice
                  kind="empty"
                  message="No topic model versions yet. Use `Start training job` once the readiness thresholds are met."
                />
              ) : (
                <div className="space-y-sara-3">
                  {laneCModels.map((model) => (
                    <PanelCard
                      key={String(model.id)}
                      as="h4"
                      title={String(model.version_key)}
                      description={
                        <>
                          {String(model.model_name || '-')} · status {String(model.status || '-')}
                        </>
                      }
                      actions={
                        <>
                          <Button
                            variant="neutral"
                            size="sm"
                            onClick={() => {
                              setLaneCSelectedModelId(String(model.id))
                              setLaneCModelDetail(null)
                              void loadLaneCModelDetail(String(model.id))
                            }}
                          >
                            Inspect
                          </Button>
                          <Button
                            variant="neutral"
                            size="sm"
                            onClick={() => void runLaneCModelAction('validate', String(model.id))}
                          >
                            Validate
                          </Button>
                          <Button
                            variant="neutral"
                            size="sm"
                            onClick={() => void runLaneCModelAction('publish', String(model.id))}
                          >
                            Publish
                          </Button>
                          <Button
                            variant="neutral"
                            size="sm"
                            onClick={() => void runLaneCModelAction('archive', String(model.id))}
                          >
                            Archive
                          </Button>
                        </>
                      }
                    >
                      <div className={cn(styles.meta, 'flex flex-wrap gap-sara-2')}>
                        <MetricPill label="Provider" value={String(model.provider || '-')} />
                        <MetricPill label="Clusters" value={String(model.cluster_count || 0)} />
                        <MetricPill
                          label="Published at"
                          value={String(model.published_at || '-')}
                        />
                        <MetricPill
                          label="Validation"
                          value={String((model.validation_json as any)?.validation_status || '-')}
                        />
                        <MetricPill
                          label="Inspection-safe"
                          value={String((model as any)?.inspection_safe ?? false)}
                        />
                        <MetricPill
                          label="Routing-safe"
                          value={String((model as any)?.routing_safe ?? false)}
                        />
                        <MetricPill
                          label="Critical fails"
                          value={String((model as any)?.critical_fail_count ?? 0)}
                        />
                        <MetricPill
                          label="Stopword fails"
                          value={String((model as any)?.stopword_fail_count ?? 0)}
                        />
                        <MetricPill
                          label="Assigned docs"
                          value={String((model.validation_json as any)?.assigned_doc_count || 0)}
                        />
                        <MetricPill
                          label="Outlier ratio"
                          value={String((model.validation_json as any)?.outlier_ratio || 0)}
                        />
                      </div>
                      <div>
                        <div className={cn(styles.strong, 'mb-sara-2')}>
                          Published cluster summaries
                        </div>
                        <ClusterSummaryList value={(model as any).clusters} />
                      </div>
                      <PanelCard
                        as="h4"
                        tone="inset"
                        title="Validation safety summary"
                        description="`inspection_safe` means the model is good enough to inspect in Lane C. `routing_safe` is stricter and is required before Lane B may use cluster assignment as route influence."
                      >
                        <div className="flex flex-wrap gap-sara-2">
                          {((model as any)?.validation_result_json?.critical_checks || []).map(
                            (entry: string) => (
                              <Badge key={entry} size="xs" tone="danger">
                                critical: {entry}
                              </Badge>
                            )
                          )}
                          {((model as any)?.validation_result_json?.warnings || []).map(
                            (entry: string) => (
                              <Badge key={entry} size="xs" tone="warning">
                                warning: {entry}
                              </Badge>
                            )
                          )}
                        </div>
                      </PanelCard>
                      <PanelCard
                        as="h4"
                        title="Cluster quality inspector"
                        description="This shows the raw cluster terms, the filtered terms that survived the validation pass, and the warnings attached to each cluster. Use this before trusting a model for routing."
                        actions={
                          <>
                            <MetricPill
                              label="Stopword fails"
                              value={String((model as any)?.stopword_fail_count ?? 0)}
                            />
                            <MetricPill
                              label="Critical fails"
                              value={String((model as any)?.critical_fail_count ?? 0)}
                            />
                            <MetricPill
                              label="Warnings"
                              value={String((model as any)?.warning_count ?? 0)}
                            />
                          </>
                        }
                      >
                        <div>
                          <ClusterQualityInspector
                            value={(model as any)?.validation_result_json?.cluster_quality}
                          />
                        </div>
                      </PanelCard>
                      <div>
                        <RawJsonDetails title="Model details" value={model} />
                      </div>
                    </PanelCard>
                  ))}
                </div>
              )}
            </PanelCard>
          </div>
        </TabsContent>

        <TabsContent className="space-y-sara-6" value="lane-d">
          <PanelCard size="lg" as="h3" icon="navigation.approvals" title="Lane D Overview">
            <div className="grid gap-sara-4 lg:grid-cols-3">
              <PanelCard
                as="h4"
                tone="inset"
                title="What Lane D does"
                description="Lane D is the final recommendation layer. It consumes current Lane A intake state, current Lane B semantic state, and sent-mail relationship evidence to recommend one primary Hat, top alternatives, urgency, importance, and whether an AI employee should take over."
              />
              <PanelCard
                as="h4"
                tone="inset"
                title="What Lane D does not do"
                description="Lane D v1 is recommendation-only. It persists its own result row, but it does not mutate Hats, auto-assign AI employees, or trigger execution side effects."
              />
              <PanelCard
                as="h4"
                tone="inset"
                title="Sent-mail reference"
                description="Relationship evidence comes from existing outbound mail already stored in the database. Lane D uses shared scope mail by default and can override the sent-mail reference window, limit, and mailbox mode in its own settings."
              />
            </div>
          </PanelCard>

          <PanelCard size="lg" as="h3" icon="entity.table" title="Lane D Runtime">
            <div className="grid grid-cols-2 gap-sara-3 xl:grid-cols-4">
              <StatTile
                label="Enabled"
                value={String(laneDRuntime?.enabled ?? laneDSettingsDraft.enabled)}
                tone={(laneDRuntime?.enabled ?? laneDSettingsDraft.enabled) ? 'success' : 'muted'}
              />
              <StatTile
                label="Active agents"
                value={String(laneDRuntime?.active_agent_count ?? 0)}
              />
              <StatTile
                label="Decision rows"
                value={String(laneDMetrics?.total ?? laneDItems.length)}
              />
              <StatTile
                label="Config hash"
                value={shortHash(laneDRuntime?.config_hash || laneDSettingsResponse?.config_hash)}
                tone="muted"
              />
            </div>
            <div className="grid grid-cols-2 gap-sara-3 xl:grid-cols-4">
              <StatTile
                label="Gate pending"
                value={String(laneDRuntime?.counts.pending ?? 0)}
                tone="muted"
              />
              <StatTile
                label="Gate processing"
                value={String(laneDRuntime?.counts.processing ?? 0)}
              />
              <StatTile
                label="Gate error"
                value={String(laneDRuntime?.counts.error ?? 0)}
                tone="danger"
              />
              <StatTile
                label="Gate done"
                value={String(laneDRuntime?.counts.done ?? 0)}
                tone="success"
              />
            </div>
            <div className="flex flex-wrap gap-sara-2">
              <MetricPill
                label="Queue"
                value={laneDRuntime?.queue?.queue || laneDRuntime?.queue_name || '-'}
              />
              <MetricPill label="Waiting" value={laneDRuntime?.queue?.waiting ?? 0} />
              <MetricPill label="Active" value={laneDRuntime?.queue?.active ?? 0} />
              <MetricPill label="Delayed" value={laneDRuntime?.queue?.delayed ?? 0} />
              <MetricPill label="Failed jobs" value={laneDRuntime?.queue?.failed ?? 0} />
              <MetricPill
                label="Oldest waiting"
                value={formatDurationMs(laneDRuntime?.freshness?.oldest_waiting_age_ms)}
              />
              <MetricPill
                label="Heartbeat enabled"
                value={laneDRuntime?.env_heartbeat_enabled ? 'yes' : 'no'}
              />
              <MetricPill
                label="Latest tick"
                value={
                  laneDRuntime?.freshness?.latest_tick_at
                    ? formatDisplayStamp(null, laneDRuntime.freshness.latest_tick_at, undefined, { style: STAMP.full })
                    : '-'
                }
              />
              <MetricPill
                label="Tick status"
                value={laneDRuntime?.freshness?.latest_tick_status || '-'}
              />
              <MetricPill
                label="Tick duration"
                value={formatDurationMs(laneDRuntime?.freshness?.tick_duration_ms)}
              />
              <MetricPill
                label="Last success"
                value={
                  laneDRuntime?.freshness?.last_success_at
                    ? formatDisplayStamp(null, laneDRuntime.freshness.last_success_at, undefined, { style: STAMP.full })
                    : '-'
                }
              />
              <MetricPill
                label="Last error"
                value={
                  laneDRuntime?.freshness?.last_error_at
                    ? formatDisplayStamp(null, laneDRuntime.freshness.last_error_at, undefined, { style: STAMP.full })
                    : '-'
                }
              />
              <MetricPill
                label="Stuck gate leases"
                value={laneDRuntime?.freshness?.stuck_gate_leases ?? 0}
              />
            </div>
            <div className="grid grid-cols-2 gap-sara-3 xl:grid-cols-5">
              <StatTile
                label="Lane A rows"
                value={String(laneDRuntime?.coverage.lane_a_rows ?? 0)}
              />
              <StatTile
                label="Lane B complete"
                value={String(laneDRuntime?.coverage.lane_b_complete_rows ?? 0)}
              />
              <StatTile
                label="Lane D complete"
                value={String(laneDRuntime?.coverage.lane_d_complete_rows ?? 0)}
                tone="success"
              />
              <StatTile
                label="Lane D skipped"
                value={String(laneDRuntime?.coverage.lane_d_skipped_rows ?? 0)}
                tone="muted"
              />
              <StatTile
                label="Lane D unavailable"
                value={String(laneDRuntime?.coverage.lane_d_unavailable_rows ?? 0)}
                tone="danger"
              />
            </div>
            <div className="grid gap-sara-4 xl:grid-cols-2">
              <SummaryList
                title="Decision status"
                values={laneDMetrics?.decision_status || {}}
                onSelect={(key) =>
                  void loadLaneDMetricDrilldown({ metricType: 'decision_status', metricValue: key })
                }
              />
              <SummaryList
                title="Takeover status"
                values={laneDMetrics?.takeover_status || {}}
                onSelect={(key) =>
                  void loadLaneDMetricDrilldown({ metricType: 'takeover_status', metricValue: key })
                }
              />
            </div>
            <div className="grid gap-sara-4 xl:grid-cols-3">
              <SummaryList
                title="Final Hats"
                values={laneDMetrics?.final_hat || {}}
                onSelect={(key) =>
                  void loadLaneDMetricDrilldown({ metricType: 'final_hat', metricValue: key })
                }
              />
              <SummaryList
                title="Urgency bands"
                values={laneDMetrics?.urgency_band || {}}
                onSelect={(key) =>
                  void loadLaneDMetricDrilldown({ metricType: 'urgency_band', metricValue: key })
                }
              />
              <SummaryList
                title="Importance bands"
                values={laneDMetrics?.importance_band || {}}
                onSelect={(key) =>
                  void loadLaneDMetricDrilldown({ metricType: 'importance_band', metricValue: key })
                }
              />
            </div>
            <PanelCard
              className="mt-sara-6"
              as="h4"
              tone="inset"
              title="Recent production runs"
              description="Latest `email.gate` heartbeat claims for the production A/B/D chain."
              actions={
                <MetricPill
                  label="Runs shown"
                  value={laneDRuntime?.recent_pipeline_runs?.length ?? 0}
                />
              }
            >
              <div className="overflow-auto">
                <Table density="compact">
                  <TableHeader>
                    <TableRow>
                      <TableHead>Status</TableHead>
                      <TableHead>Object</TableHead>
                      <TableHead>Started</TableHead>
                      <TableHead>Finished</TableHead>
                      <TableHead>Error</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {(laneDRuntime?.recent_pipeline_runs || []).slice(0, 10).map((run, index) => (
                      <TableRow key={String(run.id || index)}>
                        <TableCell>{String(run.status || '-')}</TableCell>
                        <TableCell>
                          <code className={styles.code}>{String(run.object_id || '-')}</code>
                        </TableCell>
                        <TableCell>
                          {run.last_started_at
                            ? formatDisplayStamp(null, String(run.last_started_at), undefined, { style: STAMP.full })
                            : '-'}
                        </TableCell>
                        <TableCell>
                          {run.last_finished_at
                            ? formatDisplayStamp(null, String(run.last_finished_at), undefined, { style: STAMP.full })
                            : '-'}
                        </TableCell>
                        <TableCell>
                          {String(run.last_error_code || run.last_error_message || '-')}
                        </TableCell>
                      </TableRow>
                    ))}
                    {!laneDRuntime?.recent_pipeline_runs?.length ? (
                      <TableRow>
                        <TableCell colSpan={5}>No recent production runs recorded yet.</TableCell>
                      </TableRow>
                    ) : null}
                  </TableBody>
                </Table>
              </div>
            </PanelCard>
            {laneDMetricDrilldown ? (
              <PanelCard
                className="mt-sara-6"
                as="h4"
                tone="inset"
                title="Lane D metric drilldown"
                description={
                  <>
                    Showing emails for `{laneDMetricDrilldown.metric_type.replace(/_/g, ' ')}` = `
                    {laneDMetricDrilldown.metric_value}`.
                  </>
                }
                actions={
                  <>
                    <MetricPill label="Emails" value={laneDMetricDrilldown.total} />
                    <Button
                      variant="neutral"
                      size="sm"
                      onClick={() => setLaneDMetricDrilldown(null)}
                    >
                      Clear
                    </Button>
                  </>
                }
              >
                <Card flush>
                  {laneDMetricDrilldownLoading ? (
                    <LoadingRows />
                  ) : laneDMetricDrilldown.items.length === 0 ? (
                    <StateNotice kind="empty" message="No matching emails in the current scope." />
                  ) : (
                    <div className="overflow-auto">
                      <Table>
                        <TableHeader>
                          <TableRow>
                            <TableHead>Received</TableHead>
                            <TableHead>Subject</TableHead>
                            <TableHead>Sender</TableHead>
                            <TableHead>Lane A</TableHead>
                            <TableHead>Lane B</TableHead>
                            <TableHead>Lane D</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {laneDMetricDrilldown.items.map((item) => (
                            <TableRow
                              interactive
                              key={item.id}
                              onClick={() => {
                                setSelectedEmailId(item.id)
                                setLaneDMetricDrilldown(null)
                              }}
                            >
                              <TableCell>
                                {item.received_at
                                  ? formatDisplayStamp(null, item.received_at, undefined, { style: STAMP.full })
                                  : '-'}
                              </TableCell>
                              <TableCell>{formatEmailSubject(item.subject)}</TableCell>
                              <TableCell>{formatEmailSender(item.from_addr)}</TableCell>
                              <TableCell>{String(item.lane_a_decision || '-')}</TableCell>
                              <TableCell>{String(item.lane_b_route_decision || '-')}</TableCell>
                              <TableCell>
                                {String((item.lane_d as any)?.decision_status || 'missing')}
                              </TableCell>
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                    </div>
                  )}
                </Card>
              </PanelCard>
            ) : null}
          </PanelCard>

          <CanonicalInboundEmailSettingsNotice
            relationshipWindow={laneDSettingsResponse?.effective_settings.sent_reference_window}
            relationshipCountCap={laneDSettingsResponse?.effective_settings.relationship_count_cap}
            settingsLoaded={laneDSettingsResponse !== null}
            settingsLoading={laneDLoading}
          />

          <PanelCard size="lg" as="h3" icon="entity.email" title="Lane D Workspace">
            <div className={styles.workspace}>
              <PanelCard
                as="h4"
                tone="inset"
                title="Scoped emails"
                description="Lane D only works from current Lane A and Lane B state."
                actions={<MetricPill label="Loaded" value={String(laneDItems.length)} />}
              >
                <div className="space-y-sara-2">
                  {laneDLoading ? (
                    <LoadingRows />
                  ) : laneDItems.length === 0 ? (
                    <StateNotice
                      kind="empty"
                      message="No Lane D items yet. Replay Lane D for the active scope first."
                    />
                  ) : (
                    <Card flush>
                      {laneDItems.map((item) => (
                        <EmailRow
                          key={item.id}
                          subject={formatEmailSubject(item.subject)}
                          sender={formatEmailSender(item.from_addr)}
                          selected={selectedEmailId === item.id}
                          onSelect={() => setSelectedEmailId(item.id)}
                        >
                          <MetricPill label="Lane A" value={String(item.lane_a_decision || '-')} />
                          <MetricPill
                            label="Lane B"
                            value={String(item.lane_b_route_decision || '-')}
                          />
                          <MetricPill
                            label="Lane D"
                            value={String((item.lane_d as any)?.decision_status || 'missing')}
                          />
                        </EmailRow>
                      ))}
                    </Card>
                  )}
                </div>
              </PanelCard>

              <div className="space-y-sara-4">
                <PanelCard
                  as="h4"
                  title="Selected email decision"
                  description="Preview uses current Lane D settings without writing. Replay persists the result row."
                  actions={
                    <>
                      <Button
                        variant="neutral"
                        size="sm"
                        leadingIcon="action.run"
                        loading={laneDPreviewing}
                        onClick={previewLaneDSelected}
                        disabled={!selectedLaneDItem}
                      >
                        Preview Lane D
                      </Button>
                      <Button
                        variant="neutral"
                        size="sm"
                        leadingIcon="action.refresh"
                        loading={laneDReplaying}
                        onClick={replayLaneDSelected}
                        disabled={!selectedLaneDItem}
                      >
                        Replay Lane D
                      </Button>
                    </>
                  }
                >
                  {selectedLaneDItem ? (
                    <div className="mt-sara-4 space-y-sara-3">
                      <div>
                        <div className={styles.title}>
                          {formatEmailSubject(selectedLaneDItem.subject)}
                        </div>
                        <div className={cn(styles.secondary, 'mt-sara-1')}>
                          {formatEmailSender(selectedLaneDItem.from_addr)}
                        </div>
                      </div>
                      <div className="flex flex-wrap gap-sara-2">
                        <MetricPill
                          label="Lane A"
                          value={String(selectedLaneDItem.lane_a_decision || '-')}
                        />
                        <MetricPill
                          label="Lane B"
                          value={String(selectedLaneDItem.lane_b_route_decision || '-')}
                        />
                        <MetricPill
                          label="Persisted"
                          value={String((activeLaneDDetail as any)?.lane_d?.decision_status || '-')}
                        />
                      </div>
                    </div>
                  ) : (
                    <StateNotice kind="empty" message="Select one scoped email on the left." />
                  )}
                </PanelCard>

                <div className="grid gap-sara-4 xl:grid-cols-2">
                  <PanelCard as="h4" tone="inset" title="Persisted detail">
                    <div>
                      {laneDDetailLoading ? (
                        <LoadingRows />
                      ) : (
                        <RawJsonDetails
                          title="Persisted Lane D result"
                          value={activeLaneDDetail || { empty: true }}
                        />
                      )}
                    </div>
                  </PanelCard>
                  <PanelCard as="h4" tone="inset" title="Preview detail">
                    <div>
                      <RawJsonDetails
                        title="Lane D preview"
                        value={activeLaneDPreview || { empty: true }}
                      />
                    </div>
                  </PanelCard>
                </div>

                <PanelCard as="h4" title="Decision summary">
                  <div className="grid grid-cols-2 gap-sara-3">
                    <StatTile
                      label="Primary Hat"
                      value={String(activeLaneDResult?.metadata_json?.final_hat_name || '-')}
                    />
                    <StatTile
                      label="Urgency"
                      value={String(activeLaneDResult?.urgency_band || '-')}
                    />
                    <StatTile
                      label="Importance"
                      value={String(activeLaneDResult?.importance_band || '-')}
                    />
                    <StatTile
                      label="AI takeover"
                      value={String(activeLaneDResult?.takeover_status || '-')}
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-sara-3 xl:grid-cols-4">
                    <StatTile
                      label="Primary Hat score"
                      value={String(activeLaneDResult?.final_hat_score ?? '-')}
                      tone="muted"
                    />
                    <StatTile
                      label="Urgency score"
                      value={String(activeLaneDResult?.urgency_score ?? '-')}
                      tone="muted"
                    />
                    <StatTile
                      label="Importance score"
                      value={String(activeLaneDResult?.importance_score ?? '-')}
                      tone="muted"
                    />
                    <StatTile
                      label="Takeover confidence"
                      value={String(activeLaneDResult?.takeover_confidence ?? '-')}
                      tone="muted"
                    />
                    <StatTile
                      label="Decision status"
                      value={String(activeLaneDResult?.decision_status ?? '-')}
                      tone="muted"
                    />
                    <StatTile
                      label="Recommended agent"
                      value={String(activeLaneDResult?.recommended_agent_id ?? '-')}
                      tone="muted"
                    />
                    <StatTile
                      label="Lane A decision"
                      value={String(selectedLaneDItem?.lane_a_decision || '-')}
                      tone="muted"
                    />
                    <StatTile
                      label="Lane B route"
                      value={String(selectedLaneDItem?.lane_b_route_decision || '-')}
                      tone="muted"
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-sara-3 xl:grid-cols-4">
                    <StatTile
                      label="Sender known"
                      value={String(
                        activeLaneDResult?.relationship_signals_json?.sender_known ?? '-'
                      )}
                      tone="muted"
                    />
                    <StatTile
                      label="Prior outbound"
                      value={String(
                        activeLaneDResult?.relationship_signals_json?.prior_outbound_count ?? '-'
                      )}
                      tone="muted"
                    />
                    <StatTile
                      label="Reciprocal threads"
                      value={String(
                        activeLaneDResult?.relationship_signals_json?.reciprocal_thread_count ?? '-'
                      )}
                      tone="muted"
                    />
                    <StatTile
                      label="Current thread has outbound"
                      value={String(
                        activeLaneDResult?.relationship_signals_json
                          ?.current_thread_has_prior_outbound ?? '-'
                      )}
                      tone="muted"
                    />
                    <StatTile
                      label="Relationship score"
                      value={String(
                        activeLaneDResult?.relationship_signals_json?.relationship_score ?? '-'
                      )}
                      tone="muted"
                    />
                    <StatTile
                      label="Sampled sent count"
                      value={String(
                        activeLaneDResult?.relationship_signals_json?.sampled_sent_count ?? '-'
                      )}
                      tone="muted"
                    />
                    <StatTile
                      label="Last outbound"
                      value={String(
                        activeLaneDResult?.relationship_signals_json?.last_outbound_at ?? '-'
                      )}
                      tone="muted"
                    />
                    <StatTile
                      label="Config hash"
                      value={shortHash(activeLaneDResult?.config_hash)}
                      tone="muted"
                    />
                  </div>
                  <div className="grid gap-sara-4 xl:grid-cols-2">
                    <RawJsonDetails
                      title="Relationship signals"
                      value={activeLaneDResult?.relationship_signals_json || { empty: true }}
                    />
                    <RawJsonDetails
                      title="Decision trace"
                      value={activeLaneDResult?.decision_trace_json || { empty: true }}
                    />
                  </div>
                </PanelCard>
              </div>
            </div>
          </PanelCard>
        </TabsContent>
      </Tabs>

      <p className={cn(styles.meta, 'mt-sara-6')}>
        Legacy deterministic + AI triage is consolidated into this canonical Email Gate owner.
      </p>
    </div>
  )
}
