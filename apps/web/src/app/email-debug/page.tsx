'use client'

import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import DOMPurify from 'dompurify'
import { useTranslations } from 'next-intl'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Alert,
  Badge,
  Button,
  Card,
  Checkbox,
  CodeBlock,
  Combobox,
  Dialog,
  DialogContent,
  DialogFooter,
  EmptyState,
  Field,
  Input,
  PanelCard,
  SaraIcon,
  SearchField,
  SectionHeading,
  SegmentedControl,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Sheet,
  SheetContent,
  Skeleton,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  type ComboboxOption,
  type IconName,
} from '@/design-system'
import { useNarrowViewport } from '@/design-system/utilities'
import { assetsAPI } from '@/lib/api/assets'
import { getHats, type HatOption } from '@/lib/api/autonomy'
import {
  addContactToHat,
  createContact,
  findContactsByEmails,
  getHatContacts,
  getTenantId,
  type Contact,
} from '@/lib/api/contacts'
import {
  emailCorrespondenceLabel,
  emailCorrespondenceScopeLabel,
  emailDomainCorrespondenceLabel,
  emailImportanceLabel,
  emailEffectiveImportanceBand,
  emailEffectiveImportanceScore,
  emailIntentLabel,
  emailIntentScopeLabel,
  getEmailWorkspace,
  getEmailWorkspaceDetail,
  type EmailProcessingState,
  type EmailWorkspaceAttachment,
  type EmailWorkspaceDetail,
  type EmailWorkspaceMode,
  type EmailWorkspaceProcessing,
  type EmailWorkspaceResponse,
  type EmailWorkspaceRow,
  type EmailWorkspaceSortPreset,
  type EmailWorkspaceTimeframe,
} from '@/lib/api/email-gate-emails'
import { getSyncHealth, type SyncHealthResponse } from '@/lib/api/sync-health'
import { cn } from '@/lib/utils'
import { EmailIncomingOnly, EmailMessageKindLabel, EmailMessageSummary, getEmailMessageBodyText, getEmailMessageDisplayDate, getEmailMessageKind, formatEmailMessageTime } from '@/components/emails-v2/EmailMessageSummary'
import styles from './email-debug.module.css'
import {
  buildSkipReasonOptions,
  describeProcessing,
  PROCESSING_STATE_OPTIONS,
  summarizeProcessingMetrics,
  type ProcessingTone,
} from './processing-view'
import {
  summarizeSyncHealth,
  toDisplayRows,
  type SyncHealthDisplayRow,
  type SyncHealthTone,
} from './sync-health-view'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

type WorkspaceSortPreset = EmailWorkspaceSortPreset | 'relationship'
type BadgeTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger'

function toDateTime(value: unknown): string {
  if (!value || typeof value !== 'string') return 'n/a'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return formatDisplayStamp(null, date, undefined, { style: STAMP.full })
}

function toDateParts(value: unknown): { date: string; time: string } {
  if (!value || typeof value !== 'string') return { date: 'n/a', time: '' }
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return { date: String(value), time: '' }
  return {
    date: date.toDateString() === new Date().toDateString() ? '' : date.toLocaleDateString(undefined, {
      day: 'numeric', month: 'numeric',
      ...(date.getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' }),
    }),
    time: date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
  }
}

function toDateInputValue(value: Date): string {
  const year = value.getFullYear()
  const month = String(value.getMonth() + 1).padStart(2, '0')
  const day = String(value.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function shiftDate(value: Date, days: number): Date {
  const next = new Date(value)
  next.setDate(next.getDate() + days)
  return next
}

function safeStringify(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

function extractAddress(fromAddr: unknown): string {
  if (!fromAddr) return 'n/a'
  if (typeof fromAddr === 'string') return fromAddr
  if (Array.isArray(fromAddr) && fromAddr.length > 0) {
    const first = fromAddr[0]
    if (first && typeof first === 'object') {
      const email = (first as Record<string, unknown>).email
      const name = (first as Record<string, unknown>).name
      if (typeof name === 'string' && typeof email === 'string') return `${name} <${email}>`
      if (typeof email === 'string') return email
    }
    return safeStringify(first)
  }
  if (typeof fromAddr === 'object') {
    const obj = fromAddr as Record<string, unknown>
    const email = obj.email
    const name = obj.name
    if (typeof name === 'string' && typeof email === 'string') return `${name} <${email}>`
    if (typeof email === 'string') return email
  }
  return safeStringify(fromAddr)
}

function extractSenderParts(fromAddr: unknown): { name: string; email: string } {
  if (!fromAddr) return { name: 'n/a', email: '' }
  if (typeof fromAddr === 'string') return { name: fromAddr, email: '' }
  if (Array.isArray(fromAddr) && fromAddr.length > 0) {
    const first = fromAddr[0]
    if (first && typeof first === 'object') {
      const email = (first as Record<string, unknown>).email
      const name = (first as Record<string, unknown>).name
      return {
        name:
          typeof name === 'string' && name.trim()
            ? name
            : typeof email === 'string'
              ? email
              : 'n/a',
        email: typeof email === 'string' ? email : '',
      }
    }
    return { name: safeStringify(first), email: '' }
  }
  if (typeof fromAddr === 'object') {
    const obj = fromAddr as Record<string, unknown>
    const email = obj.email
    const name = obj.name
    return {
      name:
        typeof name === 'string' && name.trim() ? name : typeof email === 'string' ? email : 'n/a',
      email: typeof email === 'string' ? email : '',
    }
  }
  return { name: safeStringify(fromAddr), email: '' }
}

function formatNumber(value: unknown, digits = 2): string {
  if (typeof value !== 'number' || Number.isNaN(value)) return 'n/a'
  return value.toFixed(digits)
}

function bandTone(value: unknown): BadgeTone {
  return value === 'high' ? 'info' : 'neutral'
}

function decisionTone(value: unknown): BadgeTone {
  if (value === 'keep_high' || value === 'keep_normal' || value === 'keep_low') return 'success'
  if (value === 'quarantine' || value === 'review_fallback') return 'warning'
  if (value === 'drop') return 'danger'
  return 'neutral'
}

function routeTone(value: unknown): BadgeTone {
  if (value === 'priority') return 'info'
  if (value === 'suppress') return 'danger'
  return 'neutral'
}

/** A stored machine value as a small chip; its colour only repeats what the word says. */
function ValueBadge({ tone, children }: { tone: BadgeTone; children: ReactNode }) {
  return (
    <Badge size="xs" tone={tone} icon={false}>
      {children}
    </Badge>
  )
}

type SortField =
  | 'received_at'
  | 'processing_state'
  | 'lane_a_decision'
  | 'lane_a_trust'
  | 'lane_a_relevance'
  | 'lane_b_route'
  | 'lane_b_semantic'
  | 'lane_b_hat'
  | 'lane_d_hat'
  | 'lane_d_urgency'
  | 'lane_d_importance'
  | 'lane_d_relationship'
  | 'lane_d_takeover'
  | 'intent'

type EmailTableHeaderKey =
  | 'received'
  | 'from'
  | 'subjectSnippet'
  | 'provider'
  | 'processing'
  | 'spam'
  | 'laneA'
  | 'laneB'
  | 'laneDHat'
  | 'laneDUrgency'
  | 'laneDImportance'
  | 'laneDRelationship'
  | 'laneDTakeover'
  | 'intent'

const EMAIL_TABLE_HEADERS: ReadonlyArray<{
  key: EmailTableHeaderKey
  field: SortField | null
  label: string
}> = [
  { key: 'received', field: 'received_at', label: 'Received' },
  { key: 'from', field: null, label: 'From' },
  { key: 'subjectSnippet', field: null, label: 'Subject & Snippet' },
  { key: 'provider', field: null, label: 'Provider' },
  { key: 'processing', field: 'processing_state', label: 'Processing' },
  { key: 'spam', field: null, label: 'Spam' },
  { key: 'laneA', field: 'lane_a_decision', label: 'Eingangsprüfung' },
  { key: 'laneB', field: 'lane_b_semantic', label: 'Thema' },
  { key: 'laneDHat', field: 'lane_d_hat', label: 'Zuständigkeit' },
  { key: 'laneDUrgency', field: 'lane_d_urgency', label: 'Dringlichkeit' },
  { key: 'laneDImportance', field: 'lane_d_importance', label: 'Wichtigkeit' },
  { key: 'intent', field: 'intent', label: 'Absicht' },
  { key: 'laneDRelationship', field: 'lane_d_relationship', label: 'Korrespondenz' },
  { key: 'laneDTakeover', field: 'lane_d_takeover', label: 'Übernahme-Vorschlag' },
]

/** Sorts the states an operator most wants to see to the top of the Processing column. */
function processingStateRank(value: unknown): number {
  const map: Record<string, number> = {
    skipped: 5,
    failed: 4,
    pending: 3,
    processing: 2,
    completed: 1,
  }
  return typeof value === 'string' ? (map[value] ?? 0) : 0
}

function laneADecisionRank(value: unknown): number {
  const map: Record<string, number> = {
    keep_high: 6,
    keep_normal: 5,
    keep_low: 4,
    review_fallback: 3,
    quarantine: 2,
    drop: 1,
  }
  return typeof value === 'string' ? (map[value] ?? 0) : 0
}

function laneBRouteRank(value: unknown): number {
  const map: Record<string, number> = {
    priority: 5,
    normal: 4,
    hold: 3,
    manual_review: 2,
    suppress: 1,
  }
  return typeof value === 'string' ? (map[value] ?? 0) : 0
}

function bandRank(value: unknown): number {
  const map: Record<string, number> = { high: 3, normal: 2, low: 1 }
  return typeof value === 'string' ? (map[value] ?? 0) : 0
}

function takeoverRank(value: unknown): number {
  const map: Record<string, number> = { suggested: 4, deferred: 3, none: 2, unavailable: 1 }
  return typeof value === 'string' ? (map[value] ?? 0) : 0
}

function numberOrDefault(value: unknown, fallback = -1): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function getSortValue(row: EmailWorkspaceRow, field: SortField): number | string {
  switch (field) {
    case 'intent':
      return emailIntentLabel(row).toLocaleLowerCase('de-AT')
    case 'received_at':
      return new Date(String(row.received_at || row.ingested_at || 0)).getTime() || 0
    case 'processing_state':
      return processingStateRank(row.processing?.state)
    case 'lane_a_decision':
      return laneADecisionRank(row.lane_a?.gate_decision)
    case 'lane_a_trust':
      return numberOrDefault(row.lane_a?.trust_score)
    case 'lane_a_relevance':
      return numberOrDefault(row.lane_a?.relevance_hint_score)
    case 'lane_b_route':
      return laneBRouteRank(row.lane_b?.route_decision)
    case 'lane_b_semantic':
      return numberOrDefault(row.lane_b?.semantic_relevance_score)
    case 'lane_b_hat':
      return numberOrDefault(row.lane_b?.best_hat_score)
    case 'lane_d_hat':
      return numberOrDefault(row.lane_d?.final_hat_score)
    case 'lane_d_urgency':
      return numberOrDefault(row.lane_d?.urgency_score, bandRank(row.lane_d?.urgency_band))
    case 'lane_d_importance':
      return numberOrDefault(
        emailEffectiveImportanceScore(row),
        bandRank(emailEffectiveImportanceBand(row))
      )
    case 'lane_d_relationship':
      return numberOrDefault(row.lane_d?.relationship_score)
    case 'lane_d_takeover':
      return numberOrDefault(
        row.lane_d?.takeover_confidence,
        takeoverRank(row.lane_d?.takeover_status)
      )
    default:
      return String(row.subject || '').toLowerCase()
  }
}

function nextSortState(
  currentField: SortField | null,
  currentDirection: 'asc' | 'desc',
  clickedField: SortField
): { field: SortField | null; direction: 'asc' | 'desc' } {
  if (currentField !== clickedField) {
    return { field: clickedField, direction: 'desc' }
  }
  if (currentDirection === 'desc') return { field: clickedField, direction: 'asc' }
  return { field: null, direction: 'desc' }
}

function parseSortPreset(value: string | null): WorkspaceSortPreset {
  if (
    value === 'all' ||
    value === 'combined' ||
    value === 'urgency' ||
    value === 'importance' ||
    value === 'received' ||
    value === 'relationship'
  ) {
    return value
  }
  return 'all'
}

function getPresetSortValue(row: EmailWorkspaceRow, preset: WorkspaceSortPreset): number {
  switch (preset) {
    case 'combined':
      return (
        numberOrDefault(
          emailEffectiveImportanceScore(row),
          bandRank(emailEffectiveImportanceBand(row))
        ) *
          100 +
        numberOrDefault(row.lane_d?.urgency_score, bandRank(row.lane_d?.urgency_band))
      )
    case 'urgency':
      return numberOrDefault(row.lane_d?.urgency_score, bandRank(row.lane_d?.urgency_band))
    case 'importance':
      return numberOrDefault(
        emailEffectiveImportanceScore(row),
        bandRank(emailEffectiveImportanceBand(row))
      )
    case 'relationship':
      return numberOrDefault(row.lane_d?.relationship_score)
    case 'received':
      return new Date(String(row.received_at || row.ingested_at || 0)).getTime() || 0
    case 'all':
    default:
      return (
        numberOrDefault(row.lane_d?.relationship_score) * 10000 +
        numberOrDefault(
          emailEffectiveImportanceScore(row),
          bandRank(emailEffectiveImportanceBand(row))
        ) *
          100 +
        numberOrDefault(row.lane_d?.urgency_score, bandRank(row.lane_d?.urgency_band))
      )
  }
}

function sortRowsByPreset(
  rows: EmailWorkspaceRow[],
  preset: WorkspaceSortPreset
): EmailWorkspaceRow[] {
  return [...rows].sort((left, right) => {
    const diff = getPresetSortValue(right, preset) - getPresetSortValue(left, preset)
    if (diff !== 0) return diff
    return getPresetSortValue(right, 'received') - getPresetSortValue(left, 'received')
  })
}

function SummaryBlock({ label, value }: { label: string; value: ReactNode }) {
  return (
    <Card size="sm" className={styles.fact}>
      <div className={styles.factLabel}>{label}</div>
      <div className={styles.factValue}>{value}</div>
    </Card>
  )
}

/** Filter values use '' for "no filter"; a canonical select item needs a word, so 'all' stands for it here. */
function FilterSelect({
  label,
  value,
  options,
  onChange,
}: {
  label: string
  value: string
  options: readonly { value: string; label: string }[]
  onChange: (value: string) => void
}) {
  return (
    <div className={styles.filterField}>
      <span className={styles.factLabel}>{label}</span>
      <Select
        value={value || 'all'}
        onValueChange={(next) => onChange(next === 'all' ? '' : next)}
      >
        <SelectTrigger size="sm" fill aria-label={label}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {options.map((option) => (
            <SelectItem key={option.value || 'all'} value={option.value || 'all'}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  )
}

const BAND_OPTIONS = [
  { value: '', label: 'All' },
  { value: 'high', label: 'High' },
  { value: 'normal', label: 'Normal' },
  { value: 'low', label: 'Low' },
] as const

const TAKEOVER_OPTIONS = [
  { value: '', label: 'All' },
  { value: 'suggested', label: 'Suggested' },
  { value: 'deferred', label: 'Deferred' },
  { value: 'none', label: 'None' },
  { value: 'unavailable', label: 'Unavailable' },
] as const

function sanitizeEmailHtml(html: string): string {
  return DOMPurify.sanitize(html, {
    ALLOWED_TAGS: [
      'a',
      'article',
      'b',
      'blockquote',
      'br',
      'code',
      'div',
      'em',
      'h1',
      'h2',
      'h3',
      'h4',
      'h5',
      'h6',
      'hr',
      'img',
      'li',
      'ol',
      'p',
      'pre',
      'section',
      'small',
      'span',
      'strong',
      'table',
      'tbody',
      'td',
      'th',
      'thead',
      'tr',
      'u',
      'ul',
    ],
    ALLOWED_ATTR: [
      'align',
      'alt',
      'class',
      'colspan',
      'href',
      'rel',
      'rowspan',
      'src',
      'style',
      'target',
      'title',
      'width',
    ],
    ALLOW_DATA_ATTR: true,
  })
}

function normalizeCid(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim().replace(/^cid:/i, '').replace(/[<>]/g, '').trim().toLowerCase()
  return normalized || null
}

function toRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function getAttachmentFallbackUrl(attachment: EmailWorkspaceAttachment): string | null {
  const fetchHint = toRecord(attachment.fetch_hint)
  const raw = toRecord(attachment.raw)
  const base64Value =
    (typeof fetchHint.content_base64 === 'string' && fetchHint.content_base64.trim()) ||
    (typeof fetchHint.base64 === 'string' && fetchHint.base64.trim()) ||
    (typeof fetchHint.encoded_content === 'string' && fetchHint.encoded_content.trim()) ||
    (typeof raw.content_base64 === 'string' && raw.content_base64.trim()) ||
    (typeof raw.base64 === 'string' && raw.base64.trim()) ||
    (typeof raw.encoded_content === 'string' && raw.encoded_content.trim()) ||
    null

  if (!base64Value) return null
  const mime = attachment.mime_type || 'application/octet-stream'
  return `data:${mime};base64,${base64Value}`
}

function rewriteInlineCidSources(html: string, cidToUrlMap: Record<string, string>): string {
  if (!html.trim()) return html
  const parser = new DOMParser()
  const document = parser.parseFromString(html, 'text/html')

  document.querySelectorAll<HTMLElement>('[src]').forEach((node) => {
    const src = node.getAttribute('src')
    const cid = normalizeCid(src)
    if (!cid) return
    const resolvedUrl = cidToUrlMap[cid]
    if (resolvedUrl) {
      node.setAttribute('src', resolvedUrl)
      node.setAttribute('loading', 'lazy')
      return
    }

    if (node.tagName.toLowerCase() === 'img') {
      const placeholder = document.createElement('div')
      placeholder.textContent = node.getAttribute('alt') || 'Inline image unavailable'
      placeholder.setAttribute(
        'class',
        'rounded-sara-md border border-sara-color-border bg-sara-color-bg-surface-subtle px-4 py-3 text-sm text-sara-color-text-secondary'
      )
      node.replaceWith(placeholder)
      return
    }

    node.removeAttribute('src')
  })

  return document.body.innerHTML
}

function getRecipientList(value: unknown): Array<{ name: string; email: string }> {
  if (!Array.isArray(value)) return []
  return value
    .map((item) => {
      if (!item || typeof item !== 'object') return null
      const record = item as Record<string, unknown>
      const email = typeof record.email === 'string' ? record.email : ''
      const name = typeof record.name === 'string' ? record.name : ''
      if (!email && !name) return null
      return { name: name || email || 'n/a', email }
    })
    .filter((item): item is { name: string; email: string } => Boolean(item))
}

function formatRecipientList(value: unknown): string {
  const recipients = getRecipientList(value)
  if (recipients.length === 0) return 'n/a'
  return recipients
    .map((recipient) =>
      recipient.email && recipient.email !== recipient.name
        ? `${recipient.name} <${recipient.email}>`
        : recipient.name
    )
    .join(', ')
}

function normalizeEmailValue(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase()
  return normalized || null
}

function deriveContactName(
  name: string | null | undefined,
  email: string
): { firstName: string; lastName: string } {
  const source = (name || '').trim() || email.split('@')[0] || 'Unknown'
  const cleaned = source
    .replace(/[._-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const parts = cleaned.split(' ').filter(Boolean)
  if (parts.length === 0) {
    return { firstName: 'Unknown', lastName: 'Contact' }
  }
  if (parts.length === 1) {
    return { firstName: parts[0], lastName: 'Contact' }
  }
  return {
    firstName: parts[0],
    lastName: parts.slice(1).join(' '),
  }
}

function getRecipientDisplayName(name: string | null | undefined, email: string): string {
  const trimmed = (name || '').trim()
  if (trimmed) return trimmed
  const localPart = email.split('@')[0] || 'Unknown'
  return (
    localPart
      .replace(/[._-]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim() || email
  )
}

function getEmailContactCandidates(
  detail: EmailWorkspaceDetail | null,
  fallbackRow: EmailWorkspaceRow | null
) {
  const accountEmail = normalizeEmailValue(
    typeof detail?.account_email === 'string'
      ? detail.account_email
      : typeof fallbackRow?.account_email === 'string'
        ? String(fallbackRow.account_email)
        : null
  )
  const seen = new Set<string>()
  const candidates: Array<{
    key: string
    source: 'from' | 'cc'
    email: string
    displayName: string
    firstName: string
    lastName: string
  }> = []

  const sender = extractSenderParts(detail?.from_addr ?? fallbackRow?.from_addr)
  const senderEmail = normalizeEmailValue(sender.email)
  if (senderEmail && senderEmail !== accountEmail) {
    const senderName = deriveContactName(sender.name, senderEmail)
    seen.add(senderEmail)
    candidates.push({
      key: `from:${senderEmail}`,
      source: 'from',
      email: senderEmail,
      displayName: getRecipientDisplayName(sender.name, senderEmail),
      firstName: senderName.firstName,
      lastName: senderName.lastName,
    })
  }

  for (const recipient of getRecipientList(detail?.cc_addrs)) {
    const email = normalizeEmailValue(recipient.email)
    if (!email || email === accountEmail || seen.has(email)) continue
    const contactName = deriveContactName(recipient.name, email)
    seen.add(email)
    candidates.push({
      key: `cc:${email}`,
      source: 'cc',
      email,
      displayName: getRecipientDisplayName(recipient.name, email),
      firstName: contactName.firstName,
      lastName: contactName.lastName,
    })
  }

  return candidates
}

function getContactEmails(contact: Contact): string[] {
  const values = new Set<string>()
  const primary = normalizeEmailValue(contact.contacts?.email)
  if (primary) values.add(primary)

  const extras = Array.isArray(contact.contacts?.emails) ? contact.contacts?.emails : []
  for (const item of extras) {
    const row = toRecord(item)
    const email =
      normalizeEmailValue(typeof item === 'string' ? item : null) ||
      normalizeEmailValue(typeof row.value === 'string' ? row.value : null) ||
      normalizeEmailValue(typeof row.email === 'string' ? row.email : null) ||
      normalizeEmailValue(typeof row.address === 'string' ? row.address : null) ||
      normalizeEmailValue(typeof row.raw === 'string' ? row.raw : null)
    if (email) values.add(email)
  }

  return [...values]
}

type ContactActionState = 'create' | 'assign' | 'exists' | 'create_and_assign'

function formatFileSize(value: number | null): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 'n/a'
  const units = ['B', 'KB', 'MB', 'GB']
  let size = value
  let index = 0
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024
    index += 1
  }
  return `${size >= 10 || index === 0 ? size.toFixed(0) : size.toFixed(1)} ${units[index]}`
}

function getAttachmentIcon(mimeType: string | null): IconName {
  const mime = mimeType || ''
  if (mime.startsWith('image/')) return 'entity.image'
  if (mime.includes('sheet') || mime.includes('excel') || mime.includes('csv')) {
    return 'entity.spreadsheet'
  }
  if (mime.includes('zip') || mime.includes('archive') || mime.includes('compressed')) {
    return 'entity.archiveFile'
  }
  return 'entity.file'
}

function AttachmentCard({
  attachment,
  downloading,
  canOpen,
  primaryLabel,
  statusLabel,
  onOpen,
}: {
  attachment: EmailWorkspaceAttachment
  downloading: boolean
  canOpen: boolean
  primaryLabel: string
  statusLabel: string
  onOpen: (attachment: EmailWorkspaceAttachment) => void
}) {
  return (
    <PanelCard
      as="h4"
      icon={getAttachmentIcon(attachment.mime_type)}
      title={attachment.filename || 'Unnamed attachment'}
      description={`${attachment.mime_type || 'unknown type'} · ${formatFileSize(attachment.size_bytes)}`}
      actions={
        <>
          <Button
            variant="neutral"
            size="sm"
            leadingIcon="action.show"
            onClick={() => onOpen(attachment)}
            disabled={!canOpen}
            loading={downloading}
          >
            {primaryLabel}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            leadingIcon="action.download"
            onClick={() => onOpen(attachment)}
            disabled={!canOpen || downloading}
          >
            Download
          </Button>
        </>
      }
    >
      <div className={styles.row}>
        <ValueBadge tone="neutral">{statusLabel}</ValueBadge>
        {attachment.is_inline ? <ValueBadge tone="info">Inline image</ValueBadge> : null}
      </div>
    </PanelCard>
  )
}

const PROCESSING_TONE: Record<ProcessingTone, BadgeTone> = {
  skipped: 'warning',
  failed: 'danger',
  pending: 'info',
  complete: 'success',
  unknown: 'neutral',
}

/**
 * — the enrich outcome of a message, always shown, never inferred from silence.
 * A skipped message reads "Skipped · Bulk band"; a legacy skip reads "Skipped · Reason not
 * recorded" rather than looking identical to an enriched one.
 */
function ProcessingBadge({
  processing,
  className,
}: {
  processing: EmailWorkspaceProcessing | null | undefined
  className?: string
}) {
  const described = describeProcessing(processing)
  return (
    <span className={cn(styles.row, className)}>
      <Badge
        size="xs"
        tone={PROCESSING_TONE[described.tone]}
        title={processing?.skip_reason_detail || undefined}
      >
        {described.label}
      </Badge>
      {described.detail ? <span className={styles.meta}>{described.detail}</span> : null}
    </span>
  )
}

const SYNC_TONE: Record<SyncHealthTone, BadgeTone> = {
  critical: 'danger',
  warning: 'warning',
  info: 'info',
  neutral: 'neutral',
  healthy: 'success',
}

function SyncHealthRow({ row }: { row: SyncHealthDisplayRow }) {
  return (
    <Card size="sm" className={styles.syncRow}>
      <span className={styles.dot} data-tone={SYNC_TONE[row.tone]} aria-hidden />
      <span className={styles.strong}>
        {row.providerLabel} · {row.product}
      </span>
      <span className={styles.meta}>{row.accountName}</span>
      <Badge size="xs" tone={SYNC_TONE[row.tone]}>
        {row.stateLabel}
      </Badge>
      {/*: counts, not a percentage, whenever the provider gave no expected total. */}
      <span className={styles.meta}>{row.progress.label}</span>
      {row.progress.mode === 'percent' && row.progress.percent !== null ? (
        <span className={styles.meta}>{row.progress.percent}%</span>
      ) : null}
      {row.finishedAt ? (
        <span className={styles.meta}>{toDateTime(row.finishedAt)}</span>
      ) : row.startedAt ? (
        <span className={styles.meta}>started {toDateTime(row.startedAt)}</span>
      ) : null}
      {row.errorCount !== null && row.errorCount > 0 ? (
        <span className={styles.dangerText}>{row.errorCount} item errors</span>
      ) : null}
      {row.errorMessage ? (
        <span className={cn(styles.dangerText, styles.fullLine)}>{row.errorMessage}</span>
      ) : null}
      {row.errorSamples.length > 1 ? (
        <span className={cn(styles.dangerText, styles.fullLine)}>
          {row.errorSamples.slice(1).join(' · ')}
        </span>
      ) : null}
    </Card>
  )
}

/**
 * (residual) — a compact, always-present statement about whether mail is actually
 * arriving. Collapsed it is one sentence; expanded it lists every account and product with the
 * verbatim error the run recorded.
 */
function SyncHealthStrip({
  health,
  loading,
  error,
  open,
  onToggle,
}: {
  health: SyncHealthResponse | null
  loading: boolean
  error: string | null
  open: boolean
  onToggle: () => void
}) {
  const rows = useMemo(() => toDisplayRows(health), [health])
  const summary = useMemo(() => summarizeSyncHealth(rows), [rows])
  const tone: SyncHealthTone = error ? 'critical' : summary.tone

  return (
    <section className={styles.sync} data-tone={SYNC_TONE[tone]}>
      <div className={styles.syncHead}>
        <span className={styles.dot} data-tone={SYNC_TONE[tone]} aria-hidden />
        <span className={styles.factLabel}>Sync</span>
        {loading && !health && !error ? (
          <span className={styles.syncText} role="status" aria-label="Checking sync health">
            <Skeleton size="xs" />
          </span>
        ) : (
          <span className={styles.syncText}>
            {error ? `Sync health unavailable: ${error}` : summary.headline}
          </span>
        )}
        {rows.length > 0 ? (
          <Button
            variant="ghost"
            size="xs"
            trailingIcon={open ? 'navigation.chevronUp' : 'action.expand'}
            onClick={onToggle}
            aria-expanded={open}
          >
            {open ? 'Hide details' : `Details (${rows.length})`}
          </Button>
        ) : null}
      </div>
      {open && rows.length > 0 ? (
        <div className={styles.syncRows}>
          {rows.map((row) => (
            <SyncHealthRow key={row.key} row={row} />
          ))}
        </div>
      ) : null}
    </section>
  )
}

/** One stored lane as it is, for checking why a mail landed where it did. */
function EvidenceBlock({ title, hint, value }: { title: string; hint?: string; value: unknown }) {
  return (
    <div className={styles.evidenceBlock}>
      <h4 className={styles.evidenceTitle}>{title}</h4>
      {hint ? <p className={styles.meta}>{hint}</p> : null}
      <CodeBlock label={title} wrap>
        {safeStringify(value)}
      </CodeBlock>
    </div>
  )
}

function FeedCard({ row }: { row: EmailWorkspaceRow }) {
  return (
    <PanelCard
      size="lg"
      title={row.subject || '(no subject)'}
      description={
        <>
          {extractAddress(row.from_addr)} · {formatEmailMessageTime(getEmailMessageDisplayDate(row))} ·{' '}
          {String(row.source_provider || 'n/a')}{' '}
          {row.account_email ? `· ${String(row.account_email)}` : ''}
        </>
      }
      actions={
        <>
          <EmailMessageKindLabel mail={row} />
          <EmailIncomingOnly mail={row}>
            <ProcessingBadge processing={row.processing} />
            {(row.reason_chips || [])
              .filter((chip) => !chip.startsWith('skipped:') && chip !== 'enrich failed')
              .map((chip) => (
                <ValueBadge key={chip} tone="success">
                  {chip}
                </ValueBadge>
              ))}
          </EmailIncomingOnly>
        </>
      }
    >
        <EmailIncomingOnly mail={row} fallback={<p className={styles.text}>{row.snippet || 'Kein Vorschautext vorhanden.'}</p>}>
          <div className={styles.facts}>
            <SummaryBlock label="Primary Hat" value={row.lane_d?.final_hat_name || 'n/a'} />
            <SummaryBlock
              label="Urgency"
              value={
                <ValueBadge tone={bandTone(row.lane_d?.urgency_band)}>
                  {row.lane_d?.urgency_band || 'n/a'}
                </ValueBadge>
              }
            />
            <SummaryBlock
              label="Importance"
              value={
                <ValueBadge tone={bandTone(emailEffectiveImportanceBand(row))}>
                  {emailImportanceLabel(row)}
                </ValueBadge>
              }
            />
            <SummaryBlock
              label="AI takeover"
              value={
                <ValueBadge tone={routeTone(row.lane_d?.takeover_status)}>
                  {row.lane_d?.takeover_status || 'n/a'}
                </ValueBadge>
              }
            />
            <SummaryBlock
              label="Eingangsprüfung"
              value={
                <span className={styles.row}>
                  <ValueBadge tone={decisionTone(row.lane_a?.gate_decision)}>
                    {row.lane_a?.gate_decision || 'n/a'}
                  </ValueBadge>
                  {row.lane_a?.bulk_band === 'bulk' && <ValueBadge tone="neutral">bulk</ValueBadge>}
                </span>
              }
            />
            <SummaryBlock
              label="Thema"
              value={
                <ValueBadge tone={routeTone(row.lane_b?.route_decision)}>
                  {row.lane_b?.route_decision || 'n/a'}
                </ValueBadge>
              }
            />
            <SummaryBlock label="Absicht" value={emailIntentLabel(row)} />
            <SummaryBlock label="Urteilsumfang" value={emailIntentScopeLabel(row)} />
            <SummaryBlock label="Absender" value={emailCorrespondenceLabel(row)} />
            <SummaryBlock label="Korrespondenz-Zeitraum" value={emailCorrespondenceScopeLabel(row)} />
            {emailDomainCorrespondenceLabel(row) ? (
              <SummaryBlock label="Domain" value={emailDomainCorrespondenceLabel(row)} />
            ) : null}
            <SummaryBlock label="Relationship" value={formatNumber(row.lane_d?.relationship_score)} />
            <SummaryBlock label="Known sender" value={String(row.lane_d?.sender_known ?? 'n/a')} />
            <SummaryBlock label="Urgency score" value={formatNumber(row.lane_d?.urgency_score)} />
            <SummaryBlock
              label="Importance score"
              value={formatNumber(emailEffectiveImportanceScore(row))}
            />
            <SummaryBlock
              label="Reciprocal threads"
              value={String(row.lane_d?.reciprocal_thread_count ?? 'n/a')}
            />
          </div>

          <Accordion type="single" collapsible variant="plain">
            <AccordionItem value="why">
              <AccordionTrigger>Why this is here</AccordionTrigger>
              <AccordionContent contentClassName={styles.evidence}>
                <EvidenceBlock
                  title="Processing"
                  hint="Whether the enrich step ran, and what it decided."
                  value={row.processing}
                />
                <EvidenceBlock
                  title="Eingangsprüfung"
                  hint="Gate, trust, extraction, and deterministic relevance."
                  value={row.lane_a}
                />
                <EvidenceBlock
                  title="Thema"
                  hint="Semantic route, Hat fit, and cluster context."
                  value={row.lane_b}
                />
                <EvidenceBlock
                  title="Wichtigkeit"
                  hint="Final recommendation, relationship evidence, and takeover suggestion."
                  value={row.lane_d}
                />
              </AccordionContent>
            </AccordionItem>
          </Accordion>
        </EmailIncomingOnly>
    </PanelCard>
  )
}

function TableView({
  rows,
  onRowSelect,
}: {
  rows: EmailWorkspaceRow[]
  onRowSelect: (row: EmailWorkspaceRow) => void
}) {
  const [sortField, setSortField] = useState<SortField | null>(null)
  const [sortDirection, setSortDirection] = useState<'asc' | 'desc'>('desc')

  const sortedRows = useMemo(() => {
    return [...rows].sort((left, right) => {
      if (!sortField) {
        return 0
      }
      const direction = sortDirection === 'asc' ? 1 : -1
      const a = getSortValue(left, sortField)
      const b = getSortValue(right, sortField)
      if (typeof a === 'number' && typeof b === 'number') return (a - b) * direction
      return String(a).localeCompare(String(b)) * direction
    })
  }, [rows, sortField, sortDirection])

  const toggleSort = (field: SortField) => {
    const next = nextSortState(sortField, sortDirection, field)
    setSortField(next.field)
    setSortDirection(next.direction)
  }

  return (
    <div className={styles.tableView} role="tabpanel" aria-label="Table" tabIndex={0}>
      <p className={cn(styles.meta, styles.tableNote)}>
        Sortierung innerhalb der aktuellen Seite.
      </p>
      <div className={styles.tableStage}>
        <Table stickyHeader>
          <TableHeader>
            <TableRow>
              {EMAIL_TABLE_HEADERS.map(({ key, field, label }) => (
                <TableHead
                  key={key}
                  onSort={field ? () => toggleSort(field as SortField) : undefined}
                  sortDirection={
                    field && sortField === (field as SortField)
                      ? sortDirection === 'asc'
                        ? 'ascending'
                        : 'descending'
                      : undefined
                  }
                >
                  {label}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {sortedRows.map((row) => (
              <TableRow
                key={row.id}
                interactive
                onClick={() => onRowSelect(row)}
              >
                <TableCell>
                  {(() => {
                    const messageDate = getEmailMessageDisplayDate(row)
                    const received = messageDate ? toDateParts(messageDate) : { date: 'Kein Datum', time: '' }
                    return (
                      <>
                        <div>{received.date}</div>
                        {received.time ? <div>{received.time}</div> : null}
                      </>
                    )
                  })()}
                </TableCell>
                <TableCell className={styles.narrowCell}>
                  {(() => {
                    const sender = extractSenderParts(row.from_addr)
                    return (
                      <>
                        <div className={styles.strong}>{sender.name}</div>
                        {sender.email ? (
                          <div className={styles.meta}>{sender.email}</div>
                        ) : null}
                      </>
                    )
                  })()}
                </TableCell>
                <TableCell>
                  <div className={styles.subjectBox}>
                    <div className={styles.strong}>{row.subject || '(no subject)'}</div>
                    <div><EmailMessageKindLabel mail={row} /></div>
                    <div className={styles.meta}>
                      {row.snippet || 'n/a'}
                    </div>
                  </div>
                </TableCell>
                <TableCell className={styles.narrowCell}>
                  <div>{String(row.source_provider || 'n/a')}</div>
                  <div className={styles.meta}>{String(row.account_email || 'n/a')}</div>
                </TableCell>
                <TableCell className={styles.narrowCell}>
                  <EmailIncomingOnly mail={row} fallback="—">
                    <ProcessingBadge processing={row.processing} className={styles.column} />
                  </EmailIncomingOnly>
                </TableCell>
                <TableCell>
                  <EmailIncomingOnly mail={row} fallback="—">
                    <div>{String(row.spam_state || 'n/a')}</div>
                    <div className={styles.meta}>
                      {String(row.rspamd_action || 'n/a')} / {String(row.rspamd_score ?? 'n/a')}
                    </div>
                  </EmailIncomingOnly>
                </TableCell>
                <TableCell className={styles.narrowCell}>
                  <EmailIncomingOnly mail={row} fallback="—">
                    <ValueBadge tone={decisionTone(row.lane_a?.gate_decision)}>
                      {row.lane_a?.gate_decision || 'n/a'}
                    </ValueBadge>
                    {row.lane_a?.bulk_band === 'bulk' && (
                      <ValueBadge tone="neutral">bulk</ValueBadge>
                    )}
                    <div className={styles.meta}>
                      trust: {formatNumber(row.lane_a?.trust_score, 0)}
                    </div>
                    <div className={styles.meta}>
                      relevance: {formatNumber(row.lane_a?.relevance_hint_score, 0)}
                    </div>
                    <div className={styles.meta}>
                      lang: {String(row.lane_a?.language || 'n/a')}
                    </div>
                  </EmailIncomingOnly>
                </TableCell>
                <TableCell className={styles.narrowCell}>
                  <EmailIncomingOnly mail={row} fallback="—">
                    <ValueBadge tone={routeTone(row.lane_b?.route_decision)}>
                      {row.lane_b?.route_decision || 'n/a'}
                    </ValueBadge>
                    <div className={styles.meta}>
                      semantic: {formatNumber(row.lane_b?.semantic_relevance_score)}
                    </div>
                    <div className={styles.meta}>
                      best hat: {row.lane_b?.best_hat_name || 'n/a'}
                    </div>
                    <div className={styles.meta}>
                      tags: {String(row.lane_b?.semantic_tags_count ?? 'n/a')}
                    </div>
                  </EmailIncomingOnly>
                </TableCell>
                <TableCell className={styles.narrowCell}>
                  <EmailIncomingOnly mail={row} fallback="—">
                    <div>{row.lane_d?.final_hat_name || 'n/a'}</div>
                    <div className={styles.meta}>
                      score: {formatNumber(row.lane_d?.final_hat_score, 4)}
                    </div>
                  </EmailIncomingOnly>
                </TableCell>
                <TableCell>
                  <EmailIncomingOnly mail={row} fallback="—">
                    <ValueBadge tone={bandTone(row.lane_d?.urgency_band)}>
                      {row.lane_d?.urgency_band || 'n/a'}
                    </ValueBadge>
                    <div className={styles.meta}>
                      {formatNumber(row.lane_d?.urgency_score)}
                    </div>
                  </EmailIncomingOnly>
                </TableCell>
                <TableCell>
                  <EmailIncomingOnly mail={row} fallback="—">
                    <ValueBadge tone={bandTone(emailEffectiveImportanceBand(row))}>
                      {emailImportanceLabel(row)}
                    </ValueBadge>
                    <div className={styles.meta}>
                      {formatNumber(emailEffectiveImportanceScore(row))}
                    </div>
                  </EmailIncomingOnly>
                </TableCell>
                <TableCell className={styles.wideCell} title={getEmailMessageKind(row) === 'received' ? emailIntentScopeLabel(row) : undefined}>
                  <EmailIncomingOnly mail={row} fallback="—">
                    <div>{emailIntentLabel(row)}</div>
                    <div className={styles.meta}>{emailIntentScopeLabel(row)}</div>
                  </EmailIncomingOnly>
                </TableCell>
                <TableCell className={styles.wideCell}>
                  <EmailIncomingOnly mail={row} fallback="—">
                    <div>score: {formatNumber(row.lane_d?.relationship_score)}</div>
                    <div className={styles.meta}>{emailCorrespondenceScopeLabel(row)}</div>
                    {emailDomainCorrespondenceLabel(row) ? (
                      <div className={styles.meta}>
                        {emailDomainCorrespondenceLabel(row)}
                      </div>
                    ) : null}
                    <div className={styles.meta}>
                      known: {String(row.lane_d?.sender_known ?? 'n/a')}
                    </div>
                    <div className={styles.meta}>{emailCorrespondenceLabel(row)}</div>
                    <div className={styles.meta}>
                      threads: {String(row.lane_d?.reciprocal_thread_count ?? 'n/a')}
                    </div>
                  </EmailIncomingOnly>
                </TableCell>
                <TableCell className={styles.narrowCell}>
                  <EmailIncomingOnly mail={row} fallback="—">
                    <ValueBadge tone={routeTone(row.lane_d?.takeover_status)}>
                      {row.lane_d?.takeover_status || 'n/a'}
                    </ValueBadge>
                    <div className={styles.meta}>
                      {formatNumber(row.lane_d?.takeover_confidence, 4)}
                    </div>
                  </EmailIncomingOnly>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </div>
  )
}

function DebugView({ rows }: { rows: EmailWorkspaceRow[] }) {
  return (
    <div className={styles.feed}>
      {rows.map((row) => (
        <PanelCard
          key={row.id}
          size="lg"
          title={row.subject || '(no subject)'}
          description={
            <>
              {extractAddress(row.from_addr)} · {toDateTime(row.received_at || row.ingested_at)}
            </>
          }
        >
          <CodeBlock label={row.subject || '(no subject)'} wrap>
            {safeStringify(row)}
          </CodeBlock>
        </PanelCard>
      ))}
    </div>
  )
}

export default function EmailsWorkspacePage() {
  const phone = useNarrowViewport()
  const t = useTranslations()
  const searchParams = useSearchParams()
  const router = useRouter()
  const pathname = usePathname()
  const requestedMessageId = searchParams.get('message')

  const [data, setData] = useState<EmailWorkspaceResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const [mode, setMode] = useState<EmailWorkspaceMode>(
    (searchParams.get('mode') as EmailWorkspaceMode) || 'feed'
  )
  const [sortPreset, setSortPreset] = useState<WorkspaceSortPreset>(
    parseSortPreset(searchParams.get('sort'))
  )
  const [timeframe, setTimeframe] = useState<EmailWorkspaceTimeframe>(
    (searchParams.get('timeframe') as EmailWorkspaceTimeframe) || 'today'
  )
  const [date, setDate] = useState(searchParams.get('date') || toDateInputValue(new Date()))
  const [dateFrom, setDateFrom] = useState(searchParams.get('date_from') || '')
  const [dateTo, setDateTo] = useState(searchParams.get('date_to') || '')
  const [searchInput, setSearchInput] = useState(searchParams.get('q') || '')
  const [query, setQuery] = useState(searchParams.get('q') || '')
  const [limit, setLimit] = useState(Number(searchParams.get('limit') || 50))
  const [offset, setOffset] = useState(Number(searchParams.get('offset') || 0))
  const [actionableOnly, setActionableOnly] = useState(searchParams.get('actionable') === 'true')
  const [knownSenderOnly, setKnownSenderOnly] = useState(
    searchParams.get('known_sender') === 'true'
  )
  const [importanceBand, setImportanceBand] = useState(searchParams.get('importance_band') || '')
  const [urgencyBand, setUrgencyBand] = useState(searchParams.get('urgency_band') || '')
  const [takeoverStatus, setTakeoverStatus] = useState(searchParams.get('takeover_status') || '')
  const [includeSkipped, setIncludeSkipped] = useState(
    searchParams.get('include_skipped') !== 'false'
  )
  const [processingState, setProcessingState] = useState(searchParams.get('processing_state') || '')
  const [skipReason, setSkipReason] = useState(searchParams.get('skip_reason') || '')
  const [syncHealth, setSyncHealth] = useState<SyncHealthResponse | null>(null)
  const [syncHealthLoading, setSyncHealthLoading] = useState(false)
  const [syncHealthError, setSyncHealthError] = useState<string | null>(null)
  const [syncHealthOpen, setSyncHealthOpen] = useState(false)
  const [isDrawerOpen, setIsDrawerOpen] = useState(false)
  const [selectedRow, setSelectedRow] = useState<EmailWorkspaceRow | null>(null)
  const [selectedDetail, setSelectedDetail] = useState<EmailWorkspaceDetail | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState<string | null>(null)
  const [emailBodyMode, setEmailBodyMode] = useState<'html' | 'text'>('html')
  const [attachmentLoadingId, setAttachmentLoadingId] = useState<string | null>(null)
  const [inlineAttachmentUrls, setInlineAttachmentUrls] = useState<Record<string, string>>({})
  const [addContactsOpen, setAddContactsOpen] = useState(false)
  const [selectedContactEmails, setSelectedContactEmails] = useState<string[]>([])
  const [tenantId, setTenantId] = useState<string | null>(null)
  const [hatOptions, setHatOptions] = useState<HatOption[]>([])
  const [hatSearchValue, setHatSearchValue] = useState('')
  const [selectedHatId, setSelectedHatId] = useState('')
  const [addContactsSaving, setAddContactsSaving] = useState(false)
  const [contactLookupLoading, setContactLookupLoading] = useState(false)
  const [addContactsError, setAddContactsError] = useState<string | null>(null)
  const [addContactsSuccess, setAddContactsSuccess] = useState<string | null>(null)
  const [existingContactsByEmail, setExistingContactsByEmail] = useState<Record<string, Contact>>(
    {}
  )
  const [selectedHatContactIds, setSelectedHatContactIds] = useState<string[]>([])
  const [filtersOpen, setFiltersOpen] = useState(
    searchParams.get('importance_band') !== null ||
      searchParams.get('urgency_band') !== null ||
      searchParams.get('takeover_status') !== null ||
      searchParams.get('actionable') === 'true' ||
      searchParams.get('known_sender') === 'true' ||
      searchParams.get('include_skipped') === 'false' ||
      searchParams.get('processing_state') !== null ||
      searchParams.get('skip_reason') !== null ||
      searchParams.get('limit') !== null ||
      searchParams.get('timeframe') === 'custom'
  )
  const latestRequestRef = useRef(0)
  const latestDetailRequestRef = useRef(0)
  const drawerSwipeRef = useRef<{ startX: number; startY: number; active: boolean }>({
    startX: 0,
    startY: 0,
    active: false,
  })

  const apiSortPreset: EmailWorkspaceSortPreset = sortPreset === 'relationship' ? 'all' : sortPreset

  const total = data?.meta.total ?? 0
  const page = useMemo(() => Math.floor(offset / limit) + 1, [offset, limit])
  const totalPages = useMemo(() => Math.max(1, Math.ceil(total / limit)), [total, limit])

  useEffect(() => {
    const params = new URLSearchParams()
    params.set('mode', mode)
    params.set('sort', sortPreset)
    params.set('timeframe', timeframe)
    if (timeframe === 'today' || timeframe === 'yesterday') params.set('date', date)
    if (timeframe === 'custom' && dateFrom) params.set('date_from', dateFrom)
    if (timeframe === 'custom' && dateTo) params.set('date_to', dateTo)
    if (query) params.set('q', query)
    if (limit !== 50) params.set('limit', String(limit))
    if (offset !== 0) params.set('offset', String(offset))
    if (actionableOnly) params.set('actionable', 'true')
    if (knownSenderOnly) params.set('known_sender', 'true')
    if (importanceBand) params.set('importance_band', importanceBand)
    if (urgencyBand) params.set('urgency_band', urgencyBand)
    if (takeoverStatus) params.set('takeover_status', takeoverStatus)
    if (!includeSkipped) params.set('include_skipped', 'false')
    if (processingState) params.set('processing_state', processingState)
    if (skipReason) params.set('skip_reason', skipReason)
    if (requestedMessageId) params.set('message', requestedMessageId)
    router.replace(params.toString() ? `${pathname}?${params.toString()}` : pathname, {
      scroll: false,
    })
  }, [
    mode,
    sortPreset,
    timeframe,
    date,
    dateFrom,
    dateTo,
    query,
    limit,
    offset,
    actionableOnly,
    knownSenderOnly,
    importanceBand,
    urgencyBand,
    takeoverStatus,
    includeSkipped,
    processingState,
    skipReason,
    requestedMessageId,
    pathname,
    router,
  ])

  const load = async () => {
    const requestId = latestRequestRef.current + 1
    latestRequestRef.current = requestId
    try {
      if (requestId === latestRequestRef.current) {
        setLoading(true)
        setError(null)
      }
      const response = await getEmailWorkspace({
        mode,
        timeframe,
        date: timeframe === 'today' || timeframe === 'yesterday' ? date : undefined,
        date_from: timeframe === 'custom' ? dateFrom || undefined : undefined,
        date_to: timeframe === 'custom' ? dateTo || undefined : undefined,
        search: query || undefined,
        limit,
        offset,
        direction: 'inbound',
        actionable_only: actionableOnly,
        known_sender: knownSenderOnly ? true : undefined,
        importance_band: (importanceBand as 'low' | 'normal' | 'high') || undefined,
        urgency_band: (urgencyBand as 'low' | 'normal' | 'high') || undefined,
        takeover_status: takeoverStatus || undefined,
        include_skipped: includeSkipped,
        processing_state: (processingState as EmailProcessingState) || undefined,
        skip_reason: skipReason || undefined,
        sort_preset: apiSortPreset,
      })
      if (requestId === latestRequestRef.current) {
        setData(response)
      }
    } catch (loadError) {
      if (requestId === latestRequestRef.current) {
        setError(loadError instanceof Error ? loadError.message : 'Failed to load email workspace')
      }
    } finally {
      if (requestId === latestRequestRef.current) {
        setLoading(false)
      }
    }
  }

  /**
   * (residual): sync health is loaded alongside the list, not behind a separate
   * navigation, so a mailbox that stopped importing is visible on the surface that is supposed to
   * show its mail.
   */
  const loadSyncHealth = async () => {
    try {
      setSyncHealthLoading(true)
      setSyncHealthError(null)
      setSyncHealth(await getSyncHealth())
    } catch (healthError) {
      setSyncHealthError(
        healthError instanceof Error ? healthError.message : 'Failed to load sync health'
      )
    } finally {
      setSyncHealthLoading(false)
    }
  }

  useEffect(() => {
    void load()
  }, [
    mode,
    sortPreset,
    timeframe,
    date,
    dateFrom,
    dateTo,
    query,
    limit,
    offset,
    actionableOnly,
    knownSenderOnly,
    importanceBand,
    urgencyBand,
    takeoverStatus,
    includeSkipped,
    processingState,
    skipReason,
  ])

  useEffect(() => {
    void loadSyncHealth()
  }, [])

  const rows = data?.rows || []
  const sortedRows = useMemo(() => sortRowsByPreset(rows, sortPreset), [rows, sortPreset])
  const metrics = data?.metrics
  const hasTopHats = Boolean(metrics && metrics.top_hats.length > 0)
  const skipReasonOptions = useMemo(
    () => buildSkipReasonOptions(metrics, skipReason),
    [metrics, skipReason]
  )
  const processingSummary = useMemo(() => summarizeProcessingMetrics(metrics), [metrics])
  const selectedSender = selectedRow
    ? extractSenderParts(selectedDetail?.from_addr ?? selectedRow.from_addr)
    : null
  const selectedEmailContent = getEmailMessageBodyText(selectedDetail, selectedRow)
  const contactCandidates = useMemo(
    () => getEmailContactCandidates(selectedDetail, selectedRow),
    [selectedDetail, selectedRow]
  )
  const selectedCandidates = useMemo(
    () => contactCandidates.filter((candidate) => selectedContactEmails.includes(candidate.email)),
    [contactCandidates, selectedContactEmails]
  )
  const hasContactsToAdd = contactCandidates.length > 0
  const hatComboboxOptions = useMemo<ComboboxOption[]>(
    () =>
      hatOptions.map((hat) => ({
        value: hat.id,
        label: hat.name,
        searchText: `${hat.name} ${hat.description || ''}`.trim(),
      })),
    [hatOptions]
  )
  const selectedEmailHtml = useMemo(() => {
    if (typeof selectedDetail?.body_html === 'string' && selectedDetail.body_html.trim()) {
      return sanitizeEmailHtml(
        rewriteInlineCidSources(selectedDetail.body_html, inlineAttachmentUrls)
      )
    }
    return null
  }, [inlineAttachmentUrls, selectedDetail?.body_html])
  const contactPlans = useMemo(
    () =>
      contactCandidates.map((candidate) => {
        const existingContact = existingContactsByEmail[candidate.email]
        const isOnSelectedHat =
          Boolean(existingContact?.id) && selectedHatContactIds.includes(existingContact.id)
        const actionState: ContactActionState =
          existingContact && selectedHatId
            ? isOnSelectedHat
              ? 'exists'
              : 'assign'
            : existingContact
              ? 'exists'
              : selectedHatId
                ? 'create_and_assign'
                : 'create'

        return {
          ...candidate,
          existingContact,
          isOnSelectedHat,
          actionState,
          isSelected: selectedContactEmails.includes(candidate.email),
        }
      }),
    [
      contactCandidates,
      existingContactsByEmail,
      selectedContactEmails,
      selectedHatContactIds,
      selectedHatId,
    ]
  )
  const drawerActionableContacts = useMemo(
    () =>
      contactCandidates.filter((candidate) => {
        const existingContact = existingContactsByEmail[candidate.email]
        return !existingContact
      }),
    [contactCandidates, existingContactsByEmail]
  )
  const hasDrawerActionableContacts = drawerActionableContacts.length > 0
  const actionableSelectedContacts = useMemo(
    () =>
      selectedCandidates.filter((candidate) => {
        const existingContact = existingContactsByEmail[candidate.email]
        if (!existingContact) return true
        if (!selectedHatId) return false
        return !selectedHatContactIds.includes(existingContact.id)
      }),
    [existingContactsByEmail, selectedCandidates, selectedHatContactIds, selectedHatId]
  )

  useEffect(() => {
    void getTenantId().then(setTenantId)
  }, [])

  useEffect(() => {
    if (!requestedMessageId) return

    let cancelled = false
    setIsDrawerOpen(true)
    setDetailLoading(true)
    setDetailError(null)

    void getEmailWorkspaceDetail(requestedMessageId)
      .then((detail) => {
        if (cancelled) return
        setSelectedRow(detail)
        setSelectedDetail(detail)
        setEmailBodyMode(detail.body_html ? 'html' : 'text')
      })
      .catch((detailLoadError) => {
        if (cancelled) return
        setDetailError(
          detailLoadError instanceof Error ? detailLoadError.message : 'Failed to load email detail'
        )
      })
      .finally(() => {
        if (!cancelled) {
          setDetailLoading(false)
        }
      })

    return () => {
      cancelled = true
    }
  }, [requestedMessageId])

  useEffect(() => {
    if (!addContactsOpen) return
    if (hatOptions.length > 0) return
    void getHats()
      .then(setHatOptions)
      .catch((hatLoadError) => {
        setAddContactsError(
          hatLoadError instanceof Error ? hatLoadError.message : 'Failed to load hats'
        )
      })
  }, [addContactsOpen, hatOptions.length])

  useEffect(() => {
    if (!addContactsOpen) return
    const senderEmail = contactCandidates.find((candidate) => candidate.source === 'from')?.email
    setSelectedContactEmails(senderEmail ? [senderEmail] : [])
    setSelectedHatId('')
    setHatSearchValue('')
    setAddContactsError(null)
    setAddContactsSuccess(null)
  }, [addContactsOpen, contactCandidates, selectedDetail, selectedRow])

  useEffect(() => {
    if (!addContactsOpen) return
    if (contactCandidates.length === 0) {
      setExistingContactsByEmail({})
      return
    }

    let cancelled = false
    setContactLookupLoading(true)

    void findContactsByEmails(contactCandidates.map((candidate) => candidate.email))
      .then((matchedContacts) => {
        if (cancelled) return
        const nextMap: Record<string, Contact> = {}
        for (const contact of matchedContacts) {
          for (const email of getContactEmails(contact)) {
            nextMap[email] = contact
          }
        }
        setExistingContactsByEmail(nextMap)
      })
      .catch((lookupError) => {
        if (cancelled) return
        setExistingContactsByEmail({})
        setAddContactsError(
          lookupError instanceof Error ? lookupError.message : 'Failed to inspect existing contacts'
        )
      })
      .finally(() => {
        if (!cancelled) {
          setContactLookupLoading(false)
        }
      })

    return () => {
      cancelled = true
    }
  }, [addContactsOpen, contactCandidates])

  useEffect(() => {
    if (!addContactsOpen || !selectedHatId) {
      setSelectedHatContactIds([])
      return
    }

    let cancelled = false

    void getHatContacts(selectedHatId)
      .then((matchedContacts) => {
        if (cancelled) return
        setSelectedHatContactIds(matchedContacts.map((contact) => contact.id))
      })
      .catch((hatContactError) => {
        if (cancelled) return
        setSelectedHatContactIds([])
        setAddContactsError(
          hatContactError instanceof Error
            ? hatContactError.message
            : 'Failed to inspect Hat contacts'
        )
      })

    return () => {
      cancelled = true
    }
  }, [addContactsOpen, selectedHatId])

  useEffect(() => {
    if (!selectedRow?.id) {
      setAddContactsOpen(false)
      setSelectedDetail(null)
      setDetailError(null)
      setDetailLoading(false)
      setAttachmentLoadingId(null)
      setInlineAttachmentUrls({})
      return
    }

    if (!isDrawerOpen) {
      setAddContactsOpen(false)
      const timeoutId = window.setTimeout(() => {
        setSelectedRow(null)
        setSelectedDetail(null)
        setDetailError(null)
        setDetailLoading(false)
        setAttachmentLoadingId(null)
        setInlineAttachmentUrls({})
      }, 320)

      return () => window.clearTimeout(timeoutId)
    }

    if (selectedDetail?.id === selectedRow.id) {
      setDetailLoading(false)
      setDetailError(null)
      setEmailBodyMode(selectedDetail.body_html ? 'html' : 'text')
      return
    }

    const requestId = latestDetailRequestRef.current + 1
    latestDetailRequestRef.current = requestId
    setDetailLoading(true)
    setDetailError(null)
    setSelectedDetail(null)
    setInlineAttachmentUrls({})

    void getEmailWorkspaceDetail(selectedRow.id)
      .then((detail) => {
        if (requestId !== latestDetailRequestRef.current) return
        setSelectedDetail(detail)
        setEmailBodyMode(detail.body_html ? 'html' : 'text')
      })
      .catch((detailLoadError) => {
        if (requestId !== latestDetailRequestRef.current) return
        setDetailError(
          detailLoadError instanceof Error ? detailLoadError.message : 'Failed to load email detail'
        )
      })
      .finally(() => {
        if (requestId === latestDetailRequestRef.current) {
          setDetailLoading(false)
        }
      })
  }, [isDrawerOpen, selectedDetail?.body_html, selectedDetail?.id, selectedRow?.id])

  useEffect(() => {
    if (!selectedDetail?.attachments?.length) {
      setInlineAttachmentUrls({})
      return
    }

    const inlineAttachments = selectedDetail.attachments.filter(
      (attachment) => attachment.is_inline && Boolean(normalizeCid(attachment.content_id))
    )

    if (inlineAttachments.length === 0) {
      setInlineAttachmentUrls({})
      return
    }

    let cancelled = false

    void Promise.all(
      inlineAttachments.map(async (attachment) => {
        const cid = normalizeCid(attachment.content_id)
        if (!cid) return null
        if (attachment.asset_id && attachment.dam_ingest_status === 'ready') {
          const download = await assetsAPI.createDownloadUrl(attachment.asset_id, {
            ttl_seconds: 60 * 15,
          })
          return [cid, download.url] as const
        }
        const fallbackUrl = getAttachmentFallbackUrl(attachment)
        if (fallbackUrl) {
          return [cid, fallbackUrl] as const
        }
        return null
      })
    )
      .then((entries) => {
        if (cancelled) return
        setInlineAttachmentUrls(
          Object.fromEntries(
            entries.filter((entry): entry is readonly [string, string] => Boolean(entry))
          )
        )
      })
      .catch((inlineError) => {
        if (cancelled) return
        setInlineAttachmentUrls({})
        setDetailError(
          inlineError instanceof Error
            ? inlineError.message
            : 'Failed to resolve inline images from DAM'
        )
      })

    return () => {
      cancelled = true
    }
  }, [selectedDetail])

  const openAttachment = async (attachment: EmailWorkspaceAttachment) => {
    try {
      setAttachmentLoadingId(attachment.id)
      if (attachment.asset_id && attachment.dam_ingest_status === 'ready') {
        const download = await assetsAPI.createDownloadUrl(attachment.asset_id, {
          ttl_seconds: 60 * 15,
        })
        window.open(download.url, '_blank', 'noopener,noreferrer')
        return
      }

      const fallbackUrl = getAttachmentFallbackUrl(attachment)
      if (fallbackUrl) {
        window.open(fallbackUrl, '_blank', 'noopener,noreferrer')
        return
      }

      throw new Error(
        'Attachment binary unavailable: not in DAM and no embedded fallback bytes found'
      )
    } catch (openError) {
      setDetailError(
        openError instanceof Error ? openError.message : 'Failed to open attachment from DAM'
      )
    } finally {
      setAttachmentLoadingId(null)
    }
  }

  const closeDrawer = () => {
    setAddContactsOpen(false)
    setIsDrawerOpen(false)
  }

  const handleDrawerTouchStart = (event: React.TouchEvent<HTMLDivElement>) => {
    if (window.innerWidth >= 640) return
    const touch = event.touches[0]
    drawerSwipeRef.current = {
      startX: touch.clientX,
      startY: touch.clientY,
      active: touch.clientX <= 32,
    }
  }

  const handleDrawerTouchEnd = (event: React.TouchEvent<HTMLDivElement>) => {
    const swipe = drawerSwipeRef.current
    if (!swipe.active || window.innerWidth >= 640) return
    const touch = event.changedTouches[0]
    const deltaX = touch.clientX - swipe.startX
    const deltaY = Math.abs(touch.clientY - swipe.startY)
    drawerSwipeRef.current.active = false
    if (deltaX >= 90 && deltaY <= 60) {
      closeDrawer()
    }
  }

  const handleAddContacts = async () => {
    if (!tenantId) {
      setAddContactsError('Tenant not available')
      return
    }

    if (selectedCandidates.length === 0) {
      setAddContactsError('Select at least one contact')
      return
    }
    if (actionableSelectedContacts.length === 0) {
      setAddContactsError('Nothing to add. The selected contacts already exist.')
      return
    }

    try {
      setAddContactsSaving(true)
      setAddContactsError(null)
      setAddContactsSuccess(null)

      let createdCount = 0
      let assignedCount = 0
      const refreshedMap = { ...existingContactsByEmail }
      const refreshedHatIds = new Set(selectedHatContactIds)

      for (const candidate of actionableSelectedContacts) {
        const contact =
          refreshedMap[candidate.email] ||
          (await createContact({
            tenant_id: tenantId,
            first_name: candidate.firstName,
            last_name: candidate.lastName,
            email: candidate.email,
          }))

        if (!refreshedMap[candidate.email]) {
          refreshedMap[candidate.email] = contact
          createdCount += 1
        }

        if (selectedHatId) {
          if (!refreshedHatIds.has(contact.id)) {
            await addContactToHat(
              selectedHatId,
              contact.id,
              candidate.source === 'from' ? 'sender' : 'cc'
            )
            refreshedHatIds.add(contact.id)
            assignedCount += 1
          }
        }
      }

      setExistingContactsByEmail(refreshedMap)
      setSelectedHatContactIds([...refreshedHatIds])
      setAddContactsSuccess(
        [
          createdCount > 0
            ? `${createdCount} contact${createdCount === 1 ? '' : 's'} created`
            : null,
          assignedCount > 0
            ? `${assignedCount} contact${assignedCount === 1 ? '' : 's'} added to Hat`
            : null,
          createdCount === 0 && assignedCount === 0 ? 'Nothing changed' : null,
        ]
          .filter(Boolean)
          .join(' · ')
      )
    } catch (saveError) {
      setAddContactsError(saveError instanceof Error ? saveError.message : 'Failed to add contacts')
    } finally {
      setAddContactsSaving(false)
    }
  }

  const applyTimeframe = (value: EmailWorkspaceTimeframe) => {
    const today = new Date()
    const todayValue = toDateInputValue(today)
    setOffset(0)
    setTimeframe(value)
    if (value === 'today') {
      setDate(todayValue)
      setDateFrom('')
      setDateTo('')
    } else if (value === 'yesterday') {
      setDate(toDateInputValue(shiftDate(today, -1)))
      setDateFrom('')
      setDateTo('')
    } else if (value === 'custom') {
      setDate('')
      if (!dateFrom && !dateTo) {
        setDateFrom(todayValue)
        setDateTo(todayValue)
      }
    } else {
      setDate('')
      setDateFrom('')
      setDateTo('')
    }
  }

  const headline: Array<{ icon: IconName; label: string; value: number }> = [
    { icon: 'entity.email', label: 'Inbox', value: metrics?.total_rows ?? total },
    { icon: 'navigation.approvals', label: '(A) Keep', value: metrics?.lane_a.keep ?? 0 },
    { icon: 'entity.memory', label: '(B) Prio', value: metrics?.lane_b.priority ?? 0 },
    {
      icon: 'status.importance',
      label: 'Important',
      value: metrics?.effective_importance_high ?? metrics?.lane_d.importance_high ?? 0,
    },
    { icon: 'status.urgency', label: 'Urgent', value: metrics?.lane_d.urgency_high ?? 0 },
    {
      icon: 'entity.aiModel',
      label: 'Takeover',
      value: metrics?.lane_d.takeover_suggested ?? 0,
    },
  ]

  return (
    <div className={styles.page}>
      <section className={styles.toolbar}>
        <div className={styles.scrollX}>
          <SegmentedControl
            label="Timeframe"
            onReselect={() => applyTimeframe(timeframe)}
            size="sm"
            semantics="group"
            value={timeframe}
            options={[
              { value: 'today', label: 'Today' },
              { value: 'yesterday', label: 'Yesterday' },
              { value: 'last_7d', label: '7d' },
              { value: 'all', label: 'All' },
            ]}
            onValueChange={(value) => applyTimeframe(value as EmailWorkspaceTimeframe)}
          />
        </div>

        <div className={styles.search}>
          <SearchField
            value={searchInput}
            onChange={setSearchInput}
            onSubmit={(value) => {
              setOffset(0)
              setQuery(value.trim())
            }}
            aria-label="Search emails..."
            clearLabel="Clear search"
            placeholder="Search emails..."
          />
        </div>

        <div className={styles.scrollX}>
          <SegmentedControl
            label="Sort"
            onReselect={() => setOffset(0)}
            size="sm"
            semantics="group"
            value={sortPreset}
            options={[
              { value: 'all', label: 'All' },
              { value: 'combined', label: 'Important + Urgent' },
              { value: 'urgency', label: 'Urgent' },
              { value: 'importance', label: 'Important' },
              { value: 'relationship', label: 'Relation' },
              { value: 'received', label: 'New' },
            ]}
            onValueChange={(value) => {
              setOffset(0)
              setSortPreset(value as WorkspaceSortPreset)
            }}
          />
        </div>

        <div className={cn(styles.row, styles.end)}>
          <Button
            variant="neutral"
            size="sm"
            aria-pressed={filtersOpen}
            aria-expanded={filtersOpen}
            leadingIcon="action.display"
            trailingIcon={filtersOpen ? 'navigation.chevronUp' : 'action.expand'}
            onClick={() => setFiltersOpen((current) => !current)}
          >
            Filters
          </Button>
          <Button
            variant="ghost"
            size="sm"
            iconOnly
            icon="action.refresh"
            aria-label="Refresh emails"
            loading={loading}
            onClick={() => {
              void load()
              void loadSyncHealth()
            }}
          />
        </div>
      </section>

      {filtersOpen && (
        <section className={styles.filters}>
          <div className={styles.filterRow}>
            <SegmentedControl
              label="View"
              size="sm"
              semantics="tablist"
              value={mode}
              options={[
                { value: 'feed', label: 'Feed' },
                { value: 'table', label: 'Table' },
                { value: 'debug', label: 'Debug' },
              ]}
              onValueChange={(value) => {
                setOffset(0)
                setMode(value as EmailWorkspaceMode)
              }}
            />
            {hasTopHats && (
              <div className={styles.row}>
                <span className={styles.factLabel}>Top Hats</span>
                {metrics?.top_hats.map((hat) => (
                  <ValueBadge key={hat.hat_name} tone="info">
                    {hat.hat_name} ({hat.count})
                  </ValueBadge>
                ))}
              </div>
            )}
          </div>

          <div className={styles.filterGrid}>
            <div className={styles.filterField}>
              <span className={styles.factLabel}>Timeframe extras</span>
              <SegmentedControl
                label="Timeframe extras"
                onReselect={() => applyTimeframe(timeframe)}
                size="sm"
                semantics="group"
                fullWidth
                value={timeframe}
                options={[
                  { value: 'last_30d', label: 'Last 30d' },
                  { value: 'custom', label: 'Custom' },
                ]}
                onValueChange={(value) => applyTimeframe(value as EmailWorkspaceTimeframe)}
              />
            </div>

            {timeframe === 'custom' && (
              <>
                <Field label="From">
                  <Input
                    type="date"
                    size="sm"
                    value={dateFrom}
                    onChange={(event) => {
                      setOffset(0)
                      setDateFrom(event.target.value)
                    }}
                  />
                </Field>
                <Field label="To">
                  <Input
                    type="date"
                    size="sm"
                    value={dateTo}
                    onChange={(event) => {
                      setOffset(0)
                      setDateTo(event.target.value)
                    }}
                  />
                </Field>
              </>
            )}

            <FilterSelect
              label="Importance"
              value={importanceBand}
              options={BAND_OPTIONS}
              onChange={(value) => {
                setOffset(0)
                setImportanceBand(value)
              }}
            />
            <FilterSelect
              label="Urgency"
              value={urgencyBand}
              options={BAND_OPTIONS}
              onChange={(value) => {
                setOffset(0)
                setUrgencyBand(value)
              }}
            />
            <FilterSelect
              label="Processing"
              value={processingState}
              options={PROCESSING_STATE_OPTIONS}
              onChange={(value) => {
                setOffset(0)
                setProcessingState(value)
                if (value !== 'skipped') setSkipReason('')
              }}
            />
            <FilterSelect
              label="Skip reason"
              value={skipReason}
              options={skipReasonOptions}
              onChange={(value) => {
                setOffset(0)
                setSkipReason(value)
              }}
            />
            <FilterSelect
              label="Takeover"
              value={takeoverStatus}
              options={TAKEOVER_OPTIONS}
              onChange={(value) => {
                setOffset(0)
                setTakeoverStatus(value)
              }}
            />
          </div>

          <div className={styles.filterRow}>
            <label className={styles.option}>
              <Checkbox
                flush
                checked={actionableOnly}
                onCheckedChange={(checked) => {
                  setOffset(0)
                  setActionableOnly(checked === true)
                }}
              />
              Actionable only
            </label>
            <label className={styles.option}>
              <Checkbox
                flush
                checked={knownSenderOnly}
                onCheckedChange={(checked) => {
                  setOffset(0)
                  setKnownSenderOnly(checked === true)
                }}
              />
              Known senders only
            </label>
            <label className={styles.option}>
              <Checkbox
                flush
                checked={includeSkipped}
                onCheckedChange={(checked) => {
                  setOffset(0)
                  setIncludeSkipped(checked === true)
                }}
              />
              Include skipped
            </label>
            <Button
              variant="neutral"
              size="sm"
              onClick={() => {
                setOffset(0)
                setActionableOnly(true)
                setSortPreset('combined')
              }}
            >
              Needs attention
            </Button>
            <Button
              variant="neutral"
              size="sm"
              onClick={() => {
                setOffset(0)
                setUrgencyBand('high')
                setSortPreset('urgency')
              }}
            >
              High urgency
            </Button>
            <Button
              variant="neutral"
              size="sm"
              onClick={() => {
                setOffset(0)
                setImportanceBand('high')
                setSortPreset('importance')
              }}
            >
              High importance
            </Button>
            <Button
              variant="neutral"
              size="sm"
              onClick={() => {
                setOffset(0)
                setTakeoverStatus('suggested')
                setSortPreset('combined')
              }}
            >
              Takeover suggested
            </Button>
            <span className={styles.end}>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setOffset(0)
                  setTimeframe('today')
                  setDate(toDateInputValue(new Date()))
                  setDateFrom('')
                  setDateTo('')
                  setImportanceBand('')
                  setUrgencyBand('')
                  setTakeoverStatus('')
                  setActionableOnly(false)
                  setKnownSenderOnly(false)
                  setIncludeSkipped(true)
                  setProcessingState('')
                  setSkipReason('')
                  setSortPreset('all')
                }}
              >
                Reset all
              </Button>
            </span>
          </div>
        </section>
      )}

      <SyncHealthStrip
        health={syncHealth}
        loading={syncHealthLoading}
        error={syncHealthError}
        open={syncHealthOpen}
        onToggle={() => setSyncHealthOpen((current) => !current)}
      />

      <section className={styles.headline}>
        <h1 className={styles.title}>Emails</h1>
        {headline.map((item) => (
          <span key={item.label} className={styles.metric}>
            <SaraIcon name={item.icon} size="sm" decorative />
            {item.label}: <strong>{item.value}</strong>
          </span>
        ))}
        {/*: skipped and failed mail is counted in the same strip as the rest,
            so the headline number is never a partial truth. */}
        {metrics && metrics.processing.skipped > 0 ? (
          <Button
            variant="secondary"
            tone="amber"
            size="xs"
            aria-pressed={processingState === 'skipped'}
            onClick={() => {
              setOffset(0)
              setProcessingState(processingState === 'skipped' ? '' : 'skipped')
              setFiltersOpen(true)
            }}
            title="Show only mail the enrich step skipped"
          >
            Skipped: {metrics.processing.skipped}
          </Button>
        ) : null}
        {metrics && metrics.processing.failed > 0 ? (
          <Button
            variant="secondary"
            tone="alert"
            size="xs"
            aria-pressed={processingState === 'failed'}
            onClick={() => {
              setOffset(0)
              setProcessingState(processingState === 'failed' ? '' : 'failed')
              setFiltersOpen(true)
            }}
            title="Show only mail whose enrich step failed"
          >
            Failed: {metrics.processing.failed}
          </Button>
        ) : null}
        <span className={cn(styles.meta, styles.end)}>{data?.meta.period_label || 'Today'}</span>
        {processingSummary ? (
          <p className={cn(styles.meta, styles.fullLine)}>{processingSummary}</p>
        ) : null}
      </section>

      {error ? (
        <div className={styles.notice}>
          <Alert tone="danger" density="compact" description={error} />
        </div>
      ) : null}

      {mode === 'table' ? (
        <TableView
          rows={sortedRows}
          onRowSelect={(row) => {
            setSelectedRow(row)
            setIsDrawerOpen(true)
          }}
        />
      ) : (
        <div
          className={styles.scroller}
          role="tabpanel"
          aria-label={mode === 'debug' ? 'Debug' : 'Feed'}
          tabIndex={0}
        >
          {mode === 'debug' ? (
            <DebugView rows={sortedRows} />
          ) : (
            <div className={styles.feed}>
              {sortedRows.length > 0 ? (
                sortedRows.map((row) => <FeedCard key={row.id} row={row} />)
              ) : loading ? (
                Array.from({ length: 3 }, (_, index) => (
                  <Card key={index} className={styles.feed} aria-hidden="true">
                    <Skeleton size="sm" />
                    <Skeleton size="lg" />
                    <Skeleton size="lg" />
                  </Card>
                ))
              ) : (
                <EmptyState
                  state="empty"
                  icon="navigation.email"
                  title="No emails matched this view."
                  description={data?.meta.period_label || 'Today'}
                />
              )}
            </div>
          )}
        </div>
      )}

      <footer className={styles.pager}>
        <span className={styles.meta}>
          Total <strong>{total}</strong> · Showing <strong>{rows.length}</strong> emails · Page{' '}
          <strong>{page}</strong> / {totalPages}
        </span>
        <div className={styles.row}>
          <span className={styles.meta}>Rows:</span>
          <span className={styles.auto}>
            <Select
              value={String(limit)}
              onValueChange={(value) => {
                setOffset(0)
                setLimit(Number(value))
              }}
            >
              <SelectTrigger size="xs" aria-label="Rows">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {['25', '50', '100', '200'].map((value) => (
                  <SelectItem key={value} value={value}>
                    {value}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </span>
          <Button
            variant="neutral"
            size="xs"
            iconOnly
            icon="navigation.chevronLeft"
            disabled={offset === 0 || loading}
            onClick={() => setOffset(Math.max(0, offset - limit))}
            aria-label="Previous page"
          />
          <Button
            variant="neutral"
            size="xs"
            iconOnly
            icon="navigation.chevronRight"
            disabled={offset + limit >= total || loading}
            onClick={() => setOffset(offset + limit)}
            aria-label="Next page"
          />
        </div>
      </footer>

      <Sheet
        open={isDrawerOpen}
        onOpenChange={(open) => {
          if (!open) {
            closeDrawer()
          }
        }}
      >
        <SheetContent
          side="right"
          size="lg"
          title={phone ? t('navigation.liquidFooter.types.email_message') : selectedRow?.subject || '(no subject)'}
          description={
            <>
              {phone ? (
                <strong className={styles.drawerSubject}>{selectedRow?.subject || t('email.readingV2.noSubject')}</strong>
              ) : null}
              {selectedSender?.name || 'n/a'}
              {selectedSender?.email ? ` · ${selectedSender.email}` : ''}
              {' · '}
              {formatEmailMessageTime(getEmailMessageDisplayDate(selectedDetail || selectedRow))}
            </>
          }
          closeLabel={phone ? t('common.actions.close') : 'Close'}
          onTouchStart={handleDrawerTouchStart}
          onTouchEnd={handleDrawerTouchEnd}
        >
          {selectedRow && (
            <div className={styles.drawer}>
              <Card className={styles.drawerMail}>
                <div className={styles.row}>
                  <EmailMessageKindLabel mail={selectedDetail || selectedRow} />
                </div>
                <div className={styles.column}>
                  <span className={styles.text}>
                    From {selectedSender?.name || 'n/a'}
                    {selectedSender?.email ? ` <${selectedSender.email}>` : ''}
                  </span>
                  <span className={styles.text}>
                    To {formatRecipientList(selectedDetail?.to_addrs)}
                  </span>
                  <span className={styles.meta}>
                    Gesendet: {formatEmailMessageTime(selectedDetail?.sent_at)}
                  </span>
                  <span className={styles.meta}>
                    Empfangen: {formatEmailMessageTime(selectedDetail?.received_at)}
                  </span>
                  {selectedDetail?.cc_addrs ? (
                    <span className={styles.meta}>
                      Cc {formatRecipientList(selectedDetail.cc_addrs)}
                    </span>
                  ) : null}
                </div>
                <div className={styles.row}>
                  <Button
                    variant="neutral"
                    size="sm"
                    onClick={() => setAddContactsOpen(true)}
                    disabled={!hasDrawerActionableContacts}
                  >
                    {hasDrawerActionableContacts
                      ? `Add Contacts${drawerActionableContacts.length > 1 ? ` (${drawerActionableContacts.length})` : ''}`
                      : 'No Contacts to Add'}
                  </Button>
                  {selectedEmailHtml ? (
                    <SegmentedControl
                      label="Body format"
                      size="sm"
                      semantics="group"
                      value={emailBodyMode}
                      options={[
                        { value: 'html', label: 'HTML' },
                        { value: 'text', label: 'Text' },
                      ]}
                      onValueChange={(value) => setEmailBodyMode(value as 'html' | 'text')}
                    />
                  ) : null}
                </div>
                {detailLoading ? (
                  <div className={styles.feed} role="status" aria-label="Loading full email">
                    <Skeleton size="sm" />
                    <Skeleton size="sm" />
                    <Skeleton size="lg" />
                  </div>
                ) : detailError ? (
                  <Alert tone="danger" density="compact" description={detailError} />
                ) : emailBodyMode === 'html' && selectedEmailHtml ? (
                  <div
                    className={cn(styles.mailBody, 'email-html-body max-w-none text-sm leading-7')}
                    dangerouslySetInnerHTML={{ __html: selectedEmailHtml }}
                  />
                ) : (
                  <div className="whitespace-pre-wrap text-sm leading-7">
                    {selectedEmailContent}
                  </div>
                )}
              </Card>

              <EmailMessageSummary summary={selectedDetail?.ai_summary} />

              <section className={styles.feed}>
                <SectionHeading
                  as="h3"
                  title="Attachments"
                  aside={selectedDetail?.attachments?.length ?? 0}
                />
                {detailLoading ? (
                  <Skeleton size="lg" />
                ) : selectedDetail?.attachments?.length ? (
                  selectedDetail.attachments.map((attachment) => {
                          const fallbackUrl = getAttachmentFallbackUrl(attachment)
                          const canOpen =
                            (Boolean(attachment.asset_id) &&
                              attachment.dam_ingest_status === 'ready') ||
                            Boolean(fallbackUrl)
                          const statusLabel =
                            attachment.asset_id && attachment.dam_ingest_status === 'ready'
                              ? 'Ready in DAM'
                              : fallbackUrl
                                ? 'Embedded bytes available'
                                : attachment.dam_ingest_status === 'failed'
                                  ? 'Inline image unavailable'
                                  : attachment.dam_ingest_status === 'skipped'
                                    ? 'Not ingested to DAM'
                                    : attachment.dam_ingest_status === 'ingesting'
                                      ? 'Ingesting in DAM'
                                      : 'Waiting for DAM'
                          const primaryLabel = attachment.is_inline && canOpen ? 'Preview' : 'Open'

                          return (
                            <AttachmentCard
                              key={attachment.id}
                              attachment={attachment}
                              downloading={attachmentLoadingId === attachment.id}
                              canOpen={canOpen}
                              primaryLabel={primaryLabel}
                              statusLabel={statusLabel}
                              onOpen={openAttachment}
                            />
                          )
                        })
                ) : (
                  <p className={styles.meta}>No attachments for this email.</p>
                )}
              </section>

                  <div className={styles.facts}>
                    <SummaryBlock
                      label="Empfangen"
                      value={formatEmailMessageTime(selectedDetail?.received_at ?? selectedRow.received_at)}
                    />
                    <SummaryBlock
                      label="Provider"
                      value={String(selectedRow.source_provider || 'n/a')}
                    />
                    <SummaryBlock
                      label="Account"
                      value={String(selectedRow.account_email || 'n/a')}
                    />
                    <EmailIncomingOnly mail={selectedDetail || selectedRow}>
                      <SummaryBlock
                        label="Spam"
                        value={`${String(selectedRow.spam_state || 'n/a')} · ${String(selectedRow.rspamd_action || 'n/a')} / ${String(selectedRow.rspamd_score ?? 'n/a')}`}
                      />
                      <SummaryBlock
                        label="Processing"
                        value={<ProcessingBadge processing={selectedRow.processing} />}
                      />
                      {selectedRow.processing?.is_skipped ? (
                        <SummaryBlock
                          label="Why it was skipped"
                          value={
                            selectedRow.processing.skip_reason_detail ||
                            selectedRow.processing.skip_reason_label ||
                            'Reason not recorded'
                          }
                        />
                      ) : null}
                    </EmailIncomingOnly>
                  </div>

                  <EmailIncomingOnly mail={selectedDetail || selectedRow}>
                    <div className={styles.feed}>
                      <SectionHeading as="h3" title="Internal SARA Data" />
                      <SummaryBlock label="Absicht" value={emailIntentLabel(selectedRow)} />
                      <SummaryBlock
                        label="Urteilsumfang"
                        value={emailIntentScopeLabel(selectedRow)}
                      />
                      <div className={styles.facts}>
                        <SummaryBlock
                          label="Eingangsprüfung"
                          value={
                            <ValueBadge tone={decisionTone(selectedRow.lane_a?.gate_decision)}>
                              {selectedRow.lane_a?.gate_decision || 'n/a'}
                            </ValueBadge>
                          }
                        />
                        <SummaryBlock
                          label="Thema"
                          value={
                            <ValueBadge tone={routeTone(selectedRow.lane_b?.route_decision)}>
                              {selectedRow.lane_b?.route_decision || 'n/a'}
                            </ValueBadge>
                          }
                        />
                        <SummaryBlock
                          label="Urgency"
                          value={
                            <ValueBadge tone={bandTone(selectedRow.lane_d?.urgency_band)}>
                              {selectedRow.lane_d?.urgency_band || 'n/a'}
                            </ValueBadge>
                          }
                        />
                        <SummaryBlock
                          label="Importance"
                          value={
                            <ValueBadge tone={bandTone(emailEffectiveImportanceBand(selectedRow))}>
                              {emailImportanceLabel(selectedRow)}
                            </ValueBadge>
                          }
                        />
                      </div>
                    </div>

                    <div className={styles.feed}>
                      <EvidenceBlock
                        title="Eingangsprüfung"
                        value={selectedDetail?.lane_a ?? selectedRow.lane_a}
                      />
                      <EvidenceBlock
                        title="Thema"
                        value={selectedDetail?.lane_b ?? selectedRow.lane_b}
                      />
                      <EvidenceBlock
                        title="Wichtigkeit"
                        value={selectedDetail?.lane_d ?? selectedRow.lane_d}
                      />
                    </div>
                  </EmailIncomingOnly>
            </div>
          )}
        </SheetContent>
      </Sheet>

      <Dialog open={addContactsOpen} onOpenChange={setAddContactsOpen}>
        <DialogContent
          title="Add Contacts"
          description="Select the sender and any CC contacts to create them and optionally assign them to a Hat."
          closeLabel="Close"
        >
          <div className={styles.feed}>
            <Accordion type="single" collapsible defaultValue="matchedContacts">
              <AccordionItem value="matchedContacts">
                <AccordionTrigger>Sender and CC</AccordionTrigger>
                <AccordionContent contentClassName={styles.contacts}>
                  {contactCandidates.length === 0 ? (
                    <p className={styles.meta}>
                      No sender or CC contacts available for this email.
                    </p>
                  ) : (
                    contactPlans.map((candidate) => {
                        const checked = candidate.isSelected
                        const isSender = candidate.source === 'from'
                        const statusLabel =
                          candidate.actionState === 'create'
                            ? 'Will create'
                            : candidate.actionState === 'create_and_assign'
                              ? 'Will create + add to Hat'
                              : candidate.actionState === 'assign'
                                ? 'Will add to Hat'
                                : selectedHatId && candidate.isOnSelectedHat
                                  ? 'Already in Hat'
                                  : 'Already exists'
                        return (
                          <label key={candidate.key} className={styles.contact}>
                            <Card size="sm" className={cn(styles.option, styles.between)}>
                              <span className={styles.column}>
                                <span className={styles.strong}>{candidate.displayName}</span>
                                <span className={styles.meta}>{isSender ? 'From' : 'CC'}</span>
                                <span className={styles.meta}>{statusLabel}</span>
                              </span>
                              <Checkbox
                                flush
                                checked={checked}
                                disabled={isSender || addContactsSaving}
                                onCheckedChange={(next) => {
                                  if (isSender) return
                                  setSelectedContactEmails((current) =>
                                    next === true
                                      ? [...current, candidate.email]
                                      : current.filter((email) => email !== candidate.email)
                                  )
                                }}
                              />
                            </Card>
                          </label>
                        )
                      })
                  )}
                </AccordionContent>
              </AccordionItem>
            </Accordion>

            {contactLookupLoading ? (
              <span role="status" aria-label="Checking existing contacts">
                <Skeleton size="sm" />
              </span>
            ) : null}

            <Field label="Hat suggestion">
              <Combobox
                label="Hat suggestion"
                options={hatComboboxOptions}
                value={selectedHatId || null}
                onValueChange={(value) => setSelectedHatId(value ?? '')}
                inputValue={hatSearchValue}
                onInputValueChange={setHatSearchValue}
                placeholder="Select a Hat..."
                searchLabel="Search Hats"
                searchPlaceholder="Search Hats..."
                emptyMessage="No Hats found."
              />
            </Field>

            {addContactsError ? (
              <Alert tone="danger" density="compact" description={addContactsError} />
            ) : null}
            {addContactsSuccess ? (
              <Alert tone="success" density="compact" description={addContactsSuccess} />
            ) : null}
            {!contactLookupLoading &&
            hasContactsToAdd &&
            actionableSelectedContacts.length === 0 ? (
              <Alert density="compact" description="Nothing to add for the current selection." />
            ) : null}
          </div>

          <DialogFooter>
            <Button
              variant="neutral"
              onClick={() => setAddContactsOpen(false)}
              disabled={addContactsSaving}
            >
              Cancel
            </Button>
            <Button
              onClick={handleAddContacts}
              loading={addContactsSaving}
              disabled={
                contactLookupLoading ||
                !hasContactsToAdd ||
                actionableSelectedContacts.length === 0
              }
            >
              {actionableSelectedContacts.length === 0 ? 'Nothing to add' : 'Confirm'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
