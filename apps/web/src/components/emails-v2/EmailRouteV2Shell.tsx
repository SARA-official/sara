'use client'

import { EmailIncomingOnly, EmailMessageKindLabel, getEmailMessageBodyText, getEmailMessageDisplayDate, getEmailMessageKind } from './EmailMessageSummary'

import {
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { useSearchParams } from 'next/navigation'
import { useActivityDestination } from '@/lib/activity/destination'
import {
  Alert,
  Avatar,
  Badge,
  Button,
  EmptyState,
  Sheet,
  SheetContent,
  toast,
} from '@/design-system'
import { SARA_PORTRAIT_SRC } from '@/lib/sara-portrait'
import { AttachmentStrip } from './AttachmentStrip'
import { useMobileNavigationViewport } from '@/design-system/layout/MobileNavigation'
import { EmailClassificationFeedback } from './EmailClassificationFeedback'
import { EmailDetailsPanel } from './EmailDetailsPanel'
import { EmailListRows, type EmailListRowViewModel } from './EmailListRows'
import { EmailReadingHeader } from './EmailReadingHeader'
import { toMailAddresses } from './EmailRecipientLines'
import { EmailBodySkeleton, EmailHtmlBody, EmailTextBody } from './EmailBody'
import { normalizeCid, prepareEmailHtml } from './email-html'
import { EmailsFilterPopover, type EmailsFilterTimeframe } from './EmailsFilterPopover'
import { EmailsToolbar, type EmailsToolbarChip } from './EmailsToolbar'
import { EmailsPhoneDetailSheet } from './EmailsPhoneDetailSheet'
import { EmailsPhoneSheets } from './EmailsPhoneSheets'
import { DraftDeleteDialog, DraftRowMenu } from './EmailsDraftActions'
import {
  clampEmailsFolderWidth,
  EMAILS_FOLDER_WIDTH_DEFAULT,
  EmailsFolderColumn,
  type EmailsFolderItem,
  type EmailsFolderKey,
} from './EmailsFolderColumn'
import { publishEmailsActiveFilterCount, setEmailsPhoneSheet } from './emails-phone-ui-store'
import { hasSaraCardContent, SaraInsightCard } from './SaraInsightCard'
import { useEmailSummarize } from './useEmailSummarize'
import styles from './EmailRouteV2Shell.module.css'
import { openNewMailComposer } from '@/components/layout/EmailsFooterControls'
import { openComposer, useComposerRequest } from '@/features/communication/compose/composer-host-store'
import type { ComposerRequest } from '@/features/communication/compose/composer-request'
import {
  allowEmailRemoteImages,
  emailEffectiveImportanceBand,
  emailIntentLabel,
  getEmailActionOptions,
  getEmailMailboxes,
  getEmailReadState,
  getEmailWorkspace,
  getEmailWorkspaceDetail,
  getEmailWorkspaceMetrics,
  markEmailOpened,
  submitEmailAction,
  type EmailMailboxOption,
  type EmailReadState,
  type EmailWorkspaceAttachment,
  type EmailWorkspaceDetail,
  type EmailWorkspaceResponse,
  type EmailWorkspaceRow,
  type EmailWorkspaceSortPreset,
  type EmailWorkspaceTimeframe,
  type EmailWorkspaceOptions,
} from '@/lib/api/email-gate-emails'
import { outboundApi, type OutboundDraft } from '@/lib/api/outbound'
import { rewriteStorageUrl } from '@/lib/api-config'
import { assetsAPI } from '@/lib/api/assets'
import { cn } from '@/lib/utils'
import { readEmailRouteSelection, resolveEmailThreadMessage, type EmailRouteSelection } from './email-route-selection'

type BandFilter = '' | 'low' | 'normal' | 'high'
type ReadCommandView = { state: EmailReadState | null; unavailable: boolean }

function readCommandNotice(view: ReadCommandView | null | undefined): 'unavailable' | 'imap' | 'failed' | 'retrying' | null {
  if (view?.unavailable) return 'unavailable'
  const command = view?.state?.command
  if (command?.status === 'failed') return command.last_error_code === 'IMAP_IDENTITY_UNAVAILABLE' ||
    command.last_error_code === 'IMAP_IDENTITY_CHANGED' ? 'imap' : 'failed'
  return command?.last_error_code && (command.status === 'queued' || command.status === 'processing') ? 'retrying' : null
}

// How long a mail must stay open (selected) before it is marked read at the provider.
const MARK_READ_DWELL_MS = 1500
const SPLIT_STORAGE_KEY = 'emails-v2:list-pane-width'
const VIEW_STATE_STORAGE_KEY = 'emails-v2:view-state:v2'
const FOLDER_WIDTH_STORAGE_KEY = 'emails-v2:folder-width'
const FOLDER_OPEN_STORAGE_KEY = 'emails-v2:folder-open'
/** Folders Core can list today; the others render disabled. */
const WIRED_FOLDERS: readonly EmailsFolderKey[] = ['inbox', 'drafts', 'sent', 'archive']
const DRAFTS_PAGE_SIZE = 50
const DEFAULT_TIMEFRAME: EmailsFilterTimeframe = 'last_30d'
const SPLIT_DEFAULT_RATIO = 0.36
const LIST_PANE_MIN_WIDTH = 360
const PREVIEW_PANE_MIN_WIDTH = 420
const SPLIT_HANDLE_WIDTH = 10
/** Rows per request; "Weitere laden" and the scroll sentinel fetch the next page with the same size. */
const PAGE_SIZE = 50
const SEARCH_DEBOUNCE_MS = 350
/** Search round 2 reaches back this many days from today (about six months). */
const SEARCH_RECENT_DAYS = 182
const LIST_CACHE_KEY = 'emails-v2:list-cache:v1'
/** The cached first page is only written when it stays below this size, so storage quota is never the problem. */
const LIST_CACHE_MAX_CHARS = 1_500_000
const LIST_CACHE_MEMORY_ENTRIES = 8
/** Views kept in storage, and the row count a single oversized first page is cut to. */
const LIST_CACHE_STORED_ENTRIES = 4
const LIST_CACHE_FALLBACK_ROWS = 25

type PersistedViewState = {
  query?: string
  searchInput?: string
  timeframe?: EmailWorkspaceTimeframe
  sortPreset?: EmailWorkspaceSortPreset
  importanceBand?: BandFilter
  urgencyBand?: BandFilter
  takeoverOnly?: boolean
  actionableOnly?: boolean
  preparedOnly?: boolean
  unreadOnly?: boolean
  attachmentOnly?: boolean
  knownSenderOnly?: boolean
  includeSkipped?: boolean
  dateFrom?: string
  dateTo?: string
  mailboxIds?: string[]
  selectedRowId?: string | null
  folder?: EmailsFolderKey
  searchInInbox?: boolean
  hideSortedInSearch?: boolean
}

const TIMEFRAME_VALUES: readonly EmailsFilterTimeframe[] = [
  'today',
  'last_7d',
  'last_30d',
  'last_90d',
  'all',
  'custom',
]

/** Order of the sort menu; labels come from email.listV2.sortOptions.*. */
const SORT_VALUES: readonly EmailWorkspaceSortPreset[] = [
  'received',
  'importance',
  'urgency',
  'combined',
  'all',
]


/** One search round after the first: a disjoint date window, loaded page by page like the first one. */
interface SearchWindow {
  key: 'recent' | 'older'
  date_from: string
  date_to: string
}

interface SearchSegment {
  rows: EmailWorkspaceRow[]
  total: number
  /** True once a page came back empty: the rest of the reported total does not exist (any more). */
  exhausted: boolean
}

function toLocalDay(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

function addDays(date: Date, days: number): Date {
  const next = new Date(date)
  next.setDate(next.getDate() + days)
  return next
}

/**
 * Search rounds: round 1 is the view as shown (the selected timeframe, paginated). Round 2 is the
 * stretch from about six months ago up to that window, round 3 everything older. The windows are
 * disjoint, so no mail appears twice and nothing is skipped. Only a relative timeframe has an
 * "older than" side; "all" and a custom range are already the whole story the user asked for.
 */
export function planSearchWindows(timeframe: EmailWorkspaceTimeframe, today = new Date()): SearchWindow[] {
  const span: Partial<Record<EmailWorkspaceTimeframe, number>> = {
    today: 0,
    last_7d: 6,
    last_30d: 29,
    last_90d: 89,
  }
  const spanDays = span[timeframe]
  if (spanDays === undefined) return []
  const windowStart = addDays(today, -spanDays)
  const recentFrom = addDays(today, -SEARCH_RECENT_DAYS)
  const windows: SearchWindow[] = []
  let olderTo = addDays(windowStart, -1)
  if (recentFrom <= olderTo) {
    windows.push({ key: 'recent', date_from: toLocalDay(recentFrom), date_to: toLocalDay(olderTo) })
    olderTo = addDays(recentFrom, -1)
  }
  windows.push({ key: 'older', date_from: '1970-01-01', date_to: toLocalDay(olderTo) })
  return windows
}

const listCacheMemory = new Map<string, EmailWorkspaceResponse>()

interface ListCacheEntry {
  signature: string
  savedAt: number
  data: EmailWorkspaceResponse
}

/** Stored entries, newest first. The earlier single-entry format ({ signature, data }) reads as one entry. */
function readStoredListCache(): ListCacheEntry[] {
  try {
    const raw = window.localStorage.getItem(LIST_CACHE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as { entries?: ListCacheEntry[]; signature?: string; data?: EmailWorkspaceResponse }
    const entries = Array.isArray(parsed.entries)
      ? parsed.entries
      : parsed.signature && parsed.data
        ? [{ signature: parsed.signature, savedAt: 0, data: parsed.data }]
        : []
    return entries.filter(
      (entry) => typeof entry.signature === 'string' && entry.data && Array.isArray(entry.data.rows)
    )
  } catch {
    // A broken cache entry is just no cache.
    return []
  }
}

/** A cached list with no rows is never shown: only a fresh, successful answer may say "empty". */
function readListCache(signature: string): EmailWorkspaceResponse | null {
  const hit = listCacheMemory.get(signature) ?? readStoredListCache().find((entry) => entry.signature === signature)?.data
  return hit && hit.rows.length > 0 ? hit : null
}

function writeListCache(signature: string, data: EmailWorkspaceResponse) {
  listCacheMemory.delete(signature)
  listCacheMemory.set(signature, data)
  while (listCacheMemory.size > LIST_CACHE_MEMORY_ENTRIES) {
    const oldest = listCacheMemory.keys().next().value
    if (oldest === undefined) break
    listCacheMemory.delete(oldest)
  }
  if (data.rows.length === 0) return
  try {
    // Several views stay cached (the full list, a search, a filter), so coming back to any of them is instant.
    // Older entries make room first; if the newest alone is too big, its first rows are kept (the fresh read follows at once).
    const others = readStoredListCache().filter((entry) => entry.signature !== signature)
    for (const keep of [data.rows.length, LIST_CACHE_FALLBACK_ROWS]) {
      const newest: ListCacheEntry = {
        signature,
        savedAt: Date.now(),
        data: { ...data, rows: data.rows.slice(0, keep) },
      }
      for (let count = Math.min(others.length, LIST_CACHE_STORED_ENTRIES - 1); count >= 0; count -= 1) {
        const serialized = JSON.stringify({ entries: [newest, ...others.slice(0, count)] })
        if (serialized.length <= LIST_CACHE_MAX_CHARS) {
          window.localStorage.setItem(LIST_CACHE_KEY, serialized)
          return
        }
      }
    }
  } catch {
    // Quota or blocked storage: the in-memory entry still serves this page view.
  }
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

function extractAddressParts(value: unknown): { name: string; email: string } {
  if (!value) return { name: 'Unbekannter Absender', email: '' }
  if (typeof value === 'string') return { name: value, email: '' }

  const source = Array.isArray(value) ? value[0] : value
  if (!source || typeof source !== 'object') return { name: String(source ?? ''), email: '' }

  const record = source as Record<string, unknown>
  const email = typeof record.email === 'string' ? record.email : ''
  const name = typeof record.name === 'string' && record.name.trim() ? record.name : email

  return { name: name || 'Unbekannter Absender', email }
}
function getSender(row: EmailWorkspaceRow | EmailWorkspaceDetail): { name: string; email: string } {
  return extractAddressParts(row.from_addr)
}
function getReceivedAt(row: EmailWorkspaceRow): string | null {
  return getEmailMessageDisplayDate(row)
}
export type EmailDecisionPresentationKey =
  | 'takeOver'
  | 'prioritize'
  | 'suppress'
  | 'hold'
  | 'actNow'
  | 'important'
  | 'urgent'
  | 'review'

export interface EmailDecisionMachineState {
  routeDecision?: string | null
  urgencyBand?: string | null
  importanceBand?: string | null
  takeoverStatus?: string | null
}

export interface EmailDecisionPresentation {
  key: EmailDecisionPresentationKey
  label: string
  tone: EmailDecisionTone
}

// Future catalogue keys: email.decision.{takeOver,prioritize,suppress,hold,actNow,important,
// urgent,review}. Lane 2A does not own the email message namespace.
const DECISION_LABEL: Record<EmailDecisionPresentationKey, string> = {
  takeOver: 'Übernehmen',
  prioritize: 'Bevorzugen',
  suppress: 'Ausblenden',
  hold: 'Zurückstellen',
  actNow: 'Jetzt handeln',
  important: 'Wichtig',
  urgent: 'Dringend',
  review: 'Prüfen',
}

type EmailDecisionTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger'

const DECISION_TONE: Record<EmailDecisionPresentationKey, EmailDecisionTone> = {
  takeOver: 'danger',
  prioritize: 'warning',
  suppress: 'neutral',
  hold: 'success',
  actNow: 'danger',
  important: 'info',
  urgent: 'warning',
  review: 'success',
}

export function resolveEmailDecisionPresentationKey(
  state: EmailDecisionMachineState
): EmailDecisionPresentationKey {
  if (state.takeoverStatus === 'suggested') return 'takeOver'
  if (state.routeDecision === 'priority') return 'prioritize'
  if (state.routeDecision === 'suppress') return 'suppress'
  if (state.routeDecision === 'hold') return 'hold'
  if (state.importanceBand === 'high' && state.urgencyBand === 'high') return 'actNow'
  if (state.importanceBand === 'high') return 'important'
  if (state.urgencyBand === 'high') return 'urgent'
  return 'review'
}

export function getEmailDecisionPresentation(
  state: EmailDecisionMachineState
): EmailDecisionPresentation {
  const key = resolveEmailDecisionPresentationKey(state)
  return { key, label: DECISION_LABEL[key], tone: DECISION_TONE[key] }
}

function getDecisionPresentation(row: EmailWorkspaceRow): EmailDecisionPresentation {
  return getEmailDecisionPresentation({
    routeDecision: row.lane_b?.route_decision,
    urgencyBand: row.effective_urgency?.band ?? row.lane_d?.urgency_band,
    importanceBand: row.effective_importance?.band ?? row.lane_d?.importance_band,
    takeoverStatus: row.lane_d?.takeover_status,
  })
}

function canOpenAttachment(attachment: EmailWorkspaceAttachment): boolean {
  return (
    (Boolean(attachment.asset_id) && attachment.dam_ingest_status === 'ready') ||
    Boolean(getAttachmentFallbackUrl(attachment))
  )
}
function clampListPaneWidth(value: number, containerWidth: number): number {
  const max = Math.max(
    LIST_PANE_MIN_WIDTH,
    containerWidth - PREVIEW_PANE_MIN_WIDTH - SPLIT_HANDLE_WIDTH
  )
  return Math.min(Math.max(value, LIST_PANE_MIN_WIDTH), max)
}
function rowUrgencyBand(row: EmailWorkspaceRow): string | null {
  return row.effective_urgency?.band ?? row.lane_d?.urgency_band ?? null
}

function recipientNames(value: unknown): string | null {
  const names = (Array.isArray(value) ? value : [])
    .map((item) => {
      const record = toRecord(item)
      const name = typeof record.name === 'string' ? record.name.trim() : ''
      const email = typeof record.email === 'string' ? record.email.trim() : ''
      return name || email
    })
    .filter(Boolean)
  if (names.length === 0) return null
  // First two recipients, the rest as a count: "Anna, Ben +3". No names at all: null (no empty "An:").
  const extra = names.length - 2
  return extra > 0 ? `${names.slice(0, 2).join(', ')} +${extra}` : names.join(', ')
}

/**
 * SARA sorted this mail out: the gate dropped or quarantined it, or the route suppressed it. Read from the
 * row's own decisions; an undecided row (no decision yet) is never treated as sorted out.
 */
export function isSortedOutBySara(row: EmailWorkspaceRow): boolean {
  const gate = row.lane_a?.gate_decision
  return gate === 'drop' || gate === 'quarantine' || row.lane_b?.route_decision === 'suppress'
}

const HIDE_SORTED_STORAGE_KEY = 'emails-v2:hide-sorted'

function toListRow(row: EmailWorkspaceRow, selected: boolean): EmailListRowViewModel {
  const sender = getSender(row)
  const outbound = row.direction === 'outbound'
  // Recipients only from real data (`to_addrs` on sent rows); null when absent or empty.
  const recipients = outbound ? recipientNames(row.to_addrs) : null
  return {
    id: row.id,
    senderName: sender.name,
    outbound,
    recipients,
    subject: row.subject ?? '',
    mailLabels: row.mail_labels,
    preview: row.snippet ?? '',
    receivedAt: getReceivedAt(row),
    // Core's list DTO carries no read state today. When it delivers `is_read` (boolean) on the row, an
    // explicit `false` lights up the unread design; absent or true means read or unknown: no dot.
    unread: !outbound && row.is_read === false,
    selected,
    marks: {
      important: emailEffectiveImportanceBand(row) === 'high',
      urgent: rowUrgencyBand(row) === 'high',
      prepared: row.prepared === true,
    },
    // Core's list DTO carries the flag under `flags`; there is no top level `has_attachments` on list rows.
    hasAttachment: row.flags?.has_attachments === true,
  }
}

function firstAddress(value: unknown): string | null {
  const source = Array.isArray(value) ? value : []
  for (const item of source) {
    const email = toRecord(item).email
    if (typeof email === 'string' && email.trim()) return email.trim()
  }
  return null
}

/**
 * Reply request for the app-wide composer. Needs the conversation id and an address to answer;
 * returns null (button stays disabled) for sent mail, drafts and anything Core did not give us those for.
 */
function buildReplyRequest(mail: EmailWorkspaceRow | EmailWorkspaceDetail | null): ComposerRequest | null {
  if (!mail || getEmailMessageKind(mail) !== 'received') return null
  const threadId = typeof mail.thread_id === 'string' ? mail.thread_id.trim() : ''
  if (!threadId) return null
  const sender = getSender(mail)
  const to = firstAddress((mail as EmailWorkspaceDetail).reply_to_addrs) ?? (sender.email || null)
  if (!to) return null
  const accountId = typeof mail.source_account_id === 'string' ? mail.source_account_id : null
  return {
    id: `${mail.id}:${Date.now()}`,
    contactId: mail.sender_contact?.id ?? null,
    contactAddresses: [to],
    kind: 'reply',
    reply: { messageId: mail.id, threadId, subject: mail.subject, to: [to], accountId },
    recipient: { name: sender.name, subtitle: to },
  }
}

/** Drafts as list rows: recipients, subject and a text snippet of the body; the date is the last save. */
function draftSnippet(draft: OutboundDraft): string {
  const raw = draft.body_text ?? (draft.body_html ?? '').replace(/<[^>]*>/g, ' ')
  return raw.replace(/\s+/g, ' ').trim().slice(0, 240)
}

function DetailPane({
  row,
  detail,
  loading,
  listPending,
  error,
  readState,
  readStateUnavailable,
  inlineAttachmentUrls,
  attachmentLoadingId,
  detailsOpen,
  leading,
  onToggleDetails,
  onReply,
  onReplyAll,
  onForward,
  onArchive,
  onTrash,
  onRestore,
  onSetFlag,
  onClearFlag,
  onMarkUnread,
  actionCapabilities,
  accountProvider,
  moveTargets,
  onMove,
  labelChoices,
  onLoadLabels,
  onLabel,
  onOpenAttachment,
  onClassificationChanged,
  onSummary,
}: {
  row: EmailWorkspaceRow | null
  detail: EmailWorkspaceDetail | null
  loading: boolean
  /** The first list request has not answered yet: no mail is selected for a reason that is not "none". */
  listPending: boolean
  error: string | null
  readState: EmailReadState | null
  readStateUnavailable: boolean
  inlineAttachmentUrls: Record<string, string>
  attachmentLoadingId: string | null
  detailsOpen: boolean
  /** Phone only: the back button of the second view. Desktop passes nothing, the pane has nothing to close. */
  leading?: ReactNode
  onToggleDetails: () => void
  onReply?: () => void
  onReplyAll?: () => void
  onForward?: () => void
  onArchive?: () => void
  onTrash?: () => void
  onRestore?: () => void
  onSetFlag?: () => void
  onClearFlag?: () => void
  onMarkUnread?: () => void
  /** Per action support of the mail's account; unavailable actions stay disabled with their reason. */
  actionCapabilities?: EmailMailboxOption['action_capabilities']
  /** Provider code of the mail's account; the header names it in the unavailable hint. */
  accountProvider?: string
  moveTargets?: { id: string; name: string }[]
  onMove?: (targetId: string) => void
  labelChoices?: { available: boolean; reason?: string | null; items: { name: string; active: boolean }[] }
  onLoadLabels?: () => void
  onLabel?: (name: string, active: boolean) => void
  onOpenAttachment: (attachment: EmailWorkspaceAttachment) => void
  onClassificationChanged: (mail: EmailWorkspaceDetail) => void | Promise<void>
  /** A requested summary arrived: the shell puts it into the detail state the SARA card reads. */
  onSummary: (emailId: string, summary: string) => void
}) {
  const locale = useLocale()
  const t = useTranslations('email')
  const tReading = useTranslations('email.readingV2')
  // One scroll container per column: this aside. It persists across messages, so a new message must start
  // at the top instead of inheriting the scroll offset of the previous (long) one.
  const asideRef = useRef<HTMLElement | null>(null)
  const messageId = row?.id ?? null
  useEffect(() => {
    asideRef.current?.scrollTo({ top: 0 })
  }, [messageId])
  // Remote images load per mail, on request. The choice is persisted per user and mail (detail.remote_images_allowed);
  // this session set makes it instant and keeps it for this session even if saving failed.
  const [imagesLoadedFor, setImagesLoadedFor] = useState<ReadonlySet<string>>(() => new Set())
  const loadRemoteImages =
    messageId !== null &&
    (imagesLoadedFor.has(messageId) || (detail?.id === messageId && detail.remote_images_allowed === true))
  const loadImagesForMail = (id: string) => {
    setImagesLoadedFor((prev) => new Set(prev).add(id))
    void allowEmailRemoteImages(id)
      .catch(() => false)
      .then((stored) => {
        if (!stored) toast.error({ title: tReading('imagesRememberFailed') })
      })
  }
  const unavailableLabel = tReading('imageUnavailable')
  // The HTML body exists only once the detail has arrived; the list row never stands in for it.
  const rawBodyHtml = detail?.body_html
  const preparedHtml = useMemo(
    () =>
      typeof rawBodyHtml === 'string' && rawBodyHtml.trim()
        ? prepareEmailHtml(rawBodyHtml, {
            cidToUrl: inlineAttachmentUrls,
            blockRemoteImages: !loadRemoteImages,
            unavailableLabel,
          })
        : null,
    [rawBodyHtml, inlineAttachmentUrls, loadRemoteImages, unavailableLabel]
  )
  const showImagesNotice = Boolean(preparedHtml && preparedHtml.blockedImages > 0 && !loadRemoteImages)
  const summarize = useEmailSummarize(row?.id ?? null, onSummary)
  const summarizeBusy = summarize.phase === 'loading' || summarize.phase === 'processing'
  const showSummarize = Boolean(
    row && detail && getEmailMessageKind(detail || row) === 'received' && !detail.ai_summary?.trim()
  )
  const intentLabel =
    row && (row.intent || row.lane_e)
      ? emailIntentLabel(row, { locale, newsletterLabel: t('intent.newsletter'), paymentLabel: t('intent.payment') }).replace(
          / \([\d.,]+\)$/u,
          ''
        )
      : null

  if (!row) {
    return (
      <aside
        className="h-full min-h-0 bg-sara-color-bg-surface"
        aria-busy={listPending || loading || undefined}
      >
        {leading ? <div className={styles.paneLead}>{leading}</div> : null}
        {listPending ? null : loading ? (
          <div className={styles.paneLead}>
            <EmailBodySkeleton label={tReading('loadingMail')} />
          </div>
        ) : (
          <div className={styles.paneEmpty}>
            <EmptyState
              presentation="first-use"
              state="empty"
              icon={error ? 'status.error' : 'navigation.email'}
              title={error ? tReading('unavailableTitle') : tReading('emptyTitle')}
              description={
                error ? <span role="alert">{error}</span> : tReading('emptyDescription')
              }
            />
          </div>
        )}
      </aside>
    )
  }

  const mail = detail || row
  const sender = getSender(mail)
  const senderContact = detail?.sender_contact ?? row.sender_contact ?? null
  const decision = getDecisionPresentation(row)
  const detailsId = `email-details-${row.id}`
  const readNotice = readCommandNotice({ state: readState, unavailable: readStateUnavailable })
  // The one correction mechanism. It sits behind "Einstufung ändern" in the SARA card, or, while SARA has
  // nothing to show for this mail, behind the same entry as a row in the details panel.
  const renderFeedback = () => (
    <EmailClassificationFeedback key={row.id} mail={mail} onChanged={onClassificationChanged}>
      <Badge tone={decision.tone}>{decision.label}</Badge>
      {intentLabel ? <Badge tone="neutral">{intentLabel}</Badge> : null}
    </EmailClassificationFeedback>
  )

  return (
    <aside
      ref={asideRef}
      data-email-detail=""
      data-sara-scroll=""
      className={cn(
        styles.detail,
        'h-full min-h-0 overflow-y-auto bg-sara-color-bg-surface'
      )}
    >
      <EmailReadingHeader
        subject={row.subject}
        senderName={sender.name}
        senderAddress={sender.email}
        avatarUrl={senderContact?.avatar_url ?? null}
        receivedAt={getReceivedAt(row)}
        recipients={{
          // The list row already carries to_addrs; Cc, Bcc and Reply-To arrive with the detail.
          to: toMailAddresses(detail?.to_addrs ?? row.to_addrs),
          cc: toMailAddresses(detail?.cc_addrs),
          bcc: toMailAddresses(detail?.bcc_addrs),
          replyTo: toMailAddresses(detail?.reply_to_addrs),
        }}
        detailsOpen={detailsOpen}
        onToggleDetails={onToggleDetails}
        onReply={onReply}
        onReplyAll={onReplyAll}
        onForward={onForward}
        onArchive={onArchive}
        onTrash={onTrash}
        onRestore={onRestore}
        onSetFlag={onSetFlag}
        onClearFlag={onClearFlag}
        onMarkUnread={onMarkUnread}
        actionCapabilities={actionCapabilities}
        providerLabel={
          accountProvider === 'google'
            ? 'Google'
            : accountProvider === 'microsoft'
              ? 'Microsoft'
              : accountProvider === 'imap'
                ? 'IMAP'
                : accountProvider
        }
        moveTargets={moveTargets}
        onMove={onMove}
        labelChoices={labelChoices}
        onLoadLabels={onLoadLabels}
        onLabel={onLabel}
        leading={leading}
      />

      <div className={styles.paneBody}>
        <AttachmentStrip
          attachments={detail?.attachments ?? []}
          canOpen={canOpenAttachment}
          loadingId={attachmentLoadingId}
          onOpen={onOpenAttachment}
        />

        {error ? (
          <Alert tone="danger" density="compact" description={error} />
        ) : null}

        {readNotice ? (
          <Alert tone="amber" density="compact" role="status" data-email-read-command-error="">
            {tReading({ unavailable: 'actionStateUnavailable', imap: 'actionStateImapIdentityFailed',
              failed: 'actionStateFailed', retrying: 'actionStateRetrying' }[readNotice])}
          </Alert>
        ) : null}

        <EmailIncomingOnly mail={mail}>
          <SaraInsightCard
            key={row.id}
            row={row}
            detail={detail}
            onReply={onReply}
            renderFeedback={renderFeedback}
          />
        </EmailIncomingOnly>

        {detailsOpen ? (
          <EmailDetailsPanel
            id={detailsId}
            row={row}
            detail={detail}
            attachmentCount={detail ? (detail.attachments?.length ?? 0) : null}
            renderCorrection={
              getEmailMessageKind(mail) === 'received' && !hasSaraCardContent(row, detail)
                ? renderFeedback
                : undefined
            }
          />
        ) : null}

        <EmailIncomingOnly mail={mail} fallback={<EmailMessageKindLabel mail={mail} />}>
          {null}
        </EmailIncomingOnly>

        {showSummarize || showImagesNotice ? (
          <div
            className={`${styles.actionRow} ${showSummarize && showImagesNotice ? '' : styles.actionRowSolo}`}
            data-email-action-row=""
          >
            {showSummarize ? (
              <div className={styles.actionRowLeft}>
                <Button
                  variant="ghost"
                  size="sm"
                  loading={summarizeBusy}
                  onClick={() => void summarize.start()}
                  leadingAvatar={
                    <Avatar size="2xs" variant="primary" decorative src={SARA_PORTRAIT_SRC ?? undefined} />
                  }
                >
                  {tReading('summarize')}
                </Button>
                {summarize.phase === 'error' && summarize.errorKind ? (
                  <Alert tone="amber" density="compact" role="status" data-email-summarize-error="">
                    {tReading(`summarizeError.${summarize.errorKind}`)}
                  </Alert>
                ) : null}
              </div>
            ) : null}
            {showImagesNotice ? (
              <div className={styles.actionRowRight}>
                <div className={styles.actionRowNotice}>
                  <Alert tone="amber" density="compact" icon="editor.image" data-email-images-blocked="">
                    <div className={styles.imagesBar}>
                      <span className={styles.imagesBarText} title={tReading('imagesBlocked')}>
                        <span className={styles.imagesTextLong}>{tReading('imagesBlocked')}</span>
                        <span className={styles.imagesTextShort}>{tReading('imagesBlockedShort')}</span>
                      </span>
                      <span className={styles.imagesBarAction}>
                        <Button variant="secondary" tone="amber" size="sm" onClick={() => loadImagesForMail(row.id)}>
                          {tReading('imagesLoad')}
                        </Button>
                      </span>
                    </div>
                  </Alert>
                </div>
              </div>
            ) : null}
          </div>
        ) : null}

        <section>
          {!detail ? (
            // Detail still loading, or failed (the error box above says so): no stand-in for the body.
            error ? null : <EmailBodySkeleton label={tReading('loadingMail')} />
          ) : preparedHtml ? (
            <EmailHtmlBody html={preparedHtml.html} />
          ) : (
            <EmailTextBody text={getEmailMessageBodyText(detail, row)} />
          )}
        </section>

      </div>
    </aside>
  )
}

export function EmailRouteV2Shell() {
  const routeSearch = useSearchParams().toString()
  const routeSelection = useMemo(() => readEmailRouteSelection(routeSearch), [routeSearch])
  const linkedSelection = useRef<EmailRouteSelection>({ messageId: null, threadId: null, draftId: null })
  const lastWrittenSearch = useRef<string | null>(null)
  const routeStateRead = useRef(false)
  const routeHydrationRevision = useRef(0)
  const [routeSelectionRevision, setRouteSelectionRevision] = useState(0)
  const openedRouteDraft = useRef<string | null>(null)
  const t = useTranslations('email.listV2')
  const tToolbar = useTranslations('email.listV2.toolbar')
  const tReading = useTranslations('email.readingV2')
  const tFolders = useTranslations('email.foldersV2')
  const splitContainerRef = useRef<HTMLDivElement | null>(null)
  const [listPaneWidth, setListPaneWidth] = useState<number | null>(null)
  const [isResizingSplit, setIsResizingSplit] = useState(false)
  const [viewStateHydrated, setViewStateHydrated] = useState(false)
  const [folder, setFolder] = useState<EmailsFolderKey>('inbox')
  const [folderOpen, setFolderOpen] = useState(true)
  const [folderWidth, setFolderWidth] = useState(EMAILS_FOLDER_WIDTH_DEFAULT)
  const [drafts, setDrafts] = useState<OutboundDraft[]>([])
  const [draftsTotal, setDraftsTotal] = useState<number | null>(null)
  const [draftsCursor, setDraftsCursor] = useState<string | null>(null)
  const [draftsLoading, setDraftsLoading] = useState(true)
  const [draftsLoadingMore, setDraftsLoadingMore] = useState(false)
  const [draftsError, setDraftsError] = useState(false)
  const [selectedDraftId, setSelectedDraftId] = useState<string | null>(null)
  const [draftToDelete, setDraftToDelete] = useState<OutboundDraft | null>(null)
  const [draftDeleting, setDraftDeleting] = useState(false)
  const draftsRequest = useRef(0)

  const [data, setData] = useState<EmailWorkspaceResponse | null>(null)
  // Pages after the first one; the first page (and the metrics) is always `data`.
  const [extraRows, setExtraRows] = useState<EmailWorkspaceRow[]>([])
  const [loadingMore, setLoadingMore] = useState(false)
  const [loadMoreError, setLoadMoreError] = useState(false)
  const [exhausted, setExhausted] = useState(false)
  // has_more of the latest loaded page: the paging truth while the exact total is still unknown (null).
  const [pageHasMore, setPageHasMore] = useState<boolean | null>(null)
  // Search rounds 2 and 3 (see planSearchWindows): loaded one after the other right behind the first page.
  const [segments, setSegments] = useState<SearchSegment[]>([])
  const [segmentBusy, setSegmentBusy] = useState(false)
  const [segmentError, setSegmentError] = useState(false)
  const [segmentVisible, setSegmentVisible] = useState(false)
  // The fresh first page for the current options has arrived (a cached one does not start the rounds).
  const [firstPageFresh, setFirstPageFresh] = useState(false)
  // True from the first render: the list has not answered yet, so it must not claim to be empty.
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const [searchInput, setSearchInput] = useState('')
  const [query, setQuery] = useState('')
  const searching = query !== ''
  const [searchInInbox, setSearchInInbox] = useState(false)
  const [hideSortedInSearch, setHideSortedInSearch] = useState(false)
  const scopedFolder = searching && folder === 'inbox' && !searchInInbox ? undefined : folder
  const [timeframe, setTimeframe] = useState<EmailsFilterTimeframe>(DEFAULT_TIMEFRAME)
  const [sortPreset, setSortPreset] = useState<EmailWorkspaceSortPreset>('all')
  const direction = scopedFolder === 'sent' ? 'outbound'
    : scopedFolder === 'archive' || scopedFolder === undefined ? 'all' : 'inbound'
  const [importanceBand, setImportanceBand] = useState<BandFilter>('')
  const [urgencyBand, setUrgencyBand] = useState<BandFilter>('')
  // No visible control any more (the new design has no place for it); the URL parameter and the
  // stored view state still drive the filter so old links keep working.
  const [takeoverOnly, setTakeoverOnly] = useState(false)
  const [actionableOnly, setActionableOnly] = useState(false)
  const [preparedOnly, setPreparedOnly] = useState(false)
  const [unreadOnly, setUnreadOnly] = useState(false)
  const [attachmentOnly, setAttachmentOnly] = useState(false)
  // The browsing preference does not opt a word search into hiding matches.
  const [hideSorted, setHideSorted] = useState(true)
  const hideSortedInBrowse = !searching && hideSorted
  const [knownSenderOnly, setKnownSenderOnly] = useState(false)
  const [includeSkipped, setIncludeSkipped] = useState(false)
  const [dateFrom, setDateFrom] = useState('')
  const [dateTo, setDateTo] = useState('')
  // Selected mailbox ids; empty = all mailboxes (no filter on the wire).
  const [mailboxIds, setMailboxIds] = useState<string[]>([])
  // Stored read projections can roll back after a terminal provider failure.
  const [readStates, setReadStates] = useState<ReadonlyMap<string, boolean | null>>(() => new Map())
  const openRequested = useRef(new Set<string>())
  const [mailboxOptions, setMailboxOptions] = useState<EmailMailboxOption[]>([])

  const [selectedRowId, setSelectedRowId] = useState<string | null>(null)
  // A source link may point outside the current filtered page. Never substitute its first row.
  const linkedMessageId = useRef<string | null>(null)
  // Mails a human chose (row click, Enter, J/K, deep link). Only these are ever marked read; the automatic first
  // selection and a restored selection after refresh are not an opening. The tick restarts the dwell effect when
  // the human picks the mail that is already shown.
  const humanOpened = useRef<Set<string>>(new Set())
  const [humanOpenTick, setHumanOpenTick] = useState(0)
  const [selectedDetail, setSelectedDetail] = useState<EmailWorkspaceDetail | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState<string | null>(null)
  // One snapshot owns both the returned read flag and its explanation, including after the detail closes.
  const [readCommandViews, setReadCommandViews] = useState<ReadonlyMap<string, ReadCommandView>>(() => new Map())
  const readOpenInFlight = useRef(new Set<string>())
  const readOpenUnknown = useRef(new Set<string>())
  const readOpenRevision = useRef(0)
  const actionCommands = useRef(new Map<string, string>())
  const [readStateRefresh, setReadStateRefresh] = useState(0)
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [mobileDetailOpen, setMobileDetailOpen] = useState(false)
  const [attachmentLoadingId, setAttachmentLoadingId] = useState<string | null>(null)
  const [inlineAttachmentUrls, setInlineAttachmentUrls] = useState<Record<string, string>>({})

  useEffect(() => {
    // Next also observes our native replaceState calls; only external URL changes rehydrate state.
    if (routeStateRead.current && routeSearch === lastWrittenSearch.current) return
    routeStateRead.current = true
    const params = new URLSearchParams(routeSearch)
    let stored: PersistedViewState = {}
    try {
      const raw = window.localStorage.getItem(VIEW_STATE_STORAGE_KEY)
      stored = raw ? (JSON.parse(raw) as PersistedViewState) : {}
    } catch {
      stored = {}
    }

    const nextQuery = (params.get('q') ?? stored.query ?? '').trim()
    const nextTimeframe =
      (params.get('timeframe') as EmailWorkspaceTimeframe | null) ?? stored.timeframe
    const nextSortPreset =
      (params.get('sort') as EmailWorkspaceSortPreset | null) ?? stored.sortPreset
    const nextImportance = (params.get('importance') as BandFilter | null) ?? stored.importanceBand
    const nextUrgency = (params.get('urgency') as BandFilter | null) ?? stored.urgencyBand

    setQuery(nextQuery)
    setSearchInput(params.get('searchInput') ?? stored.searchInput ?? nextQuery)
    const selectedTimeframe = TIMEFRAME_VALUES.find((value) => value === nextTimeframe)
    if (selectedTimeframe) {
      setTimeframe(selectedTimeframe)
    }
    if (nextSortPreset && SORT_VALUES.includes(nextSortPreset)) {
      setSortPreset(nextSortPreset)
    }
    if (nextImportance === '' || ['low', 'normal', 'high'].includes(nextImportance || '')) {
      setImportanceBand(nextImportance || '')
    }
    if (nextUrgency === '' || ['low', 'normal', 'high'].includes(nextUrgency || '')) {
      setUrgencyBand(nextUrgency || '')
    }
    setTakeoverOnly(params.get('takeover') === 'true' || stored.takeoverOnly === true)
    setActionableOnly(params.get('actionable') === 'true' || stored.actionableOnly === true)
    setPreparedOnly(params.get('prepared') === 'true' || stored.preparedOnly === true)
    setUnreadOnly(params.get('unread') === 'true' || stored.unreadOnly === true)
    setAttachmentOnly(params.get('attachment') === 'true' || stored.attachmentOnly === true)
    setKnownSenderOnly(params.get('known') === 'true' || stored.knownSenderOnly === true)
    setIncludeSkipped(params.get('skipped') === 'true' || stored.includeSkipped === true)
    setDateFrom(params.get('from') ?? stored.dateFrom ?? '')
    setDateTo(params.get('to') ?? stored.dateTo ?? '')
    const mailboxParam = params.get('mailboxes')
    const nextMailboxes = mailboxParam !== null ? mailboxParam.split(',') : stored.mailboxIds
    setMailboxIds(Array.isArray(nextMailboxes) ? nextMailboxes.filter((id) => typeof id === 'string' && id) : [])
    const target = readEmailRouteSelection(routeSearch)
    linkedSelection.current = target
    const linkedId = target.messageId
    linkedMessageId.current = linkedId
    if (linkedId) humanOpened.current.add(linkedId)
    setSelectedRowId(linkedId ?? (target.threadId ? null : stored.selectedRowId ?? null))
    if ((linkedId || target.threadId) && window.innerWidth < 1280) setMobileDetailOpen(true)
    const linkedFolder = params.get('folder')
    const folderParam = linkedFolder ?? stored.folder
    if (folderParam && (WIRED_FOLDERS as readonly string[]).includes(folderParam)) {
      setFolder(folderParam as EmailsFolderKey)
    } else {
      setFolder('inbox')
    }
    setSearchInInbox(Boolean(nextQuery) && (
      linkedFolder === 'inbox' || (linkedFolder === null && stored.searchInInbox === true)
    ))
    setHideSortedInSearch(Boolean(nextQuery) && (
      params.get('hideSorted') === 'true' || (!params.has('q') && stored.hideSortedInSearch === true)
    ))
    try {
      const storedWidth = Number(window.localStorage.getItem(FOLDER_WIDTH_STORAGE_KEY))
      if (Number.isFinite(storedWidth) && storedWidth > 0) setFolderWidth(clampEmailsFolderWidth(storedWidth))
      if (window.localStorage.getItem(FOLDER_OPEN_STORAGE_KEY) === '0') setFolderOpen(false)
      if (window.localStorage.getItem(HIDE_SORTED_STORAGE_KEY) === '0') setHideSorted(false)
    } catch {
      // Blocked storage: the defaults stay.
    }
    setViewStateHydrated(true)
    setRouteSelectionRevision(++routeHydrationRevision.current)
  }, [routeSearch])

  // The search field applies while typing, after a short pause; a pending change is dropped on unmount.
  useEffect(() => {
    if (!viewStateHydrated) return
    const next = searchInput.trim()
    if (next === query) return
    // Clearing the field restores the full list at once, without waiting for a pause or Enter.
    if (next === '') {
      setQuery('')
      setSearchInInbox(false)
      setHideSortedInSearch(false)
      return
    }
    const timer = window.setTimeout(() => setQuery(next), SEARCH_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [searchInput, query, viewStateHydrated])

  // The mailbox list for the filter. A failed read leaves the list empty (the button then says so); the
  // selection is cleaned against it once it is known, so a stale stored id cannot filter to nothing.
  useEffect(() => {
    if (!viewStateHydrated) return
    let cancelled = false
    void getEmailMailboxes()
      .then((items) => {
        if (cancelled) return
        setMailboxOptions(items)
        setMailboxIds((current) => {
          const known = current.filter((id) => items.some((item) => item.id === id))
          return known.length === current.length ? current : known
        })
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [viewStateHydrated])

  const workspaceReadId = useRef(0)
  const workspaceOptions = useMemo<EmailWorkspaceOptions>(
    () => ({
      mode: 'feed' as const,
      compact: true,
      timeframe,
      search: query,
      limit: PAGE_SIZE,
      offset: 0,
      sort_preset: sortPreset,
      direction,
      folder: scopedFolder === 'inbox' || scopedFolder === 'archive' ? scopedFolder : undefined,
      not_sorted_out: searching && hideSortedInSearch ? true : undefined,
      importance_band: importanceBand || undefined,
      urgency_band: urgencyBand || undefined,
      takeover_status: takeoverOnly ? 'suggested' : undefined,
      actionable_only: actionableOnly || undefined,
      prepared_only: preparedOnly || undefined,
      unread: unreadOnly || undefined,
      has_attachments: attachmentOnly || undefined,
      known_sender: knownSenderOnly || undefined,
      include_skipped: includeSkipped || undefined,
      date_from: timeframe === 'custom' ? dateFrom || undefined : undefined,
      date_to: timeframe === 'custom' ? dateTo || undefined : undefined,
      source_account_ids: mailboxIds.length > 0 ? mailboxIds : undefined,
    }),
    [
      actionableOnly,
      preparedOnly,
      unreadOnly,
      attachmentOnly,
      mailboxIds,
      dateFrom,
      dateTo,
      direction,
      scopedFolder,
      searching,
      hideSortedInSearch,
      importanceBand,
      includeSkipped,
      knownSenderOnly,
      query,
      sortPreset,
      takeoverOnly,
      timeframe,
      urgencyBand,
    ]
  )

  // Older cached search pages predate the stored mail labels.
  const optionsSignature = useMemo(
    () => JSON.stringify({ ...workspaceOptions, mailLabels: searching || undefined }),
    [workspaceOptions, searching]
  )
  // Page 1 of the all/received list (searched or not) shows at once; Core answers the exact total separately.
  // (Core itself falls back to the exact path for filters it cannot defer.)
  const deferTotals = sortPreset === 'all' || sortPreset === 'received'
  const searchPlan = useMemo(
    () => (query ? planSearchWindows(timeframe) : []),
    [query, timeframe]
  )

  useEffect(() => {
    if (!viewStateHydrated) return
    let cancelled = false
    setLoading(true)
    setError(null)
    // Any filter, query or sort change starts a new list: loaded pages and their state are dropped.
    setExtraRows([])
    setSegments([])
    setSegmentBusy(false)
    setSegmentError(false)
    setSegmentVisible(false)
    setFirstPageFresh(false)
    setLoadingMore(false)
    setLoadMoreError(false)
    setExhausted(false)
    setPageHasMore(null)

    const readId = ++workspaceReadId.current
    const selectFrom = (workspace: EmailWorkspaceResponse) =>
      setSelectedRowId((current) => {
        // A search that matches nothing closes the open mail (also a deep-linked one).
        if (query && workspace.rows.length === 0) {
          linkedMessageId.current = null
          return null
        }
        if (current && (current === linkedMessageId.current || workspace.rows.some((row) => row.id === current))) return current
        return workspace.rows[0]?.id ?? null
      })
    // Stale while revalidate: the last list for exactly these options shows at once (also when the
    // search field is cleared and the unfiltered list comes back), the fresh read replaces it.
    const cached = readListCache(optionsSignature)
    if (cached) {
      setData(cached)
      selectFrom(cached)
    }
    void getEmailWorkspace({ ...workspaceOptions, defer_totals: deferTotals })
      .then((workspace) => {
        if (cancelled || readId !== workspaceReadId.current) return
        setData(workspace)
        // A page without its exact total is not cached; the cache only holds complete answers.
        if (workspace.meta.total !== null) writeListCache(optionsSignature, workspace)
        selectFrom(workspace)
        setFirstPageFresh(true)
        if (workspace.meta.total === null) {
          // The page is already shown; the exact total + metrics follow into the same view. A failure
          // leaves the total unknown (no number, never 0); a late answer of an older generation is dropped.
          void getEmailWorkspaceMetrics(workspaceOptions)
            .then((exact) => {
              if (cancelled || readId !== workspaceReadId.current) return
              const complete: EmailWorkspaceResponse = {
                ...workspace,
                meta: { ...workspace.meta, total: exact.meta.total, total_status: 'ready' },
                metrics: exact.metrics,
              }
              setData(complete)
              writeListCache(optionsSignature, complete)
            })
            .catch(() => undefined)
        }
      })
      .catch((loadError) => {
        if (cancelled) return
        // A cached list stays visible; the error only replaces an empty page.
        setError(
          loadError instanceof Error ? loadError.message : 'E-Mails konnten nicht geladen werden'
        )
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [workspaceOptions, optionsSignature, viewStateHydrated, query, deferTotals])

  async function handleClassificationChanged(mail: EmailWorkspaceDetail) {
    const readId = ++workspaceReadId.current
    // This refresh replaces the first page; pages loaded after it no longer line up and are dropped.
    setLoadingMore(false)
    const workspace = await getEmailWorkspace(workspaceOptions)
    if (readId !== workspaceReadId.current) return
    // React commits the corrected detail, active list and authoritative counts together.
    setData(workspace)
    setExtraRows([])
    setLoadMoreError(false)
    setExhausted(false)
    setPageHasMore(null)
    // The corrected detail replaces the shown one; a body the response does not repeat is kept, never blanked.
    setSelectedDetail((current) =>
      current?.id === mail.id
        ? { ...mail, body_html: mail.body_html ?? current.body_html, attachments: mail.attachments ?? current.attachments }
        : current
    )
    setSelectedRowId((current) =>
      current && (current === linkedMessageId.current || workspace.rows.some((row) => row.id === current))
        ? current : (workspace.rows[0]?.id ?? null)
    )
  }

  const rows = useMemo(
    () => {
      const all = [...(data?.rows ?? []), ...extraRows, ...segments.flatMap((segment) => segment.rows)]
      return all.map((row) => {
        const observed = readCommandViews.get(row.id)?.state
        if (observed) return { ...row, is_read: observed.is_read }
        return readStates.has(row.id) ? { ...row, is_read: readStates.get(row.id) ?? null } : row
      })
    },
    [data?.rows, extraRows, segments, readStates, readCommandViews]
  )
  // The list shows `visibleRows`; `rows` stays everything loaded so paging, counts and selection stay exact.
  const visibleRows = useMemo(
    () => (hideSortedInBrowse ? rows.filter((row) => !isSortedOutBySara(row)) : rows),
    [hideSortedInBrowse, rows]
  )
  function changeHideSorted(next: boolean) {
    setHideSorted(next)
    try {
      window.localStorage.setItem(HIDE_SORTED_STORAGE_KEY, next ? '1' : '0')
    } catch {
      // Blocked storage: the choice lasts for this session only.
    }
  }
  const firstPageTotal = data?.meta.total ?? data?.metrics?.total_rows ?? null
  // The count grows as the search rounds report in; after the last round it is the complete number.
  const totalRows =
    firstPageTotal === null
      ? null
      : firstPageTotal + segments.reduce((sum, segment) => sum + segment.total, 0)
  const firstPageHasMore =
    data !== null &&
    !exhausted &&
    (firstPageTotal !== null
      ? data.rows.length + extraRows.length < firstPageTotal
      : (pageHasMore ?? data.meta.has_more) === true)
  const segmentHasMore = segments.some(
    (segment) => !segment.exhausted && segment.rows.length < segment.total
  )
  const roundsPending = firstPageFresh && !segmentError && segments.length < searchPlan.length
  // The number is the exact total only once the first window's exact total is known AND every further search
  // window has reported its (exact, non-deferred) total. Before that it is a lower bound; after a failed window
  // it stays one.
  const totalComplete = firstPageTotal !== null && !segmentError && segments.length >= searchPlan.length
  const hasMore =
    data !== null &&
    !loadMoreError &&
    !segmentError &&
    (firstPageHasMore || segmentHasMore || roundsPending)

  // One page of search round `index + 2` (index into searchPlan). Rounds are fetched one at a time.
  const fetchSegmentPage = useCallback(
    (index: number, visible: boolean) => {
      const window = searchPlan[index]
      if (!window || segmentBusy) return
      const readId = workspaceReadId.current
      const existing = segments[index]
      const offset = existing?.rows.length ?? 0
      const loaded = new Set(rows.map((row) => row.id))
      setSegmentBusy(true)
      setSegmentVisible(visible)
      setSegmentError(false)
      void getEmailWorkspace({
        ...workspaceOptions,
        timeframe: 'custom',
        date_from: window.date_from,
        date_to: window.date_to,
        offset,
      })
        .then((workspace) => {
          if (readId !== workspaceReadId.current) return
          // Segment reads never opt into defer_totals, so their total is always exact.
          const total = workspace.meta.total ?? workspace.metrics?.total_rows ?? 0
          const fresh = workspace.rows.filter((row) => !loaded.has(row.id))
          setSegments((current) => {
            const next = [...current]
            const base = next[index] ?? { rows: [], total, exhausted: false }
            next[index] = {
              rows: [...base.rows, ...fresh],
              total,
              exhausted: workspace.rows.length === 0,
            }
            return next
          })
        })
        .catch(() => {
          if (readId === workspaceReadId.current) setSegmentError(true)
        })
        .finally(() => {
          if (readId === workspaceReadId.current) {
            setSegmentBusy(false)
            setSegmentVisible(false)
          }
        })
    },
    [rows, searchPlan, segmentBusy, segments, workspaceOptions]
  )

  // Rounds 2 and 3 start right behind the first page, one after the other, without a visible stage.
  useEffect(() => {
    if (!firstPageFresh || segmentBusy || segmentError) return
    if (segments.length < searchPlan.length) fetchSegmentPage(segments.length, false)
  }, [fetchSegmentPage, firstPageFresh, searchPlan.length, segmentBusy, segmentError, segments.length])

  const loadMore = useCallback(() => {
    if (!data || loadingMore || exhausted || segmentBusy) return
    if (!firstPageHasMore) {
      const index = segments.findIndex(
        (segment) => !segment.exhausted && segment.rows.length < segment.total
      )
      if (index >= 0) fetchSegmentPage(index, true)
      return
    }
    const readId = workspaceReadId.current
    const offset = data.rows.length + extraRows.length
    const loaded = new Set([...data.rows, ...extraRows].map((row) => row.id))
    setLoadingMore(true)
    setLoadMoreError(false)
    void getEmailWorkspace({ ...workspaceOptions, offset, defer_totals: deferTotals })
      .then((workspace) => {
        // A newer first-page read (filter, sort, correction refresh) owns the list now.
        if (readId !== workspaceReadId.current) return
        setExtraRows((current) => [
          ...current,
          ...workspace.rows.filter((row) => !loaded.has(row.id)),
        ])
        if (workspace.rows.length === 0) setExhausted(true)
        if (typeof workspace.meta.has_more === 'boolean') setPageHasMore(workspace.meta.has_more)
        setLoadingMore(false)
      })
      .catch(() => {
        if (readId !== workspaceReadId.current) return
        setLoadMoreError(true)
        setLoadingMore(false)
      })
  }, [data, deferTotals, exhausted, extraRows, fetchSegmentPage, firstPageHasMore, loadingMore, segmentBusy, segments, workspaceOptions])

  const selectedRow = useMemo(
    () => rows.find((row) => row.id === selectedRowId)
      ?? (linkedMessageId.current === selectedRowId
        ? (selectedDetail?.id === selectedRowId ? selectedDetail : null)
        : rows[0] ?? null),
    [rows, selectedRowId, selectedDetail]
  )
  const selectedMessageId = linkedMessageId.current === selectedRowId
    ? selectedRowId : selectedRow?.id ?? null
  const selectedMailDetail = selectedDetail?.id === selectedMessageId ? selectedDetail : null
  const readStateAccountId = selectedMailDetail?.source_account_id ?? selectedRow?.source_account_id ?? null
  const selectedReadView = selectedMessageId ? readCommandViews.get(selectedMessageId) : undefined
  const selectedReadState = selectedReadView?.state ?? null
  // Move targets are stored folders; label choices are fetched only when the label submenu opens.
  const [actionOptions, setActionOptions] = useState<{
    messageId: string
    moveTargets: { id: string; name: string }[]
    labelChoices?: { available: boolean; reason?: string | null; items: { name: string; active: boolean }[] }
  } | null>(null)

  const labelRequest = useRef<AbortController | null>(null)
  useEffect(() => {
    setActionOptions(null)
    if (!selectedMessageId || !readStateAccountId) return
    const controller = new AbortController()
    void getEmailActionOptions(readStateAccountId, selectedMessageId, false, controller.signal)
      .then((options) => {
        if (controller.signal.aborted) return
        setActionOptions(current => ({
          messageId: selectedMessageId,
          moveTargets: options.move_targets,
          labelChoices: current?.messageId === selectedMessageId ? current.labelChoices : undefined,
        }))
      })
      .catch(() => { /* The label menu also returns the stored folders on its next read. */ })
    return () => {
      controller.abort()
      labelRequest.current?.abort()
    }
  }, [selectedMessageId, readStateAccountId])

  const loadLabelChoices = useCallback(() => {
    if (!selectedMessageId || !readStateAccountId) return
    labelRequest.current?.abort()
    const controller = new AbortController()
    labelRequest.current = controller
    void getEmailActionOptions(readStateAccountId, selectedMessageId, true, controller.signal)
      .then(options => {
        if (controller.signal.aborted) return
        setActionOptions({ messageId: selectedMessageId, moveTargets: options.move_targets, labelChoices: options.labels })
      })
      .catch(() => {
        if (controller.signal.aborted) return
        setActionOptions(current => ({
          messageId: selectedMessageId, moveTargets: current?.moveTargets ?? [],
          labelChoices: { available: false, reason: 'MAIL_ACTION_OPTIONS_UNAVAILABLE', items: [] },
        }))
      })
  }, [selectedMessageId, readStateAccountId])

  useEffect(() => {
    if (!selectedMessageId || typeof readStateAccountId !== 'string' || !readStateAccountId) return
    const controller = new AbortController()
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const refresh = async () => {
      if (cancelled) return
      if (readOpenInFlight.current.has(selectedMessageId)) {
        timer = setTimeout(refresh, 2000)
        return
      }
      const openRevision = readOpenRevision.current
      try {
        const state = await getEmailReadState(readStateAccountId, selectedMessageId, controller.signal)
        if (cancelled) return
        // A status request started before this POST must not revert its in-flight optimistic state.
        if (readOpenInFlight.current.has(selectedMessageId) || openRevision !== readOpenRevision.current) {
          timer = setTimeout(refresh, 2000)
          return
        }
        // A lost action response cannot be resolved by an older read command.
        if (actionCommands.current.has(selectedMessageId) &&
            state.command?.request_id !== actionCommands.current.get(selectedMessageId)) {
          timer = setTimeout(refresh, 2000)
          return
        }
        if (state.command) readOpenUnknown.current.delete(selectedMessageId)
        const unavailable = readOpenUnknown.current.has(selectedMessageId)
        if (state.command || unavailable) {
          setReadCommandViews((current) => new Map(current).set(selectedMessageId, { state, unavailable }))
          setRowRead(selectedMessageId, state.is_read)
        }
        if (actionCommands.current.has(selectedMessageId) && state.command &&
            ['succeeded', 'failed', 'cancelled'].includes(state.command.status)) {
          await refreshContainerList()
          actionCommands.current.delete(selectedMessageId)
        }
        if (unavailable || state.command?.status === 'queued' || state.command?.status === 'processing') {
          timer = setTimeout(refresh, 2000)
        }
      } catch {
        if (cancelled) return
        if (readOpenInFlight.current.has(selectedMessageId) || openRevision !== readOpenRevision.current) {
          timer = setTimeout(refresh, 2000)
          return
        }
        setReadCommandViews((current) => new Map(current).set(selectedMessageId,
          { state: current.get(selectedMessageId)?.state ?? null, unavailable: true }))
        timer = setTimeout(refresh, 3000)
      }
    }
    void refresh()
    return () => {
      cancelled = true
      controller.abort()
      if (timer) clearTimeout(timer)
    }
    // setRowRead uses functional state updates; selection/options changes own this read lifecycle.
  }, [selectedMessageId, readStateAccountId, readStateRefresh, optionsSignature])

  useEffect(() => {
    setDetailsOpen(false)
  }, [selectedMessageId])

  useEffect(() => {
    if (!viewStateHydrated || routeSelectionRevision !== routeHydrationRevision.current ||
        routeSelection.messageId || !routeSelection.threadId) return
    const threadId = routeSelection.threadId
    const controller = new AbortController()
    let cancelled = false
    setDetailLoading(true)
    setDetailError(null)
    void resolveEmailThreadMessage(threadId, controller.signal)
      .then((messageId) => {
        if (cancelled || routeSelectionRevision !== routeHydrationRevision.current ||
            linkedSelection.current.threadId !== threadId || linkedSelection.current.messageId) return
        linkedMessageId.current = messageId
        if (messageId) humanOpened.current.add(messageId)
        setSelectedRowId(messageId)
      })
      .catch((loadError) => {
        if (cancelled || routeSelectionRevision !== routeHydrationRevision.current ||
            linkedSelection.current.threadId !== threadId || linkedSelection.current.messageId) return
        setDetailLoading(false)
        const message = loadError instanceof Error ? loadError.message : 'Die Unterhaltung konnte nicht geladen werden.'
        setDetailError(message)
        toast.error({ title: message })
      })
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [routeSelection.messageId, routeSelection.threadId, routeSelectionRevision, viewStateHydrated])

  useEffect(() => {
    if (!viewStateHydrated || routeSelectionRevision !== routeHydrationRevision.current) return
    const draftId = routeSelection.draftId
    if (!draftId) { openedRouteDraft.current = null; return }
    if (openedRouteDraft.current === draftId) return
    openedRouteDraft.current = draftId
    openComposer({ id: `emails-route-draft:${draftId}`, contactId: null, draftId }, {
      onClose: () => {
        const params = new URLSearchParams(window.location.search)
        if (params.get('draft') !== draftId || linkedSelection.current.draftId !== draftId) return
        openedRouteDraft.current = null
        linkedSelection.current.draftId = null
        params.delete('draft')
        lastWrittenSearch.current = params.toString()
        window.history.replaceState(null, '', `${window.location.pathname}${params.size ? `?${params}` : ''}`)
      },
    })
  }, [routeSelection.draftId, routeSelectionRevision, viewStateHydrated])

  useEffect(() => {
    if (!selectedMessageId) {
      setSelectedDetail(null)
      setDetailError(null)
      setInlineAttachmentUrls({})
      return
    }

    let cancelled = false
    setDetailLoading(true)
    setDetailError(null)
    setSelectedDetail(null)
    setInlineAttachmentUrls({})

    void getEmailWorkspaceDetail(selectedMessageId)
      .then((detail) => {
        if (!cancelled) setSelectedDetail(detail)
      })
      .catch((loadError) => {
        if (!cancelled) {
          const message = loadError instanceof Error ? loadError.message : 'Mail konnte nicht geladen werden'
          setDetailError(message)
          if (linkedMessageId.current === selectedMessageId) toast.error({ title: message })
        }
      })
      .finally(() => {
        if (!cancelled) setDetailLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [selectedMessageId])

  useEffect(() => {
    // The external-URL hydration effect above queues state changes. Do not serialize the previous
    // selection/timeframe from that same commit back over the newly requested URL.
    if (!viewStateHydrated || routeSelectionRevision !== routeHydrationRevision.current) return

    const state: PersistedViewState = {
      query,
      searchInput,
      timeframe,
      sortPreset,
      importanceBand,
      urgencyBand,
      takeoverOnly,
      actionableOnly,
      preparedOnly,
      unreadOnly,
      attachmentOnly,
      knownSenderOnly,
      includeSkipped,
      dateFrom,
      dateTo,
      mailboxIds,
      selectedRowId: selectedRow?.id ?? selectedRowId,
      folder,
      searchInInbox,
      hideSortedInSearch,
    }

    window.localStorage.setItem(VIEW_STATE_STORAGE_KEY, JSON.stringify(state))

    const params = new URLSearchParams(window.location.search)
    for (const key of [
      'q', 'timeframe', 'sort', 'direction', 'importance', 'urgency', 'takeover', 'actionable', 'prepared', 'unread', 'attachment',
      'known', 'skipped', 'from', 'to', 'mailboxes', 'folder', 'hideSorted', 'email', 'message', 'thread', 'draft',
    ]) params.delete(key)
    if (query) params.set('q', query)
    if (timeframe !== DEFAULT_TIMEFRAME) params.set('timeframe', timeframe)
    if (sortPreset !== 'all') params.set('sort', sortPreset)
    if (importanceBand) params.set('importance', importanceBand)
    if (urgencyBand) params.set('urgency', urgencyBand)
    if (takeoverOnly) params.set('takeover', 'true')
    if (actionableOnly) params.set('actionable', 'true')
    if (preparedOnly) params.set('prepared', 'true')
    if (unreadOnly) params.set('unread', 'true')
    if (attachmentOnly) params.set('attachment', 'true')
    if (knownSenderOnly) params.set('known', 'true')
    if (includeSkipped) params.set('skipped', 'true')
    if (dateFrom) params.set('from', dateFrom)
    if (dateTo) params.set('to', dateTo)
    if (mailboxIds.length > 0) params.set('mailboxes', mailboxIds.join(','))
    if (folder !== 'inbox' || (searching && searchInInbox)) params.set('folder', folder)
    if (searching && hideSortedInSearch) params.set('hideSorted', 'true')
    const currentEmailId = selectedRow?.id ?? selectedRowId
    if (linkedSelection.current.threadId) params.set('thread', linkedSelection.current.threadId)
    else if (currentEmailId) params.set('message', currentEmailId)
    if (linkedSelection.current.draftId) params.set('draft', linkedSelection.current.draftId)

    const nextUrl = `${window.location.pathname}${params.toString() ? `?${params.toString()}` : ''}`
    lastWrittenSearch.current = params.toString()
    window.history.replaceState(null, '', nextUrl)
  }, [
    actionableOnly,
    preparedOnly,
    unreadOnly,
    attachmentOnly,
    dateFrom,
    dateTo,
    folder,
    importanceBand,
    includeSkipped,
    hideSortedInSearch,
    knownSenderOnly,
    mailboxIds,
    query,
    routeSelectionRevision,
    searchInput,
    searchInInbox,
    searching,
    selectedRow?.id,
    selectedRowId,
    sortPreset,
    takeoverOnly,
    timeframe,
    urgencyBand,
    viewStateHydrated,
  ])

  useEffect(() => {
    if (!selectedDetail?.attachments?.length) {
      setInlineAttachmentUrls({})
      return
    }

    const inlineAttachments = selectedDetail.attachments.filter(
      (attachment) => Boolean(normalizeCid(attachment.content_id))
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
          const downloadUrl = await assetsAPI.createDownloadUrl(attachment.asset_id, {
            ttl_seconds: 60 * 15,
          })
          return [cid, downloadUrl.url] as const
        }
        const fallbackUrl = getAttachmentFallbackUrl(attachment)
        if (fallbackUrl) return [cid, fallbackUrl] as const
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
          inlineError instanceof Error ? inlineError.message : 'Bilder konnten nicht geladen werden'
        )
      })

    return () => {
      cancelled = true
    }
  }, [selectedDetail])

  useEffect(() => {
    const container = splitContainerRef.current
    if (!container) return

    const width = container.getBoundingClientRect().width
    const saved = window.localStorage.getItem(SPLIT_STORAGE_KEY)
    const savedWidth = saved ? Number(saved) : Number.NaN
    const initialWidth = Number.isFinite(savedWidth) ? savedWidth : width * SPLIT_DEFAULT_RATIO

    setListPaneWidth(clampListPaneWidth(initialWidth, width))
  }, [])

  useEffect(() => {
    const handleResize = () => {
      const container = splitContainerRef.current
      if (!container) return

      setListPaneWidth((current) => {
        const width = container.getBoundingClientRect().width
        const next = clampListPaneWidth(current ?? width * SPLIT_DEFAULT_RATIO, width)
        window.localStorage.setItem(SPLIT_STORAGE_KEY, String(Math.round(next)))
        return next
      })
    }

    window.addEventListener('resize', handleResize)
    return () => window.removeEventListener('resize', handleResize)
  }, [])

  // The folder column takes width from the list and reading area: keep the list pane inside its limits.
  const folderLayoutSeen = useRef(false)
  useEffect(() => {
    if (!folderLayoutSeen.current) {
      folderLayoutSeen.current = true
      return
    }
    const container = splitContainerRef.current
    if (!container) return
    setListPaneWidth((current) =>
      current === null ? current : clampListPaneWidth(current, container.getBoundingClientRect().width)
    )
  }, [folderOpen, folderWidth])

  const loadDrafts = useCallback(async (cursor: string | null) => {
    const requestId = ++draftsRequest.current
    if (cursor) setDraftsLoadingMore(true)
    try {
      const page = await outboundApi.drafts({ limit: DRAFTS_PAGE_SIZE, cursor })
      if (requestId !== draftsRequest.current) return
      setDrafts((current) => (cursor ? [...current, ...page.items] : page.items))
      setDraftsTotal(page.total)
      setDraftsCursor(page.next_cursor ?? null)
      setDraftsError(false)
    } catch {
      if (requestId === draftsRequest.current) setDraftsError(true)
    } finally {
      if (requestId === draftsRequest.current) {
        setDraftsLoading(false)
        setDraftsLoadingMore(false)
      }
    }
  }, [])

  // The first page loads with the route (the folder shows the real count), again when the folder opens and
  // when the composer closes, because that is when a draft was saved, sent or discarded.
  const composerRequest = useComposerRequest()
  const composerWasOpen = useRef(false)
  useEffect(() => {
    if (!viewStateHydrated) return
    void loadDrafts(null)
  }, [viewStateHydrated, folder, loadDrafts])
  useEffect(() => {
    if (composerRequest) {
      composerWasOpen.current = true
      return
    }
    if (composerWasOpen.current) {
      composerWasOpen.current = false
      void loadDrafts(null)
    }
  }, [composerRequest, loadDrafts])

  function openDraft(draft: OutboundDraft) {
    setSelectedDraftId(draft.id)
    openComposer({
      id: `draft:${draft.id}:${Date.now()}`,
      contactId: draft.contact_id,
      draftId: draft.id,
      kind: 'new',
    })
  }

  async function confirmDeleteDraft() {
    const target = draftToDelete
    if (!target) return
    setDraftDeleting(true)
    try {
      await outboundApi.discardDraft(target.id, target.version, crypto.randomUUID())
      setDrafts((current) => current.filter((draft) => draft.id !== target.id))
      setDraftsTotal((current) => (current === null ? current : Math.max(current - 1, 0)))
      setDraftToDelete(null)
    } catch {
      toast.error({ title: tFolders('deleteFailed') })
    } finally {
      setDraftDeleting(false)
    }
  }

  function selectFolder(next: EmailsFolderKey) {
    setFolder(next)
    setSearchInInbox(searching && next === 'inbox')
    if (next === 'drafts') setMobileDetailOpen(false)
  }

  function handleDraftsKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    const index = drafts.findIndex((draft) => draft.id === selectedDraftId)
    if (event.key === 'Enter' && index >= 0) {
      event.preventDefault()
      openDraft(drafts[index]!)
      return
    }
    const step = event.key === 'ArrowDown' || event.key === 'j' ? 1 : event.key === 'ArrowUp' || event.key === 'k' ? -1 : 0
    if (step === 0 || drafts.length === 0) return
    event.preventDefault()
    const next = drafts[Math.min(Math.max(index + step, 0), drafts.length - 1)]
    if (next) setSelectedDraftId(next.id)
  }

  useEffect(() => {
    if (!isResizingSplit) return

    const handlePointerMove = (event: PointerEvent) => {
      const container = splitContainerRef.current
      if (!container) return

      const rect = container.getBoundingClientRect()
      const next = clampListPaneWidth(event.clientX - rect.left, rect.width)
      setListPaneWidth(next)
      window.localStorage.setItem(SPLIT_STORAGE_KEY, String(Math.round(next)))
    }

    const stopResize = () => {
      setIsResizingSplit(false)
    }

    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
    window.addEventListener('pointermove', handlePointerMove)
    window.addEventListener('pointerup', stopResize)
    window.addEventListener('pointercancel', stopResize)

    return () => {
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
      window.removeEventListener('pointermove', handlePointerMove)
      window.removeEventListener('pointerup', stopResize)
      window.removeEventListener('pointercancel', stopResize)
    }
  }, [isResizingSplit])

  function resetFilters() {
    setImportanceBand('')
    setUrgencyBand('')
    setTakeoverOnly(false)
    setActionableOnly(false)
    setPreparedOnly(false)
    setUnreadOnly(false)
    setAttachmentOnly(false)
    setKnownSenderOnly(false)
    setIncludeSkipped(false)
    setDateFrom('')
    setDateTo('')
    setMailboxIds([])
    setTimeframe(DEFAULT_TIMEFRAME)
  }

  function resetFiltersAndSearch() {
    resetFilters()
    setQuery('')
    setSearchInput('')
    setSearchInInbox(false)
    setHideSortedInSearch(false)
  }

  // The one reset of the toolbar popover and the phone sheet: every filter (quick chips included), the search text and
  // the hide-sorted view setting back to their defaults. The view-state effect then rewrites the URL and the storage.
  function resetAllFilters() {
    resetFiltersAndSearch()
    changeHideSorted(true)
  }

  // A mail counts as opened when it has been shown in the reading pane for MARK_READ_DWELL_MS, however it got
  // opened by a human (row click, Enter, J/K or a deep link; never the automatic first selection or a restored
  // selection); see the effect below. Changing the selection earlier cancels it, and list loads, hover or prefetch never mark anything.
  // Unread (false) and unknown (null) rows are marked; a row known read (true) or without a source account is
  // not touched. One request per message per session; Core retries a durable command, never a guessed outcome.
  function setRowRead(rowId: string, isRead: boolean | null) {
    setReadStates((current) => {
      const next = new Map(current)
      next.set(rowId, isRead)
      return next
    })
    const cached = listCacheMemory.get(optionsSignature)
    if (cached) {
      writeListCache(optionsSignature, {
        ...cached,
        rows: cached.rows.map((entry) => (entry.id === rowId ? { ...entry, is_read: isRead } : entry)),
      })
    }
  }

  async function refreshContainerList() {
    const readId = ++workspaceReadId.current
    const workspace = await getEmailWorkspace(workspaceOptions)
    if (readId !== workspaceReadId.current) return
    setData(workspace)
    writeListCache(optionsSignature, workspace)
    setExtraRows([])
    setSegments([])
    setSegmentBusy(false)
    setSegmentError(false)
    setSegmentVisible(false)
    setLoadingMore(false)
    setLoadMoreError(false)
    setExhausted(false)
    setPageHasMore(null)
  }

  async function actOnSelectedMessage(action: 'archive' | 'trash' | 'restore' | 'move' | 'set_read' | 'set_flag'
    | 'label_add' | 'label_remove', desired?: boolean, params?: Record<string, unknown>) {
    const row = selectedMailDetail
    const accountId = typeof row?.source_account_id === 'string' ? row.source_account_id : null
    if (!row || !accountId || actionCommands.current.has(row.id) || readOpenInFlight.current.has(row.id)) return
    // Explicit unread intent must survive the dwell timer while this reader stays open.
    if (action === 'set_read' && desired === false) openRequested.current.add(row.id)
    // Retain this exact mail in the reader when the projected Inbox membership changes.
    linkedMessageId.current = row.id
    const requestId = crypto.randomUUID()
    actionCommands.current.set(row.id, requestId)
    readOpenInFlight.current.add(row.id)
    readOpenRevision.current++
    try {
      const state = await submitEmailAction(accountId, row.id, action, requestId, desired, params)
      readOpenUnknown.current.delete(row.id)
      setReadCommandViews((current) => new Map(current).set(row.id, { state, unavailable: false }))
      setRowRead(row.id, state.is_read)
      await refreshContainerList()
    } catch {
      // An unknown HTTP outcome is reconciled by GET; it is never declared a failed provider write.
      readOpenUnknown.current.add(row.id)
      setReadCommandViews((current) => new Map(current).set(row.id,
        { state: current.get(row.id)?.state ?? null, unavailable: true }))
    } finally {
      readOpenInFlight.current.delete(row.id)
      setReadStateRefresh((revision) => revision + 1)
    }
  }

  function markReadAfterDwell(row: EmailWorkspaceRow, accountId: string) {
    if (openRequested.current.has(row.id) || actionCommands.current.has(row.id)) return
    openRequested.current.add(row.id)
    readOpenRevision.current++
    readOpenInFlight.current.add(row.id)
    readOpenUnknown.current.delete(row.id)
    setReadCommandViews((current) => {
      const next = new Map(current)
      next.delete(row.id)
      return next
    })
    // A known terminal result supplies its read flag and hint together; an unknown outcome stays visible.
    setRowRead(row.id, true)
    void markEmailOpened(accountId, row.id)
      .then((state) => {
        readOpenInFlight.current.delete(row.id)
        setReadCommandViews((current) => new Map(current).set(row.id, { state, unavailable: false }))
        setRowRead(row.id, state.is_read)
        setReadStateRefresh((revision) => revision + 1)
      })
      .catch(() => {
        readOpenInFlight.current.delete(row.id)
        readOpenUnknown.current.add(row.id)
        setReadCommandViews((current) => new Map(current).set(row.id, { state: null, unavailable: true }))
        // Never infer a terminal failure from a lost response. GET resolves the durable outcome.
        setReadStateRefresh((revision) => revision + 1)
      })
  }

  function selectRow(row: EmailWorkspaceRow, openDetail = true) {
    linkedMessageId.current = null
    linkedSelection.current = { ...linkedSelection.current, messageId: row.id, threadId: null }
    humanOpened.current.add(row.id)
    setHumanOpenTick((tick) => tick + 1)
    setSelectedRowId(row.id)
    if (openDetail) {
      setMobileDetailOpen(
        typeof window !== 'undefined' ? window.matchMedia('(max-width: 1279px)').matches : false
      )
    }
  }

  function selectRelative(step: 1 | -1) {
    if (visibleRows.length === 0) return
    const current = visibleRows.findIndex((row) => row.id === selectedRow?.id)
    const next = visibleRows[Math.min(Math.max(current + step, 0), visibleRows.length - 1)]
    if (!next) return
    selectRow(next, false)
    window.requestAnimationFrame(() =>
      document.getElementById(`email-row-${next.id}`)?.scrollIntoView({ block: 'nearest' })
    )
  }

  function handleListKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.metaKey || event.ctrlKey || event.altKey) return
    const key = event.key.toLowerCase()
    if (key === 'j' || key === 'arrowdown') selectRelative(1)
    else if (key === 'k' || key === 'arrowup') selectRelative(-1)
    else if (key === 'enter' && selectedRow) selectRow(selectedRow)
    else return
    event.preventDefault()
  }

  function resetSplitWidth() {
    const container = splitContainerRef.current
    if (!container) return

    const width = container.getBoundingClientRect().width
    const next = clampListPaneWidth(width * SPLIT_DEFAULT_RATIO, width)
    setListPaneWidth(next)
    window.localStorage.setItem(SPLIT_STORAGE_KEY, String(Math.round(next)))
  }

  async function openAttachment(attachment: EmailWorkspaceAttachment) {
    try {
      setAttachmentLoadingId(attachment.id)
      if (attachment.asset_id && attachment.dam_ingest_status === 'ready') {
        const downloadUrl = await assetsAPI.createDownloadUrl(attachment.asset_id, {
          ttl_seconds: 60 * 15,
        })
        window.open(downloadUrl.url, '_blank', 'noopener,noreferrer')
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
        openError instanceof Error ? openError.message : 'Anhang konnte nicht geöffnet werden'
      )
    } finally {
      setAttachmentLoadingId(null)
    }
  }

  // Reply opens the app-wide drawer composer for the selected message (detail wins over the list row).
  const replyRequest = useMemo(
    () => buildReplyRequest(selectedMailDetail ?? selectedRow),
    [selectedMailDetail, selectedRow]
  )
  const replyHandler = useMemo(
    () =>
      replyRequest
        ? () => {
            // One drawer at a time on the phone: the composer replaces the reading drawer.
            setMobileDetailOpen(false)
            openComposer({ ...replyRequest, id: `${replyRequest.id}:${Date.now()}` })
          }
        : undefined,
    [replyRequest]
  )

  // Reply all and forward: Core builds the saved draft from the message (same eligibility as reply),
  // the composer then opens that draft.
  const openDraftFromMessage = useCallback(
    async (kind: 'reply_all' | 'forward') => {
      if (!replyRequest?.reply) return
      try {
        const draft = await outboundApi.draftFromMessage(replyRequest.reply.messageId, kind, crypto.randomUUID())
        setMobileDetailOpen(false)
        openComposer({
          ...replyRequest,
          id: `${replyRequest.id}:${kind}:${Date.now()}`,
          kind: kind === 'reply_all' ? 'replyAll' : 'forward',
          draftId: draft.id,
          reply: null,
        })
      } catch (draftError) {
        setDetailError(draftError instanceof Error ? draftError.message : 'Entwurf konnte nicht erstellt werden')
      }
    },
    [replyRequest]
  )
  const replyAllHandler = useMemo(
    () => (replyRequest?.reply ? () => void openDraftFromMessage('reply_all') : undefined),
    [replyRequest, openDraftFromMessage]
  )
  const forwardHandler = useMemo(
    () => (replyRequest?.reply ? () => void openDraftFromMessage('forward') : undefined),
    [replyRequest, openDraftFromMessage]
  )

  useEffect(() => {
    if (!replyHandler) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() !== 'r' || event.metaKey || event.ctrlKey || event.altKey) return
      const target = event.target as HTMLElement | null
      if (target?.closest('input, textarea, select, [contenteditable="true"], [role="dialog"]')) return
      event.preventDefault()
      replyHandler()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [replyHandler])

  // Toolbar. Metrics are computed by Core over the rows matching ALL active filters, so
  // metrics.lane_d.importance_high is the count of high-importance mails within the other active
  // filters (equal to the total while the chip itself is on). Only valid while this chip's own band
  // filter is unset or high; "needs you" has no metric and is only known as the total while on.
  const metrics = data?.metrics
  const importanceCount =
    metrics && (importanceBand === '' || importanceBand === 'high') ? metrics.lane_d.importance_high : null
  const urgencyCount =
    metrics && (urgencyBand === '' || urgencyBand === 'high') ? metrics.lane_d.urgency_high : null
  // Core computes both over the rows matching the other active filters; always a number once Core answered.
  const needsYouCount = metrics?.actionable_total ?? null
  const preparedCount = metrics?.prepared_total ?? null
  // Core counts both within the other active filters (not the chip's own); is_read null rows are neither read nor unread.
  const unreadCount = metrics?.unread_total ?? null
  const attachmentCount = metrics?.attachments_total ?? null
  const chips: EmailsToolbarChip[] = [
    {
      key: 'important',
      label: tToolbar('chipImportant'),
      count: importanceCount,
      active: importanceBand === 'high',
      onToggle: () => setImportanceBand((current) => (current === 'high' ? '' : 'high')),
    },
    {
      key: 'urgent',
      label: tToolbar('chipUrgent'),
      count: urgencyCount,
      active: urgencyBand === 'high',
      onToggle: () => setUrgencyBand((current) => (current === 'high' ? '' : 'high')),
    },
    {
      key: 'prepared',
      label: tToolbar('chipPrepared'),
      count: preparedCount,
      active: preparedOnly,
      hint: tToolbar('preparedHint'),
      onToggle: () => setPreparedOnly((current) => !current),
    },
    {
      key: 'needsYou',
      label: tToolbar('chipNeedsYou'),
      count: needsYouCount,
      active: actionableOnly,
      hint: tToolbar('needsYouHint'),
      onToggle: () => setActionableOnly((current) => !current),
    },
    {
      key: 'unread',
      label: tToolbar('chipUnread'),
      count: unreadCount,
      active: unreadOnly,
      hint: tToolbar('unreadHint'),
      onToggle: () => setUnreadOnly((current) => !current),
    },
    {
      key: 'attachment',
      label: tToolbar('chipAttachment'),
      count: attachmentCount,
      active: attachmentOnly,
      hint: tToolbar('attachmentHint'),
      onToggle: () => setAttachmentOnly((current) => !current),
    },
  ]
  const activeFilterCount =
    (timeframe !== DEFAULT_TIMEFRAME ? 1 : 0) +
    (knownSenderOnly ? 1 : 0) +
    (includeSkipped ? 1 : 0) +
    (takeoverOnly ? 1 : 0) +
    (importanceBand && importanceBand !== 'high' ? 1 : 0) +
    (urgencyBand && urgencyBand !== 'high' ? 1 : 0)
  const hasActiveFilters =
    activeFilterCount > 0 || mailboxIds.length > 0 || importanceBand === 'high' || urgencyBand === 'high' || actionableOnly || preparedOnly || unreadOnly || attachmentOnly
  // Reset is available whenever anything differs from the defaults: the popover filters, the quick chips (also the two
  // that never counted into activeFilterCount: Ungelesen, Mit Anhang), mailboxes, search text, hide-sorted switched off.
  const resetAvailable = hasActiveFilters || query !== '' || searchInput !== '' || !hideSorted || dateFrom !== '' || dateTo !== ''
  const shownRows = visibleRows.length
  // Unknown total: empty. Windows still to count: a lower bound "N+" (one form on every width), never a bare partial
  // sum. All windows summed: the exact number. Numbers use the UI locale's grouping in every state.
  const countLocale = useLocale()
  const formatCount = (value: number) => value.toLocaleString(countLocale)
  const countTotal =
    totalRows === null ? '' : totalComplete ? formatCount(totalRows) : tToolbar('countAtLeast', { count: formatCount(totalRows) })
  const countLong =
    totalRows === null
      ? ''
      : !totalComplete || shownRows < totalRows
        ? tToolbar('countOf', { shown: formatCount(shownRows), total: countTotal })
        : tToolbar('countMails', { count: totalRows })
  const countShort =
    totalRows === null ? '' : !totalComplete ? countTotal : formatCount(shownRows < totalRows ? shownRows : totalRows)
  // What the number does not cover, in Core's own numbers (rule 1: the list never looks more complete than it is).
  const countHint = (() => {
    // The hint's "all listed" / "loaded of total" lines would claim completeness before every window is counted.
    if (totalRows === null || !metrics || !totalComplete) return null
    const parts: string[] = []
    if (rows.length < totalRows) parts.push(tToolbar('countHintLoaded', { loaded: rows.length, total: totalRows }))
    const sortedTotal = metrics.lane_a.drop + metrics.lane_a.quarantine + metrics.lane_b.suppress
    if (hideSortedInBrowse && sortedTotal > 0) parts.push(tToolbar('countHintSorted', { count: sortedTotal }))
    const visibility = metrics.visibility
    if (visibility && visibility.hidden_total > 0) {
      const reasons = visibility.hidden_by_reason
      const reasonParts: string[] = []
      const deleted = (reasons.soft_deleted ?? 0) + (reasons.provider_deleted ?? 0)
      if (deleted > 0) reasonParts.push(tToolbar('reasonDeleted', { count: deleted }))
      if ((reasons.superseded ?? 0) > 0) reasonParts.push(tToolbar('reasonSuperseded', { count: reasons.superseded ?? 0 }))
      if ((reasons.draft ?? 0) > 0) reasonParts.push(tToolbar('reasonDraft', { count: reasons.draft ?? 0 }))
      if ((reasons.non_correspondence ?? 0) > 0) reasonParts.push(tToolbar('reasonOtherKind', { count: reasons.non_correspondence ?? 0 }))
      if ((reasons.direction ?? 0) > 0) reasonParts.push(tToolbar('reasonDirection', { count: reasons.direction ?? 0 }))
      if ((reasons.workspace_filters ?? 0) > 0) reasonParts.push(tToolbar('reasonFilters', { count: reasons.workspace_filters ?? 0 }))
      parts.push(
        tToolbar('countHintHidden', {
          hidden: visibility.hidden_total,
          source: visibility.source_total,
          reasons: reasonParts.join(', '),
        })
      )
    }
    return parts.length > 0 ? parts.join(' ') : tToolbar('countHintComplete', { total: totalRows })
  })()
  const inDrafts = folder === 'drafts'
  const draftsCountLong =
    draftsTotal === null
      ? ''
      : drafts.length < draftsTotal
        ? tFolders('countDraftsOf', { shown: drafts.length, total: draftsTotal })
        : tFolders('countDrafts', { count: draftsTotal })
  const draftsCountShort = draftsTotal === null ? '' : String(drafts.length < draftsTotal ? drafts.length : draftsTotal)
  const folderItems: EmailsFolderItem[] = [
    { key: 'inbox', label: tFolders('inbox'), icon: 'navigation.inbox', count: null },
    { key: 'drafts', label: tFolders('drafts'), icon: 'action.edit', count: draftsTotal },
    { key: 'sent', label: tFolders('sent'), icon: 'action.send', count: null },
    ...(
      [
        ['followUp', 'followUp', 'action.snooze'],
      ] as const
    ).map(([key, label, icon]) => ({
      key,
      label: tFolders(label),
      icon,
      count: null,
      disabled: true,
      disabledReason: tFolders('notWired', { name: tFolders(label) }),
    })),
    { key: 'archive', label: tFolders('archive'), icon: 'action.archive', count: null },
  ]
  const draftRows: EmailListRowViewModel[] = drafts.map((draft) => ({
    id: draft.id,
    senderName:
      draft.to_addrs
        .map((address) => address.name?.trim() || address.email)
        .filter(Boolean)
        .join(', ') || tFolders('noRecipient'),
    subject: draft.subject.trim() || tFolders('noSubject'),
    preview: draftSnippet(draft),
    receivedAt: draft.updated_at,
    unread: false,
    selected: draft.id === selectedDraftId,
    marks: { important: false, urgent: false, prepared: false },
    hasAttachment: false,
  }))

  // The phone has no toolbar: the footer's search and filter drawers carry its controls.
  const isPhone = useMobileNavigationViewport()
  // Dwell timer for mark-read: the mail shown in the reading pane (inline from 1280 px, otherwise the open sheet),
  // with its content loaded, is marked once it has stayed shown for MARK_READ_DWELL_MS.
  const dwellRowId = selectedRow?.id ?? null
  const dwellIsRead = selectedRow?.is_read
  const dwellShown = selectedDetail?.id === dwellRowId
  useEffect(() => {
    const row = selectedRow
    if (!row || !dwellShown || row.is_read === true || !humanOpened.current.has(row.id)) return
    if (!mobileDetailOpen && !window.matchMedia('(min-width: 1280px)').matches) return
    const accountId = typeof row.source_account_id === 'string' ? row.source_account_id : null
    if (!accountId || openRequested.current.has(row.id)) return
    const timer = window.setTimeout(() => markReadAfterDwell(row, accountId), MARK_READ_DWELL_MS)
    return () => window.clearTimeout(timer)
    // Restart only when the shown mail, its read state or the pane visibility changes, not on every list refresh.
  }, [dwellRowId, dwellIsRead, dwellShown, mobileDetailOpen, humanOpenTick])
  // The opened mail counts as a visit under the same conditions as reading it above, so "where I was"
  // can lead back to exactly this mail. The event carries no subject: Core resolves it for the owner.
  const visitedMailId = selectedRow && dwellShown && humanOpened.current.has(selectedRow.id)
    && (mobileDetailOpen || (typeof window !== 'undefined' && window.matchMedia?.('(min-width: 1280px)').matches))
    ? selectedRow.id
    : null
  useActivityDestination(visitedMailId
    ? {
        objectType: 'email_message',
        objectId: visitedMailId,
        objectTitle: 'E-Mail',
        canonicalHref: `/emails?message=${visitedMailId}`,
        surface: 'emails',
      }
    : null)
  useEffect(() => {
    publishEmailsActiveFilterCount(activeFilterCount + (importanceBand === 'high' ? 1 : 0) + (urgencyBand === 'high' ? 1 : 0) + (actionableOnly ? 1 : 0) + (preparedOnly ? 1 : 0) + (unreadOnly ? 1 : 0) + (attachmentOnly ? 1 : 0))
  }, [activeFilterCount, importanceBand, urgencyBand, actionableOnly, preparedOnly, unreadOnly, attachmentOnly])
  useEffect(() => {
    if (!isPhone) setEmailsPhoneSheet(null)
  }, [isPhone])
  useEffect(
    () => () => {
      setEmailsPhoneSheet(null)
      publishEmailsActiveFilterCount(0)
    },
    []
  )
  const filterContent = (
  <EmailsFilterPopover
    timeframe={timeframe}
    onTimeframeChange={setTimeframe}
    dateFrom={dateFrom}
    dateTo={dateTo}
    onDateFromChange={setDateFrom}
    onDateToChange={setDateTo}
    knownSenderOnly={knownSenderOnly}
    onKnownSenderOnlyChange={setKnownSenderOnly}
    includeSkipped={includeSkipped}
    onIncludeSkippedChange={setIncludeSkipped}
    hideSorted={searching ? hideSortedInSearch : hideSorted}
    onHideSortedChange={searching ? setHideSortedInSearch : changeHideSorted}
    onReset={resetAllFilters}
    hasActiveFilters={resetAvailable}
  />
  )

  // The search spinner: from typing (before the debounced request goes out) until the first page and
  // rounds 2 and 3 have all settled. Search only: a filter change with an empty query does not spin.
  const typedQuery = searchInput.trim()
  const searchBusy =
    (typedQuery !== '' || query !== '') &&
    (typedQuery !== query || loading || segmentBusy || roundsPending)

  const sortOptions = SORT_VALUES.map((value) => ({ value, label: t(`sortOptions.${value}`) }))

  // The empty state is only for a successful answer that was empty. Until one arrives (or a cached,
  // non-empty list stands in) the list shows its skeleton.
  // Search rounds 2 and 3 run behind the first page and never bring the skeleton back: a first page
  // with 0 rows shows the empty state at once and rows appear as the rounds report in.
  const listPending = rows.length === 0 && ((!data && !error) || loading)

  const listRows = useMemo(
    () => visibleRows.map((row) => {
      const result = toListRow(row, row.id === selectedRow?.id)
      const notice = readCommandNotice(readCommandViews.get(row.id))
      return notice ? { ...result, preview: tReading(`actionStateList.${notice}`) } : result
    }),
    [visibleRows, selectedRow?.id, readCommandViews, tReading]
  )

  const selectedAccount = readStateAccountId
    ? mailboxOptions.find((account) => account.id === readStateAccountId)
    : undefined
  const detailProps = {
    row: selectedRow,
    detail: selectedMailDetail,
    loading: detailLoading,
    listPending,
    error: detailError,
    readState: selectedReadState,
    readStateUnavailable: selectedReadView?.unavailable === true,
    inlineAttachmentUrls,
    attachmentLoadingId,
    detailsOpen,
    onToggleDetails: () => setDetailsOpen((value) => !value),
    onReply: replyHandler,
    onReplyAll: replyAllHandler,
    onForward: forwardHandler,
    onArchive: selectedMailDetail && typeof readStateAccountId === 'string' &&
      mailboxOptions.some((account) => account.id === readStateAccountId)
      ? () => void actOnSelectedMessage('archive') : undefined,
    ...((selectedMailDetail && typeof readStateAccountId === 'string' &&
      mailboxOptions.some((account) => account.id === readStateAccountId)) ? {
      onTrash: () => void actOnSelectedMessage('trash'),
      onRestore: () => void actOnSelectedMessage('restore'),
      onSetFlag: () => void actOnSelectedMessage('set_flag', true),
      onClearFlag: () => void actOnSelectedMessage('set_flag', false),
      onMarkUnread: () => void actOnSelectedMessage('set_read', false),
      moveTargets: actionOptions?.messageId === selectedMailDetail.id ? actionOptions.moveTargets : [],
      onMove: (targetId: string) => void actOnSelectedMessage('move', undefined, { external_container: targetId }),
      labelChoices: actionOptions?.messageId === selectedMailDetail.id ? actionOptions.labelChoices : undefined,
      onLoadLabels: loadLabelChoices,
      onLabel: (label: string, active: boolean) =>
        void actOnSelectedMessage(active ? 'label_remove' : 'label_add', undefined, { label }),
    } : {}),
    actionCapabilities: selectedAccount?.action_capabilities,
    accountProvider: selectedAccount?.provider,
    onOpenAttachment: (attachment: EmailWorkspaceAttachment) => void openAttachment(attachment),
    onClassificationChanged: handleClassificationChanged,
    onSummary: (emailId: string, summary: string) =>
      setSelectedDetail((current) => (current?.id === emailId ? { ...current, ai_summary: summary } : current)),
  }

  const mailboxControl = {
    options: mailboxOptions.map((item) => ({ id: item.id, label: item.label || item.email, email: item.email })),
    selected: mailboxIds,
    // Picking every mailbox is the same as picking none: no filter on the wire.
    onChange: (ids: string[]) => {
      setMailboxIds(ids.length >= mailboxOptions.length ? [] : ids)
      // An archive import (OLM/PST) holds old mail: the default 30 day window would show it empty.
      // Only the untouched default moves; a window the user chose stays.
      if (
        ids.length > 0 &&
        timeframe === DEFAULT_TIMEFRAME &&
        ids.every((id) => mailboxOptions.find((item) => item.id === id)?.provider === 'mail_import')
      ) {
        setTimeframe('all')
      }
    },
  }

  return (
    <main
      data-phone={isPhone || undefined}
      // The phone list stands on the canvas, the default ground; the footer fade follows it.
      data-sara-page-ground={isPhone ? undefined : 'surface'}
      className={cn(
        styles.shell,
        // The app frame's <main> is the grid cell below the command bar (44 px) or between the phone bar and
        // footer: fill that cell. A viewport-based height here (100vh, 100dvh minus a guess) is taller than
        // the cell and its bottom is clipped.
        'flex h-full min-h-0 flex-col overflow-hidden bg-sara-color-bg-surface text-sara-color-text-primary'
      )}
    >
      <h1 className="sr-only">E-Mails</h1>
      <div className="flex min-h-0 min-w-0 flex-1">
      {isPhone ? null : (
        <EmailsFolderColumn
          folders={folderItems}
          selected={folder}
          onSelect={selectFolder}
          open={folderOpen}
          onOpenChange={(next) => {
            setFolderOpen(next)
            try {
              window.localStorage.setItem(FOLDER_OPEN_STORAGE_KEY, next ? '1' : '0')
            } catch {
              // Blocked storage: the choice holds for this visit only.
            }
          }}
          width={folderWidth}
          onWidthChange={setFolderWidth}
          onWidthPersist={(next) => window.localStorage.setItem(FOLDER_WIDTH_STORAGE_KEY, String(next))}
          copy={{
            label: tFolders('label'),
            collapse: tFolders('collapse'),
            expand: tFolders('expand'),
            resize: tFolders('resize'),
            resizeHint: tFolders('resizeHint'),
            countAria: (count) => tFolders('countAria', { count }),
          }}
        />
      )}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {isPhone ? null : (
        <EmailsToolbar
          searchValue={searchInput}
          searchBusy={searchBusy}
          onSearchChange={setSearchInput}
          countLong={inDrafts ? draftsCountLong : countLong}
          countShort={inDrafts ? draftsCountShort : countShort}
          countHint={inDrafts ? null : countHint}
          draftsOnly={inDrafts}
          chips={chips}
          activeFilterCount={activeFilterCount}
          filterContent={filterContent}
          sortOptions={sortOptions}
          sortValue={sortPreset}
          onSortChange={(value) => setSortPreset(value as EmailWorkspaceSortPreset)}
          onNewMail={openNewMailComposer}
          mailbox={mailboxControl}
          reserveToggle={!folderOpen}
        />
      )}
      {isPhone ? (
        <EmailsPhoneSheets
          searchValue={searchInput}
          searchBusy={searchBusy}
          onSearchChange={setSearchInput}
          countLong={countLong}
          chips={chips}
          sortOptions={sortOptions}
          sortValue={sortPreset}
          onSortChange={(value) => setSortPreset(value as EmailWorkspaceSortPreset)}
          mailbox={mailboxControl}
          filterContent={filterContent}
          onReset={resetAllFilters}
          folders={{ items: folderItems, selected: folder, onSelect: selectFolder }}
        />
      ) : null}

      <div
        ref={splitContainerRef}
        className={cn(styles.split, 'grid min-h-0 flex-1')}
        style={
          listPaneWidth
            ? ({
                '--emails-list-width': `${Math.round(listPaneWidth)}px`,
              } as CSSProperties)
            : undefined
        }
      >
        <section className={cn(styles.listPane, 'min-h-0 overflow-hidden bg-sara-color-bg-surface')}>
          <div className={cn(styles.listScroll, 'h-full min-h-0 overflow-y-auto')}>
            {error ? (
              <div className={styles.listNotice}>
                <Alert tone="danger" density="compact" description={error} />
              </div>
            ) : null}
            {inDrafts ? (
              <>
                {draftsError ? (
                  <div className={styles.listNotice}>
                    <Alert tone="danger" density="compact" description={tFolders('loadFailed')} />
                  </div>
                ) : null}
                <EmailListRows
                  rows={draftRows}
                  loading={draftsLoading}
                  onSelect={(id) => {
                    const draft = drafts.find((candidate) => candidate.id === id)
                    if (draft) openDraft(draft)
                  }}
                  hasMore={draftsCursor !== null}
                  loadingMore={draftsLoadingMore}
                  onLoadMore={() => void loadDrafts(draftsCursor)}
                  ariaLiveCount={drafts.length}
                  onKeyDown={handleDraftsKeyDown}
                  rowAction={(id) => {
                    const draft = drafts.find((candidate) => candidate.id === id)
                    return draft ? <DraftRowMenu onDelete={() => setDraftToDelete(draft)} /> : null
                  }}
                  copyOverride={{
                    listLabel: tFolders('listLabel'),
                    emptyTitle: tFolders('emptyTitle'),
                    emptyDescription: tFolders('emptyDescription'),
                  }}
                />
              </>
            ) : error && rows.length === 0 ? null : (
              <>
                <EmailListRows
                  rows={listRows}
                  loading={listPending}
                  onSelect={(id) => {
                    const row = rows.find((candidate) => candidate.id === id)
                    if (row) selectRow(row)
                  }}
                  hasMore={hasMore}
                  loadingMore={loadingMore || segmentVisible}
                  onLoadMore={loadMore}
                  hasActiveFilters={hasActiveFilters || query !== ''}
                  onResetFilters={resetFiltersAndSearch}
                  ariaLiveCount={visibleRows.length}
                  onKeyDown={handleListKeyDown}
                />
                {loadMoreError || segmentError ? (
                  <div className={styles.listNotice}>
                    <Alert tone="danger" density="compact">
                      <div className={styles.noticeRow}>
                        <span>{t('loadMoreError')}</span>
                        <Button variant="neutral" size="sm" onClick={() => { setLoadMoreError(false); setSegmentError(false) }}>
                          {t('retry')}
                        </Button>
                      </div>
                    </Alert>
                  </div>
                ) : null}
              </>
            )}
          </div>
        </section>

        <div
          aria-label={t('splitLabel')}
          aria-orientation="vertical"
          role="separator"
          tabIndex={0}
          title={t('splitHint')}
          data-resizing={isResizingSplit || undefined}
          onPointerDown={(event) => {
            if (event.button !== 0) return
            event.preventDefault()
            setIsResizingSplit(true)
          }}
          onDoubleClick={resetSplitWidth}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              resetSplitWidth()
            }

            if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return

            const container = splitContainerRef.current
            if (!container) return

            event.preventDefault()
            const current =
              listPaneWidth ?? container.getBoundingClientRect().width * SPLIT_DEFAULT_RATIO
            const delta = event.shiftKey ? 48 : 16
            const next = clampListPaneWidth(
              current + (event.key === 'ArrowRight' ? delta : -delta),
              container.getBoundingClientRect().width
            )
            setListPaneWidth(next)
            window.localStorage.setItem(SPLIT_STORAGE_KEY, String(Math.round(next)))
          }}
          className={cn(styles.splitter, 'hidden xl:block')}
        >
          <span className={styles.splitLine} />
          <span className={styles.splitGrip} />
        </div>

        <div className="hidden min-h-0 xl:block">
          {inDrafts ? (
            <div className={styles.paneEmpty}>
              <EmptyState
                presentation="first-use"
                state="empty"
                icon="action.edit"
                title={tFolders('paneTitle')}
                description={tFolders('paneDescription')}
              />
            </div>
          ) : (
            <DetailPane {...detailProps} />
          )}
        </div>
      </div>
      </div>
      </div>
      <DraftDeleteDialog
        subject={draftToDelete ? draftToDelete.subject.trim() || tFolders('noSubject') : null}
        busy={draftDeleting}
        onCancel={() => setDraftToDelete(null)}
        onConfirm={() => void confirmDeleteDraft()}
      />

      {isPhone ? (
        mobileDetailOpen ? (
          <EmailsPhoneDetailSheet onClose={() => setMobileDetailOpen(false)}>
            <DetailPane {...detailProps} />
          </EmailsPhoneDetailSheet>
        ) : null
      ) : (
        <Sheet open={mobileDetailOpen} onOpenChange={setMobileDetailOpen}>
          {/* Backdrop click and Escape close it, so the pane shows no back bar and no visible X: the subject starts at the
              pane's normal top inset. The one close control stays for keyboard and screen readers (visually hidden, still focusable). */}
          <SheetContent
            side="right"
            size="reader"
            title={detailProps.row?.subject?.trim() || tReading('noSubject')}
            closeLabel={tReading('closeReader')}
            visuallyHiddenHeader
            flush
            className="xl:hidden"
            // The mail is still loading when the sheet opens, so the hidden close control would be the first stop and
            // show over "Antworten". The sheet itself takes the focus; Tab then runs through the mail's own controls.
            onOpenAutoFocus={(event) => {
              event.preventDefault()
              ;(event.currentTarget as HTMLElement | null)?.focus()
            }}
          >
            <DetailPane {...detailProps} />
          </SheetContent>
        </Sheet>
      )}
    </main>
  )
}
