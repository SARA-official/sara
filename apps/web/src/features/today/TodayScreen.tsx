'use client'

import Link from 'next/link'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type UIEvent } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import type { TodayEditorialRun } from '@sara/contracts'
import type { UiLocale } from '@sara/contracts/src/locale'
import { formatDisplayDate, formatDisplayTime } from '@/i18n/formats'

import { useQueryClient } from '@tanstack/react-query'
import { dismissNotification, reopenNotification } from '@/lib/api/notifications'
import { Avatar, Button, InputDock, MobileDrawer, SectionHeading, SideRail, Skeleton, StateNotice, ToastAction, toast as feedbackToast, useInputDock } from '@/design-system'
import {
  AppFooter,
  ColumnResizeHandle,
  TestDataDisclosure,
  useChatRailResize,
  useShellNavigation,
} from '@/components'
import { useReaderGivenName } from '@/features/chat/model/reader-name'
import { ChatFooterLead } from '@/components/layout/ChatFooterControls'
import { usePhoneFooterStyle } from '@/components/layout/PhoneFooterStyleProvider'
import { useAuth } from '@/lib/supabase/auth-context'
import { SARA_PORTRAIT_SRC } from '@/lib/sara-portrait'

import {
  AtHandPanel,
  BriefItem,
  DayCard,
  DoneRow,
  EveningView,
  FocusBand,
  IndexChips,
  LearnedSection,
  MailBanner,
  SetupCard,
  StandInfo,
  TodayComposer,
  TodayFooterControls,
  TodayStandContext,
  WorkSection,
  type IndexChip,
  type MailIssue,
  type TodayPane,
} from './components'
import { sourceResolutionTotals } from './sources'
import {
  TODAY_BRIEF_SECTION_ORDER,
  type TodayBriefItem,
  type TodayBriefPage,
  type TodayBriefSectionKey,
} from './contract/brief'
import { emptyTodayPage } from './data/empty-page'
import { dayPartOf, useDayPart } from './data/use-day-part'
import { useNowIso } from '@/features/start/model/use-now-iso'
import { useToday } from './data/use-today'
import type { TodayBootstrap } from './model/bootstrap'
import { resolveEditorialHead } from './model/editorial-greeting'
import { nextWorkdayStartIso } from './format'
import { refreshPreparedApprovalMessages } from '@/lib/chat-queries'
import { outboundApi } from '@/lib/api/outbound'
import { useNotifications } from '@/lib/hooks/useNotifications'
import { useUserPreferencesQuery } from '@/lib/user-preferences-query'
import { formatMinutes } from './format'
import {
  clampTodayRailWidth,
  DEFAULT_TODAY_RAIL_WIDTH,
  MAX_TODAY_RAIL_WIDTH,
  MIN_TODAY_RAIL_WIDTH,
  writeTodayRailOpen,
  writeTodayRailWidth,
} from './rail-prefs'
import { PWAInstallPrompt } from '@/components/pwa/PWAInstallPrompt'
import type { InstallWay } from '@/components/pwa/install-offer'
import styles from './TodayScreen.module.css'

/** The stored section each block of the page is built from; its (i) reports that section's age. */
const SECTION_PARTS: Record<TodayBriefSectionKey, string> = {
  call: 'call',
  fix: 'call',
  prep: 'background',
  know: 'background',
  done: 'completed',
}

export interface TodayScreenProps {
  /** Tests and previews only: render this page instead of reading one. */
  page?: TodayBriefPage
  /** What the server read before the first byte; seeds the cache so the HTML carries real data. */
  bootstrap?: TodayBootstrap
  /** Preview of the mail banner (`?mailError=`); the route passes it only outside production. */
  mailPreview?: string | null
  /** What the server read from the cookies; `open: null` means the reader has not chosen yet. */
  initialRail?: { width: number; open: boolean | null }
  /** The install offer decided for this sign-in on an earlier visit, so it is there with the first paint. */
  installOffer?: InstallWay | null
}

/**
 * The Today page (v5). Renders the contract only. The page is the stored one from `GET /api/today`,
 * read on the server and seeded into the client cache. With nothing to show it draws empty lists;
 * how old a section is, or that it could not be read, is told only in its (i).
 */
/** Only the actual notification ref is authority for its existing recipient-scoped writer. */
function notificationIdOf(item: TodayBriefItem): string | undefined {
  return [item.ref, item.id].map((ref) => /^notification:([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/i.exec(ref ?? '')?.[1]).find(Boolean)
}

function hasFeedbackTarget(item: TodayBriefItem): boolean {
  return Boolean(item.entry_ref && item.editorial_run_id) || Boolean(notificationIdOf(item))
}

/** Explain a newer deferred edition in the existing Stand popover; never expose raw diagnostics. */
export function todayLimitDeferral(run: TodayEditorialRun | undefined, editionAt: string | undefined) {
  if (!run || !['deferred', 'deferred_load'].includes(run.state) ||
    (editionAt && Date.parse(run.started_at) <= Date.parse(editionAt))) return null
  const has = (code: string) => run.limitations.some(note => note === code || note.startsWith(code + ':'))
  const reasons = [
    ...(has('DAILY_RUN_LIMIT') ? ['dayRuns' as const] : []),
    ...(has('DAILY_TOKEN_LIMIT') ? ['dayTokens' as const] : []),
    ...(has('DAILY_USD_LIMIT') ? ['dayCost' as const] : []),
    ...(has('DAILY_TOKEN_USAGE_UNKNOWN') || has('COST_UNKNOWN') ? ['usageUnknown' as const] : []),
    ...(run.state === 'deferred_load' ? ['load' as const] : []),
    ...(has('CONCURRENT_ADMISSION_DEFERRED') ? ['minimumGap' as const] : []),
    ...(has('DEBOUNCED') ? ['changesPending' as const] : []),
    ...(has('SYSTEM_C_PUBLICATION_REFUSED') ? ['publicationRefused' as const] : []),
    ...(run.limitations.some(note => note.startsWith('Packet exceeds ')) ? ['inputSize' as const] : []),
    ...(has('SYSTEM_C_PROVIDER_HTTP_429') ? ['providerQuota' as const] : []),
    ...(has('AI_BUDGET_EXCEEDED') ? ['providerBudget' as const] : []),
  ]
  if (!reasons.length) return null
  const provider = reasons.some(reason => ['providerQuota', 'providerBudget'].includes(reason))
  const input = reasons.includes('inputSize')
  const nextDueAt = run.next_due_at && Number.isFinite(Date.parse(run.next_due_at)) ? run.next_due_at : null
  return { reasons, nextDueAt, condition: input ? 'afterInputChange' as const : provider ? 'afterProvider' as const :
    reasons.includes('load') ? 'afterLoad' as const : reasons.includes('usageUnknown') ? 'afterUsage' as const : 'nextCycle' as const }
}

export function TodayScreen({ page, bootstrap, mailPreview = null, initialRail, installOffer }: TodayScreenProps) {
  const t = useTranslations('today')
  const taskLabels = useTranslations('tasks')
  const approvalErrors = useTranslations('chat.userApproval.errors')
  const locale = useLocale()
  const { user } = useAuth()
  const { data: preferences } = useUserPreferencesQuery(user?.id ?? null)
  const readerGivenName = useReaderGivenName(user)
  const dayPart = useDayPart()
  const nowIso = useNowIso()
  const queryClient = useQueryClient()
  const { data: response, failed, pending, loadMore, prepareOverview } = useToday(bootstrap)
  const [requestingOverview, setRequestingOverview] = useState(false)
  const overview = response?.editorial_status
  const requestOverview = async () => {
    setRequestingOverview(true)
    try { await prepareOverview() }
    catch { feedbackToast.error({ title: t('stand.requestFailed') }) }
    finally { setRequestingOverview(false) }
  }
  // Nothing has been read yet (placeholders), or the read failed (one message with retry): neither may look like an empty day.
  const unread = page || response ? undefined : failed ? 'failed' as const : 'awaiting' as const
  const stand = useMemo(
    () => ({
      parts: response?.parts ?? null,
      asOf: response?.as_of ?? null,
      state: response?.state ?? ('unavailable' as const),
    }),
    [response]
  )
  const base = page ?? response?.page ?? emptyTodayPage()
  // Name and part of day come from the reader and the reader's clock, as in the shell.
  // Retained edition time, never the newer raw snapshot or a deferred attempt's time.
  const editorialAsOf = base.editorial_greeting_reused_at ?? base.items.flatMap(item => item.editorial_built_at ? [item.editorial_built_at] : []).sort()[0]
  const deferredEdition = todayLimitDeferral(response?.editorial_run, editorialAsOf)
  const deferredNote = deferredEdition ? [
    ...deferredEdition.reasons.map(reason => t(`stand.deferral.${reason}`)),
    deferredEdition.nextDueAt && nowIso
      ? Date.parse(deferredEdition.nextDueAt) <= Date.parse(nowIso) + 60_000
        ? t('stand.deferral.dueNextCycle')
        : t('stand.deferral.retryAt', {
          date: formatDisplayDate(locale as UiLocale, deferredEdition.nextDueAt, 'weekday', 'Europe/Vienna'),
          time: formatDisplayTime(locale as UiLocale, deferredEdition.nextDueAt, 'Europe/Vienna'),
        })
      : t('stand.deferral.startUnknown'),
    t(`stand.deferral.${deferredEdition.condition}`),
  ].join(' ') : undefined
  const data = useMemo(
    () => ({
      ...base,
      greeting: { name: readerGivenName ?? base.greeting.name, part: dayPart ?? base.greeting.part },
    }),
    [base, readerGivenName, dayPart]
  )
  // "Später" waits until the start of the owner's next working day (a time they set); none set, the control stays disabled.
  const deferZone = data.day.coverage?.time_zone ?? Intl.DateTimeFormat().resolvedOptions().timeZone
  const deferUntil = useMemo(() => {
    const hours = (preferences?.additional_preferences as { profile?: { working_hours?: { from?: unknown } } } | undefined)?.profile?.working_hours
    return nextWorkdayStartIso(hours?.from, deferZone)
  }, [preferences, deferZone])
  const deferLabel = deferUntil ? t('item.laterAt', {
    date: formatDisplayDate(locale as UiLocale, deferUntil, 'weekday', deferZone),
    time: formatDisplayTime(locale as UiLocale, deferUntil, deferZone),
  }) : t('item.laterUnset')
  const editorialHead = useMemo(() => resolveEditorialHead(data.editorial_greeting, data.editorial_intro), [data.editorial_greeting, data.editorial_intro])
  const reusedGreetingIsStale = useMemo(() => {
    if (!data.editorial_greeting_reused_at || !nowIso) return false
    const edition = new Date(data.editorial_greeting_reused_at)
    const now = new Date(nowIso)
    const vienna = (date: Date) => new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Europe/Vienna', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(date)
    const part = (date: Date) => dayPartOf(Number(new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/Vienna', hour: '2-digit', hourCycle: 'h23',
    }).format(date)))
    return vienna(edition) !== vienna(now) || part(edition) !== part(now)
  }, [data.editorial_greeting_reused_at, nowIso])
  const unavailable = data.withdrawn_sources ?? []
  const withdrawalNote = unavailable.length ? t('stand.lostSources', { count: unavailable.length }) : undefined
  const summaryLines = editorialHead ? (editorialHead.intro ? [editorialHead.intro] : []) : data.summary
  const greetingStandNote = [
    ...unavailable.map((reason, index) => t(`stand.source_${reason}`, { number: index + 1 })),
    !editorialHead?.intro ? t('stand.introUnavailable') : undefined,
    deferredNote,
  ].filter(Boolean).join(' ') || undefined
  // The date belongs to it: after a pause the shown stand can be from another day.
  const refreshingSince = response?.refreshing?.as_of
  const refreshingLine = overview === 'no_model' ? t('stand.noModel')
    : overview === 'preparing' || requestingOverview ? t('stand.preparingOverview')
    : overview && response?.editorial_run?.state === 'failed' ? t('stand.overviewFailed')
    : !response?.refreshing ? undefined : refreshingSince ? t('stand.refreshing', {
    date: formatDisplayDate(locale as UiLocale, refreshingSince, 'weekday', 'Europe/Vienna'),
    time: formatDisplayTime(locale as UiLocale, refreshingSince, 'Europe/Vienna'),
  }) : t('stand.pending')
  const [expanded, setExpanded] = useState<ReadonlySet<TodayBriefSectionKey>>(new Set())
  const [closed, setClosed] = useState(false)
  const [pane, setPane] = useState<TodayPane>('brief')
  const { openCompanion, openCompanionWithDraft, companionOpen, toggleCompanion } = useShellNavigation()
  const { style: footerStyle } = usePhoneFooterStyle()
  const { refreshNotifications } = useNotifications()
  const openReference = (reference: string, context?: { id: string; name: string; text: string }) => {
    if (!openCompanionWithDraft(reference, context)) feedbackToast.error({ title: t('item.referenceFailed') })
  }
  const rail = useRail(initialRail)
  const phone = usePhonePager(setPane)
  const composerRef = useRef<HTMLDivElement>(null)
  const dock = useInputDock('both-ends')
  const [fieldHolds, setFieldHolds] = useState(false)
  useEffect(() => {
    const composer = composerRef.current
    const main = composer?.parentElement
    if (!composer || !main) return
    // Reserve the dock's whole box, including its padding, even while it is tucked away.
    const measure = () => {
      main.style.setProperty('--today-composer-height', `${composer.getBoundingClientRect().height}px`)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(composer)
    return () => {
      observer.disconnect()
      main.style.removeProperty('--today-composer-height')
    }
  }, [])
  // The close-day button is the canonical Button: full width comes from the phone footer (a stretched column), its height from the canonical size.
  const isPhone = useSyncExternalStore(
    (notify) => {
      const query = window.matchMedia('(max-width: 767px)')
      query.addEventListener('change', notify)
      return () => query.removeEventListener('change', notify)
    },
    () => window.matchMedia('(max-width: 767px)').matches,
    () => false
  )
  const [locallyDismissed, setLocallyDismissed] = useState<ReadonlySet<string>>(new Set())
  const pendingActions = useRef(new Set<string>())
  const [leaving, setLeaving] = useState<ReadonlySet<string>>(new Set())
  useEffect(() => {
    const present = new Set(data.items.map(item => item.id))
    setLeaving(current => {
      const next = new Set([...current].filter(id => present.has(id)))
      return next.size === current.size ? current : next
    })
  }, [data.items])
  const [focus, setFocus] = useState(false)
  const [workOpen, setWorkOpen] = useState(false)
  const PROVIDERS: Record<string, string> = { google: 'Google', gmail: 'Google', microsoft: 'Microsoft 365', outlook: 'Microsoft 365', imap: 'IMAP' }
  const issueRows: MailIssue[] = (data.integration_issues ?? []).map((issue) => ({
    key: issue.id,
    provider: (issue.provider && PROVIDERS[issue.provider.toLowerCase()]) || issue.provider || t('mail.unknownProvider'),
    account: issue.account_email ?? '',
  }))
  const mailIssues: MailIssue[] =
    mailPreview === 'two'
      ? [
          { key: 'p1', provider: 'Microsoft 365', account: 'erika.muster@example.invalid' },
          { key: 'p2', provider: 'IMAP', account: 'office@example.invalid' },
        ]
      : mailPreview
        ? [{ key: 'p1', provider: 'Microsoft 365', account: 'erika.muster@example.invalid' }]
        : issueRows
  const refreshBrief = () => queryClient.invalidateQueries({ queryKey: ['today'] })
  const restoreCard = (id: string) => setLeaving(current => {
    const next = new Set(current)
    next.delete(id)
    return next
  })
  const showUndoToast = (title: string, undo: () => void) => {
    feedbackToast.confirmation({
      title,
      duration: 6000,
      action: <ToastAction altText={t('acted.undo')} onClick={undo}>{t('acted.undo')}</ToastAction>,
    })
  }

  const keepAsIs = async (item: TodayBriefItem) => {
    const target = item.decision_notification_id
    if (!target || !item.keep_as_is || pendingActions.current.has(item.id) || leaving.has(item.id)) return
    pendingActions.current.add(item.id)
    try {
      await outboundApi.decisionFeedback({
        kind: 'info', target_id: target, request_id: crypto.randomUUID(),
        keep_as_is: item.keep_as_is,
      })
      setLeaving(current => new Set(current).add(item.id))
      feedbackToast.confirmation({ title: t('item.kept') })
      if (item.approval) void refreshPreparedApprovalMessages(queryClient, item.approval.id)
        .catch(() => feedbackToast.error({ title: approvalErrors('refreshFailed') }))
      void refreshNotifications()
      void queryClient.invalidateQueries({ queryKey: ['decide'] })
      void queryClient.invalidateQueries({ queryKey: ['start'] })
    } catch {
      feedbackToast.error({ title: t('item.keepFailed') })
    } finally {
      pendingActions.current.delete(item.id)
      void refreshBrief()
    }
  }

  const act = async (item: TodayBriefItem, label: string, kind?: 'done' | 'later' | 'hide') => {
    if (!kind) {
      setLocallyDismissed(current => new Set(current).add(item.id))
      showUndoToast(t('acted.toast', { title: item.title, action: label }), () =>
        setLocallyDismissed(current => new Set([...current].filter(id => id !== item.id))))
      return
    }

    const deferredUntil = kind === 'later' ? deferUntil : null
    if ((kind === 'later' && !deferredUntil) || pendingActions.current.has(item.id) || leaving.has(item.id) || !hasFeedbackTarget(item)) return
    const target = item.entry_ref && item.editorial_run_id
      ? { runId: item.editorial_run_id, entryRef: item.entry_ref, entryRevision: item.entry_revision }
      : null
    const notificationId = target ? null : notificationIdOf(item)
    if (!target && !notificationId) return

    pendingActions.current.add(item.id)
    setLeaving(current => new Set(current).add(item.id))
    try {
      let undoOnServer: (() => Promise<unknown>) | undefined
      if (target) {
        const base = { ...target, requestId: crypto.randomUUID() }
        const receipt = kind === 'later'
          ? await outboundApi.todayEntryState({ ...base, action: 'defer', deferUntil: deferredUntil! })
          : await outboundApi.todayEntryState({ ...base, action: kind })
        undoOnServer = () => outboundApi.todayEntryState({
          ...target, requestId: crypto.randomUUID(), action: 'reopen', undoOf: receipt.id,
        })
      } else if (notificationId) {
        const receipt = await dismissNotification(notificationId, kind === 'later'
          ? { action: 'defer', defer_until: deferredUntil! }
          : { action: kind })
        const token = receipt.undo_token
        if (token) undoOnServer = () => reopenNotification(notificationId, token)
      }
      void refreshBrief()
      const title = t(`acted.${kind}`)
      if (undoOnServer) {
        const undo = undoOnServer
        let requested = false
        showUndoToast(title, () => {
          if (requested) return
          requested = true
          void undo().then(() => {
            restoreCard(item.id)
            void refreshBrief()
          }).catch(() => {
            void refreshBrief()
            feedbackToast.error({ title: t('acted.undoFailed') })
          })
        })
      } else {
        feedbackToast.confirmation({ title })
      }
    } catch {
      restoreCard(item.id)
      void refreshBrief()
      feedbackToast.error({ title: t('acted.failed') })
    } finally {
      pendingActions.current.delete(item.id)
    }
  }
  const itemIds = new Set(response?.pagination?.item_ids ?? data.items.map((item) => item.id))

  const toggle = (key: TodayBriefSectionKey) => {
    const loaded = data.items.filter(item => item.section === key).length
    const total = response?.pagination?.totals[key] ?? loaded
    if (loaded < total) {
      setExpanded(current => new Set(current).add(key))
      void loadMore('items', key).catch(() => { feedbackToast.error({ title: t('loadMoreFailed') }) })
      return
    }
    setExpanded(current => {
      const next = new Set(current)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }
  const itemsPending = !!response?.pagination
  const count = (key: TodayBriefSectionKey) => {
    const items = data.items.filter(item => item.section === key)
    const removed = items.filter(item => locallyDismissed.has(item.id) || leaving.has(item.id)).length
    return Math.max(items.length, response?.pagination?.totals[key] ?? 0) - removed
  }
  const jump = (key: string) => {
    if (key === 'work' && window.matchMedia('(max-width: 767px)').matches) {
      setWorkOpen(true)
      return
    }
    phone.goPane('brief')
    dock.viewMoves()
    document.getElementById(`today-${key}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  const workShown = response?.pagination?.totals.work ?? data.work.length
  const chips: IndexChip[] = [
    ...TODAY_BRIEF_SECTION_ORDER.filter((key) => key !== 'done' && count(key) > 0).map((key) => ({
      key,
      count: count(key),
      label: key === 'fix' ? t('index.fix', { count: count(key) }) : t(`index.${key}`),
      attention: key === 'call' || key === 'fix',
    })),
    ...(workShown > 0 ? [{ key: 'work', count: workShown, label: t('index.work') }] : []),
    ...(count('done') > 0 ? [{ key: 'done', count: count('done'), label: t('index.done') }] : []),
  ]
  const carried = data.items.filter((item) => (item.section === 'call' || item.section === 'fix') && item.carry)

  const renderSection = (key: TodayBriefSectionKey) => {
    if (key === 'done' && pending.has('done')) return null
    const preparedRows = key === 'prep' ? (data.prepared ?? []) : []
    // The prepared records are also `items` of this section (same refs): they render as ordinary cards.
    const items = data.items.filter((item) => item.section === key)
    if (items.length === 0) return null
    const resolution = sourceResolutionTotals(items)
    const open = expanded.has(key)
    const visible = open ? items : items.slice(0, Math.min(5, data.visiblePerSection))
    const total = itemsPending ? Math.max(items.length, count(key)) : items.length
    const hidden = total - visible.length
    return (
      <section key={key} id={`today-${key}`} data-today-section={key} className={styles.section} aria-label={t(`sections.${key}.title`)}>
        <SectionHeading
          title={t(`sections.${key}.title`)}
          description={t(`sections.${key}.description`)}
          aside={count(key)}
          descriptionAction={<StandInfo parts={[preparedRows.length > 0 ? 'prepared' : SECTION_PARTS[key]]} note={[preparedRows.some((row) => row.matter_unknown) ? t('prepared.matterUnknown') : '', resolution.unresolved > 0 ? t('stand.sourcesUnresolved', { count: resolution.unresolved }) : '', resolution.unsupported > 0 ? t('stand.sourcesUnsupported', { count: resolution.unsupported }) : ''].filter(Boolean).join(' · ') || undefined} />}
          tone={key === 'call' || key === 'fix' ? 'attention' : 'default'}
        />
        <div className={styles.items}>
          {visible.filter(item => !locallyDismissed.has(item.id)).map((item) => {
            const cardProps = {
              item,
              onAct: (label: string, kind?: 'done' | 'later' | 'hide') => { void act(item, label, kind) },
              onReference: openReference,
              onKeep: item.keep_as_is && item.decision_notification_id ? () => keepAsIs(item) : undefined,
              deferLabel,
              deferAvailable: deferUntil !== null,
              actionSize: isPhone ? 'lg' as const : 'sm' as const,
              feedbackAvailable: hasFeedbackTarget(item),
            }
            return (
              <div
                key={item.id}
                className={styles.dismissal}
                data-leaving={leaving.has(item.id) ? '' : undefined}
                aria-hidden={leaving.has(item.id) ? true : undefined}
                inert={leaving.has(item.id) ? true : undefined}
              >
                <div className={styles.dismissalContent}>
                  {key === 'done' ? <DoneRow {...cardProps} /> : (
                    <div className={item.conflicts?.length ? styles.wide : styles.card}>
                      <BriefItem {...cardProps} />
                    </div>
                  )}
                </div>
              </div>
            )
          })}
        </div>
        <div className={styles.more}>
          {hidden > 0 || open ? (
            <Button size="sm" variant="ghost" appearance="link" flush onClick={() => toggle(key)}>
              {hidden > 0 ? t('showMore', { count: hidden }) : t('showLess')}
            </Button>
          ) : null}
          {key === 'call' ? (
            <Button asChild variant="ghost" appearance="link" tone="accent" flush size="sm">
              <Link href="/decide">{t('openDecisions')}</Link>
            </Button>
          ) : null}
        </div>
      </section>
    )
  }

  const testBlock = response?.test_items?.length ? (
    <TestDataDisclosure label={taskLabels('testData.page', { count: response.test_count ?? response.test_items.length })} reasons={response.test_items.map((item) => item.test_marker_reason)}>
      <ul>{response.test_items.map((item, index) => <li key={item.ref ?? index}>{item.href ? <a href={item.href}>{item.display_text ?? item.title ?? item.text}</a> : item.display_text ?? item.title ?? item.text}</li>)}</ul>
    </TestDataDisclosure>
  ) : null

  return (
    <TodayStandContext.Provider value={stand}>
    <div className={styles.root} data-pane={pane} data-footer-floating={footerStyle === 'liquid' ? '' : undefined} ref={phone.rootRef}>
      {focus ? (
        <FocusBand until={fmtClock(data.day.freeSlot?.end ?? data.day.to, locale)} onEnd={() => setFocus(false)} />
      ) : null}

      <div className={styles.pager} data-today-pager="" ref={phone.pagerRef} onScroll={phone.onPagerScroll}>
      <div className={styles.scroller} onScroll={(event) => dock.read(event.currentTarget)}>
        <div className={styles.main}>
          <div className={styles.column}>
            {closed ? (
              <EveningView name={data.greeting.name} evening={data.evening} carried={carried} onReopen={() => setClosed(false)} />
            ) : (
              <>
                <header className={styles.greeting} data-today-section="greeting">
                  <span className={styles.avatarSlot}>
                    <Avatar name="SARA" src={SARA_PORTRAIT_SRC ?? undefined} size="lg" decorative />
                  </span>
                  <div className={styles.greetingText}>
                    <h1 className={styles.title}>{editorialHead && !reusedGreetingIsStale
                      ? editorialHead.title
                      : data.greeting.name
                        ? t(`greeting.${data.greeting.part}`, { name: data.greeting.name })
                        : t(`greetingUnnamed.${data.greeting.part}`)}</h1>
                    {(summaryLines.length ? summaryLines : withdrawalNote ? [''] : []).map((line, index) => (
                      <p key={line} className={styles.summary}>
                        {line}{index === 0 && withdrawalNote ? (line ? ' ' : '') + withdrawalNote : null}
                      </p>
                    ))}
                    {unread === 'awaiting' ? (
                      <span className={styles.summaryPlaceholder} aria-hidden="true"><Skeleton size="xs" /><Skeleton size="xs" /></span>
                    ) : !unread && (editorialAsOf || greetingStandNote || refreshingLine || overview) ? <div className={styles.standRow}>
                      <StandInfo parts={[]} asOf={editorialAsOf} inline={refreshingLine} note={greetingStandNote} className={styles.stand}>
                        {editorialAsOf ? t('stand.editionAt', {
                          date: formatDisplayDate(locale as UiLocale, editorialAsOf, 'long', 'Europe/Vienna'),
                          time: formatDisplayTime(locale as UiLocale, editorialAsOf, 'Europe/Vienna'),
                        }) : null}
                      </StandInfo>
                      {overview && overview !== 'no_model' && response?.state !== 'pending' && (
                        <Button variant="ghost" appearance="link" flush size="xs" onClick={requestOverview} disabled={requestingOverview}>
                          {t('stand.prepare')}
                        </Button>
                      )}
                    </div> : null}
                  </div>
                </header>

                <PWAInstallPrompt serverOffer={installOffer} />

                <MailBanner issues={mailIssues} />

                {/* Decided 2026-11-10 21:02: no raw 'since you were away' list on Today; it returns only as System C content in the designed components. */}


                {unread === 'failed' ? (
                  <div className={styles.loadFailed}>
                    <StateNotice kind="error" message={t('loadFailed')} action={{ label: t('retry'), onAction: () => void refreshBrief() }} />
                  </div>
                ) : <DayCard
                  day={data.day}
                  conflicts={data.items.flatMap((item) => item.conflicts ?? [])}
                  held={focus}
                  onHold={() => setFocus(true)}
                  awaiting={unread === 'awaiting'}
                />}

                <SetupCard />

                <IndexChips chips={chips} onJump={jump} />

                {unread === 'awaiting' ? (
                  <div className={styles.cardPlaceholders} aria-hidden="true">
                    <Skeleton size="xs" className={styles.headingPlaceholder} />
                    <Skeleton className={styles.cardPlaceholder} />
                    <Skeleton className={styles.cardPlaceholder} />
                  </div>
                ) : null}

                {TODAY_BRIEF_SECTION_ORDER.filter((key) => key !== 'done').map(renderSection)}
                <LearnedSection rows={data.learned} pending={pending.has('learned')} id="today-learned" counts={response?.source_counts?.learnings} total={response?.pagination?.totals.learned} onMore={() => loadMore('learned').catch(() => { feedbackToast.error({ title: t('loadMoreFailed') }) })} />
                <WorkSection rows={data.work} pending={pending.has('work')} id="today-work" counts={response?.source_counts?.workforce} total={response?.pagination?.totals.work} bucketTotals={response?.pagination ? { running: response.pagination.totals.work_running, since_last_visit: response.pagination.totals.work_since_last_visit } : undefined} onMore={() => loadMore('work').catch(() => { feedbackToast.error({ title: t('loadMoreFailed') }) })} />
                {renderSection('done')}


                {unread ? null : <footer className={styles.balance} data-today-section="balance">
                  <span className={styles.balanceText}>
                    {([
                      ['total', itemsPending ? (['call', 'fix', 'prep', 'know', 'done'] as const).reduce((sum, key) => sum + count(key), 0) : data.items.length],
                      ['call', count('call')],
                      ['fix', count('fix')],
                      ['prep', count('prep')],
                      ['know', count('know')],
                      ['done', count('done')],
                    ] as const)
                      .filter(([, value]) => value > 0)
                      .map(([key, value]) => t(`balanceParts.${key}`, { count: value }))
                      .join(' · ')}
                  </span>
                  <Button size={isPhone ? 'lg' : 'sm'} leadingIcon="status.success" onClick={() => setClosed(true)}>
                    {t('closeDay')}
                  </Button>
                </footer>}
              </>
            )}
          </div>

          {/* One field and one dock on every page (decided 2026-12-29): the chat's own composer in the canonical
              dock. The brief opens at its top, so the field is there at the top and at the very end. */}
          <InputDock
            ref={composerRef}
            dock={dock}
            holds={fieldHolds}
            labels={{ show: t('composer.show'), hide: t('composer.hide') }}
            className={styles.composer}
          >
            <TodayComposer
              onHandOver={(text) => {
                if (!openCompanionWithDraft(text)) openCompanion()
              }}
              onOpenCompanion={openCompanion}
              onHoldsChange={setFieldHolds}
            />
          </InputDock>
        </div>
      </div>

      {/* Phone: "At hand" is the second page of the pager (see TodayFooterControls). */}
      <div className={styles.handPane} data-today-section="at-hand" inert={pane === 'brief' ? true : undefined}>
        <AtHandPanel atHand={data.atHand} unread={unread} itemIds={itemIds} footer={testBlock} recentTotal={response?.pagination?.totals.recent} onMoreRecent={() => loadMore('recent').catch(() => { feedbackToast.error({ title: t('loadMoreFailed') }) })} />
      </div>
      </div>

      <AppFooter
        surface="surface"
        label={t('footer.label')}
        pill={footerStyle === 'liquid'}
        lead={footerStyle === 'liquid' ? <ChatFooterLead label={t('footer.chat')} onSara={toggleCompanion} saraOpen={companionOpen} /> : undefined}
      >
        <TodayFooterControls pane={pane} onPaneChange={phone.goPane} callCount={count('call')} onChat={toggleCompanion} saraOpen={companionOpen} switchOnly={footerStyle === 'liquid'} />
      </AppFooter>

      <MobileDrawer
        open={workOpen}
        onOpenChange={setWorkOpen}
        title={t('work.sheetTitle')}
        closeLabel={t('footer.closeSheet')}
      >
        <WorkSection rows={data.work} id="today-work-sheet" bare total={response?.pagination?.totals.work} bucketTotals={response?.pagination ? { running: response.pagination.totals.work_running, since_last_visit: response.pagination.totals.work_since_last_visit } : undefined} onMore={() => loadMore('work').catch(() => { feedbackToast.error({ title: t('loadMoreFailed') }) })} />
        <p className={styles.sheetNote}>{t('work.nothingElse')}</p>
      </MobileDrawer>

      <div className={styles.railSlot}>
      <SideRail
        title={t('atHand.title')}
        open={rail.open}
        onOpenChange={rail.setOpen}
        openLabel={t('atHand.show')}
        closeLabel={t('atHand.hide')}
        width={rail.width}
        resizing={rail.resize.dragging}
        handle={
          <ColumnResizeHandle
            edge="start"
            dragging={rail.resize.dragging}
            onPointerDown={rail.resize.onPointerDown}
            onDoubleClick={rail.resize.reset}
            min={MIN_TODAY_RAIL_WIDTH}
            max={MAX_TODAY_RAIL_WIDTH}
            value={rail.width}
            label={t('atHand.resize')}
            title={t('atHand.resizeReset')}
          />
        }
      >
        <AtHandPanel atHand={data.atHand} unread={unread} itemIds={itemIds} footer={testBlock} recentTotal={response?.pagination?.totals.recent} onMoreRecent={() => loadMore('recent').catch(() => { feedbackToast.error({ title: t('loadMoreFailed') }) })} />
      </SideRail>
      </div>
    </div>
    </TodayStandContext.Provider>
  )
}

/** The pages rest when no scroll has arrived for this long. */
const PANE_REST_MS = 140

/**
 * Phone pager: "Brief" and "At hand" are two snap pages. Swiping moves the footer switch live
 * (via `--today-pane-progress`, written on the switch itself: on the page's root every scroll event
 * restyled the whole page), and tapping the switch scrolls the pager. After a tap the switch does not
 * follow the scroll events but glides to its side by itself. While a finger swipes, only the switch is
 * drawn; the page learns which side is chosen once the pages rest, because drawing the whole page anew
 * stopped the switch halfway on the owner's iPhone (2026-12-30).
 */
function usePhonePager(setPane: (pane: TodayPane) => void) {
  const rootRef = useRef<HTMLDivElement>(null)
  const pagerRef = useRef<HTMLDivElement>(null)
  const target = useRef<number | null>(null)
  const settle = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  /* `glide` stays as it is when not said: switched on by a tap, off by the next finger on the pages. */
  const drawSwitch = useCallback((progress: number | null, glide?: boolean) => {
    for (const node of rootRef.current?.querySelectorAll<HTMLElement>('[data-today-switch]') ?? []) {
      if (glide !== undefined) node.toggleAttribute('data-glide', glide)
      if (progress !== null) node.style.setProperty('--today-pane-progress', String(progress))
    }
  }, [])

  const onPagerScroll = useCallback(
    (event: UIEvent<HTMLDivElement>) => {
      const el = event.currentTarget
      if (el !== pagerRef.current) return
      const progress = Math.min(1, Math.max(0, el.scrollLeft / Math.max(1, el.clientWidth)))
      if (target.current !== null) {
        // A tap on the switch is scrolling the pager: keep the chosen tab until it has arrived.
        if (Math.abs(progress - target.current) < 0.02) target.current = null
        clearTimeout(settle.current)
        settle.current = setTimeout(() => {
          target.current = null
        }, 400)
        return
      }
      drawSwitch(progress)
      const next = progress > 0.5 ? 'hand' : 'brief'
      clearTimeout(settle.current)
      settle.current = setTimeout(() => setPane(next), PANE_REST_MS)
    },
    [drawSwitch, setPane]
  )

  // A new touch while the pager is still settling into place (iOS keeps the vertical scroll blocked until
  // the snap animation ends, which can feel like a second): when it is within 15 % of the page, finish the
  // snap at once so the touch can scroll straight away.
  useEffect(() => {
    const pager = pagerRef.current
    if (!pager) return
    const onTouch = () => {
      // A finger takes the pages over: from here on the switch follows them again.
      target.current = null
      drawSwitch(null, false)
      const w = pager.clientWidth
      if (w <= 0) return
      const page = Math.round(pager.scrollLeft / w)
      const left = page * w
      const off = Math.abs(pager.scrollLeft - left)
      if (off > 0.5 && off < w * 0.15) pager.scrollTo({ left, behavior: 'instant' as ScrollBehavior })
    }
    pager.addEventListener('touchstart', onTouch, { passive: true, capture: true })
    return () => pager.removeEventListener('touchstart', onTouch, { capture: true })
  }, [drawSwitch])

  const goPane = useCallback(
    (pane: TodayPane) => {
      const pager = pagerRef.current
      setPane(pane)
      if (!pager || pager.scrollWidth <= pager.clientWidth) return
      // A wait left over from before must not end this way or choose the old side.
      clearTimeout(settle.current)
      target.current = pane === 'hand' ? 1 : 0
      drawSwitch(target.current, true)
      pager.scrollTo({ left: pane === 'hand' ? pager.clientWidth : 0, behavior: 'smooth' })
    },
    [drawSwitch, setPane]
  )

  return { rootRef, pagerRef, onPagerScroll, goPane }
}

function fmtClock(minutes: number, locale: string): string {
  return formatMinutes(minutes, locale)
}

const RAIL_AUTO_CLOSE_BELOW = '(max-width: 1079px)'

/**
 * Open state and width of the right column. Both live in cookies (same approach as the chat rail and
 * the companion). Without a stored choice the column follows the window: closed on narrow screens,
 * open again when there is room. The drag gesture is the shared `useChatRailResize`.
 */
function useRail(initial: TodayScreenProps['initialRail']) {
  const [open, setOpenState] = useState(initial?.open ?? true)
  const [chosen, setChosen] = useState(initial?.open != null)
  const [width, setWidth] = useState(initial?.width ?? DEFAULT_TODAY_RAIL_WIDTH)

  useEffect(() => {
    if (chosen) return undefined
    const query = window.matchMedia(RAIL_AUTO_CLOSE_BELOW)
    const apply = () => setOpenState(!query.matches)
    apply()
    query.addEventListener('change', apply)
    return () => query.removeEventListener('change', apply)
  }, [chosen])

  const setOpen = (next: boolean) => {
    setOpenState(next)
    setChosen(true)
    try {
      writeTodayRailOpen(next)
    } catch {
      // A blocked cookie jar keeps the choice for this visit only.
    }
  }

  const resize = useChatRailResize(width, setWidth, {
    clamp: (value) => clampTodayRailWidth(value, typeof window === 'undefined' ? undefined : window.innerWidth),
    persist: writeTodayRailWidth,
    edge: 'start',
    resetWidth: DEFAULT_TODAY_RAIL_WIDTH,
  })

  return { open, setOpen, width, resize }
}
