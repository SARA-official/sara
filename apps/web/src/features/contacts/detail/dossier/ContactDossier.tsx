'use client'

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { useFormatter, useLocale, useTranslations } from 'next-intl'
import {
  WIKI_SECTION_KEYS,
  type ObjectWikiPage,
  type WikiItem,
  type WikiSourceCitation,
} from '@sara/contracts'
import { Button, Card, EmptyState, Sheet, SheetContent, StateNotice } from '@/design-system'
import { wikiGenerationReasonLabel } from '@/lib/knowledge/wiki-code-labels'
import {
  getEntityKnowledge,
  getKnowledgeOverview,
  type EntityKnowledgePayload,
} from '@/lib/api/knowledge'
import { readUnitGeneratedDisclosure } from '@/lib/knowledge/unit-generated-disclosure'
import {
  ObjectWikiApiError,
  getObjectWikiPage,
  newWikiRequestId,
  readObjectWikiSemanticReview,
  refreshObjectWikiPage,
  submitWikiItemAction,
  type GetObjectWikiPageInput,
  type RefreshObjectWikiPageAccepted,
  type RefreshObjectWikiPageInput,
  type SubmitWikiItemActionInput,
} from '@/lib/api/object-wiki'
import { EvidencePeek } from '../../shared/EvidencePeek'
import styles from '../detail.module.css'
import local from './dossier.module.css'
import {
  CHAPTERS,
  citingItems,
  coverageIsComplete,
  parsedTime,
  readDossier,
  summarySources,
  type ChapterKey,
  type DossierModel,
} from './dossier-model'
import { DossierAbout } from './DossierAbout'
import { DossierFold, usePagedList } from './DossierFold'
import { DossierLeavesOut } from './DossierLeavesOut'
import {
  DossierSourceChip,
  DossierStatement,
  type ItemActionInput,
  type ItemActionState,
} from './DossierStatement'
import { RawUnitPages } from './RawUnitPages'
import { RevisionHistory } from './RevisionHistory'
import { LoadingRows, TextAction } from '../DetailBlocks'

// The eleven canonical sections: five chapters' home and view sections plus the source register.
export const DOSSIER_SECTION_KEYS = [
  ...CHAPTERS.flatMap((chapter) => chapter.sections),
  'sources',
] as const

type Phase = 'loading' | 'pending' | 'ready' | 'error' | 'forbidden' | 'disabled' | 'mismatch'
type ContactKnowledgeState =
  | { status: 'loading' }
  | { status: 'ready'; records: EntityKnowledgePayload[] }
  | { status: 'error' }
type ContactWriterState =
  | { status: 'loading' }
  | { status: 'ready'; stage: string }
  | { status: 'hidden' }
  | { status: 'unavailable' }
  | { status: 'error' }

export interface ContactDossierProps {
  contactId: string
  /** The contact's first name for SARA's title; falls back to the page subject's display name. */
  firstName?: string | null
  initialPage?: ObjectWikiPage | null
  loadPage?: (input: GetObjectWikiPageInput) => Promise<ObjectWikiPage>
  submitAction?: (input: SubmitWikiItemActionInput) => Promise<unknown>
  refreshPage?: (input: RefreshObjectWikiPageInput) => Promise<RefreshObjectWikiPageAccepted>
}

interface PeekTarget {
  source: WikiSourceCitation
  item: WikiItem | null
}

/** "as of 12:42" today, "as of 5 Sept 2026, 12:42" otherwise; the ISO value stays on the element. */
function AsOf({ value }: { value: string | null }) {
  const t3 = useTranslations('crm.contactsV2.detail3.dossier')
  const format = useFormatter()
  const at = parsedTime(value)
  if (!at || !value) return <span>{t3('asOfUnknown')}</span>
  const today = new Date().toDateString() === at.toDateString()
  return (
    <time dateTime={value} title={value}>
      {t3('asOf', {
        time: format.dateTime(
          at,
          today ? { timeStyle: 'short' } : { dateStyle: 'medium', timeStyle: 'short' }
        ),
      })}
    </time>
  )
}

/** One sentence about the page's generation state, bound to machine state only. */
function useStateSentence(page: ObjectWikiPage, name: string): string | null {
  const wiki = useTranslations('knowledge')
  const t3 = useTranslations('crm.contactsV2.detail3.dossier')
  const format = useFormatter()
  const regeneration = page.generation.regeneration
  const relative = (value: string | null) => {
    const at = parsedTime(value)
    return at ? format.relativeTime(at, new Date()) : null
  }
  switch (page.generation.state) {
    case 'current':
      return null
    case 'stale':
      if (regeneration.status === 'failed')
        return regeneration.last_error_reason
          ? wiki('wiki.status.staleFailed', { reason: regeneration.last_error_reason })
          : wiki('wiki.status.staleFailedUnknownReason')
      return wiki('wiki.status.stale')
    case 'regenerating': {
      const base = page.projection
        ? ''
        : `${t3(page.coverage.unit_count > 0 ? 'noPageYet' : 'noPageYetEmpty', { name })} `
      if (regeneration.status === 'running') {
        const since = relative(regeneration.started_at)
        return (
          base +
          (since
            ? wiki('wiki.status.regeneratingRunning', { relative: since })
            : wiki('wiki.status.regeneratingRunningUnknownTime'))
        )
      }
      if (regeneration.status === 'queued') {
        const since = relative(regeneration.queued_at)
        return (
          base +
          (since
            ? wiki('wiki.status.regeneratingQueued', { relative: since })
            : wiki('wiki.status.regeneratingQueuedUnknownTime'))
        )
      }
      return base + wiki('wiki.status.regenerating')
    }
    case 'deterministic': {
      if (regeneration.status === 'failed') {
        const since = relative(regeneration.last_error_at)
        return since
          ? wiki('wiki.status.notWrittenFailed', {
              relative: since,
              reason: regeneration.last_error_reason ?? '',
            })
          : wiki('wiki.status.notWrittenFailedUnknownTime', {
              reason: regeneration.last_error_reason ?? '',
            })
      }
      return page.projection
        ? wiki('wiki.status.deterministic')
        : t3(page.coverage.unit_count > 0 ? 'noPageYet' : 'noPageYetEmpty', { name })
    }
    case 'disabled':
      return wiki('wiki.status.disabled')
    default:
      return wiki('wiki.status.unavailable')
  }
}

function StateLine({ page, name }: { page: ObjectWikiPage; name: string }) {
  const wiki = useTranslations('knowledge')
  const format = useFormatter()
  const sentence = useStateSentence(page, name)
  if (!sentence) return null
  const behind = page.generation.regeneration.units_newer_than_page
  const generatedAt = parsedTime(page.generation.generated_at)
  return (
    <div
      className={local.stateLine}
      role="status"
      data-testid="dossier-state"
      data-state={page.generation.state}
      data-reason={page.generation.reason ?? undefined}
    >
      <p>
        <span className={local.stateBadge}>
          {wiki(`wiki.status.badge.${page.generation.state}`)}
        </span>{' '}
        · {sentence}
      </p>
      {page.left_out ? <p data-testid="dossier-left-out">{wiki('wiki.page.leftOut', { count: page.left_out.entries })}</p> : null}
      {page.generation.reason ? (
        <p>
          {wiki('wiki.status.reason', {
            reason: wikiGenerationReasonLabel(wiki, page.generation.reason),
          })}
        </p>
      ) : null}
      {page.generation.state === 'regenerating' && page.generation.regeneration.last_error_at ? (
        <p>
          {page.generation.regeneration.last_error_reason
            ? wiki('wiki.status.staleFailed', { reason: page.generation.regeneration.last_error_reason })
            : wiki('wiki.status.staleFailedUnknownReason')}
        </p>
      ) : null}
      {behind === null ? <p>{wiki('wiki.status.unitsBehindUnknown')}</p> : null}
      {behind !== null && behind > 0 ? (
        <p>
          {generatedAt
            ? wiki('wiki.status.unitsBehind', {
                count: behind,
                relative: format.relativeTime(generatedAt, new Date()),
              })
            : wiki('wiki.status.unitsBehindUnknownTime', { count: behind })}
        </p>
      ) : null}
    </div>
  )
}

/** Every unit behind the page, with the statement it backs, paged over the delivered list. */
function PageUnits({ model }: { model: DossierModel }) {
  const t3 = useTranslations('crm.contactsV2.detail3.dossier')
  const format = useFormatter()
  const paged = usePagedList(model.rawUnits)
  return (
    <>
      <p>{model.rawUnits.length ? t3('rawUnitsIntro') : t3('rawUnitsNone')}</p>
      <ul className={local.rows} data-testid="dossier-page-units">
        {paged.visible.map(({ unitId, items }) => {
          const first = items[0]
          const observed = parsedTime(first?.observed_at)
          return (
            <li key={unitId}>
              <span className={local.rowId} title={unitId}>
                {unitId.slice(0, 8)}
              </span>
              <span className={local.rowLine}>
                {first ? first.statement : t3('rawUnitUnplaced')}
                {items.length ? (
                  <span className={local.rowSub}>
                    {items.map((item) => t3(`type.${item.section}`)).join(' · ')}
                  </span>
                ) : null}
              </span>
              <span className={local.rowWhen}>
                {observed && first?.observed_at ? (
                  <time dateTime={first.observed_at} title={first.observed_at}>
                    {format.dateTime(observed, { dateStyle: 'medium' })}
                  </time>
                ) : null}
              </span>
            </li>
          )
        })}
      </ul>
      {paged.left > 0 ? (
        <Button variant="neutral" size="sm" onClick={paged.more}>
          {t3('showMore', { count: paged.next, left: paged.left })}
        </Button>
      ) : null}
    </>
  )
}

/** The numbered source register; every entry opens the same peek as its chip. */
function SourceRegister({
  model,
  sourcesMore,
  onPeek,
}: {
  model: DossierModel
  sourcesMore: DossierModel['sourcesMore']
  onPeek: (target: PeekTarget) => void
}) {
  const t = useTranslations('crm.contactsV2.dossier')
  const t3 = useTranslations('crm.contactsV2.detail3.dossier')
  const format = useFormatter()
  const paged = usePagedList(model.register)
  return (
    <>
      {model.register.length ? (
        <ul className={local.rows}>
          {paged.visible.map((entry) => {
            const observed = parsedTime(entry.observed_at)
            const citing = citingItems(model, entry.source_ref)
            return (
              <li key={entry.source_ref}>
                <span className={local.rowId}>#{entry.ordinal}</span>
                <span className={local.rowLine}>
                  <Button
                    variant="ghost"
                    appearance="title"
                    onClick={() =>
                      onPeek({
                        source: citing[0]?.sources.find(
                          (source) => source.source_ref === entry.source_ref
                        ) ?? {
                          source_ref: entry.source_ref,
                          object_type: entry.source_ref.split(':')[0] ?? '',
                          label: entry.label,
                          observed_at: entry.observed_at,
                          href: entry.href,
                        },
                        item: citing[0] ?? null,
                      })
                    }
                  >
                    {entry.label}
                  </Button>
                  <span className={local.rowSub}>{t3('citedBy', { count: citing.length })}</span>
                </span>
                <span className={local.rowWhen}>
                  {observed && entry.observed_at ? (
                    <time dateTime={entry.observed_at} title={entry.observed_at}>
                      {format.dateTime(observed, { dateStyle: 'medium' })}
                    </time>
                  ) : null}
                </span>
              </li>
            )
          })}
        </ul>
      ) : (
        <p>{t3('registerEmpty')}</p>
      )}
      {paged.left > 0 ? (
        <Button variant="neutral" size="sm" onClick={paged.more}>
          {t3('showMore', { count: paged.next, left: paged.left })}
        </Button>
      ) : null}
      {sourcesMore ? (
        <p>
          {t('moreInView', { count: sourcesMore.count })}
          {sourcesMore.unit_ids_truncated ? ` · ${t('truncated')}` : null}
        </p>
      ) : null}
    </>
  )
}

export function ContactDossier({
  contactId,
  firstName,
  initialPage,
  loadPage = getObjectWikiPage,
  submitAction = submitWikiItemAction,
  refreshPage = refreshObjectWikiPage,
}: ContactDossierProps) {
  const t = useTranslations('crm.contactsV2.dossier')
  const t3 = useTranslations('crm.contactsV2.detail3.dossier')
  const wiki = useTranslations('knowledge')
  const details = useTranslations('chat.turn')
  const language = useLocale() === 'de' ? 'de' : 'en'
  const headingId = useId()
  const seededPage =
    initialPage?.language === language &&
    initialPage.subject.object_type === 'contact' &&
    initialPage.subject.object_id.toLowerCase() === contactId.toLowerCase()
      ? initialPage
      : null
  const initialKey = seededPage ? `${contactId}|${language}` : null
  const [page, setPage] = useState<ObjectWikiPage | null>(seededPage)
  const [phase, setPhase] = useState<Phase>(seededPage ? 'ready' : 'loading')
  const [error, setError] = useState<string | null>(null)
  const [rereading, setRereading] = useState(false)
  const [reading, setReading] = useState(false)
  const [rereadError, setRereadError] = useState<string | null>(null)
  const [manualRefreshing, setManualRefreshing] = useState(false)
  const [historyRefreshKey, setHistoryRefreshKey] = useState(0)
  const [refresh, setRefresh] = useState({ nonce: 0, quiet: false })
  const [actions, setActions] = useState<Record<string, ItemActionState>>({})
  const [peek, setPeek] = useState<PeekTarget | null>(null)
  const [chapter, setChapter] = useState<ChapterKey | null>(null)
  const [shownChapters, setShownChapters] = useState(1)
  /** The subject a page answered for when it was not this contact; such a page is never shown. */
  const [answeredFor, setAnsweredFor] = useState<string | null>(null)
  const [contactKnowledge, setContactKnowledge] = useState<ContactKnowledgeState>({
    status: 'loading',
  })
  const [contactWriter, setContactWriter] = useState<ContactWriterState>({ status: 'loading' })
  const pageRef = useRef<ObjectWikiPage | null>(seededPage)
  const keyRef = useRef<string | null>(initialKey)
  const initialSeedPendingRef = useRef(Boolean(seededPage))
  const refreshProjectionRef = useRef<string | null | undefined>(undefined)
  const refreshWithoutActiveJobRef = useRef(false)
  pageRef.current = page

  useEffect(() => {
    let active = true
    setContactKnowledge({ status: 'loading' })
    setContactWriter({ status: 'loading' })

    void getEntityKnowledge('contact', contactId)
      .then((rows) => {
        if (!active) return
        const records = rows
          .filter(
            ({ record }) =>
              record.primary_entity_type === 'contact' &&
              record.primary_entity_id?.toLowerCase() === contactId.toLowerCase()
          )
          .sort(
            (left, right) =>
              left.record.record_type.localeCompare(right.record.record_type) ||
              left.record.id.localeCompare(right.record.id)
          )
        setContactKnowledge({ status: 'ready', records })
      })
      .catch(() => {
        if (active) setContactKnowledge({ status: 'error' })
      })

    void getKnowledgeOverview()
      .then((overview) => {
        if (!active) return
        const control = overview.by_primary_entity_type.find(
          (bucket) => bucket.key === 'contact'
        )?.writer_control
        if (!control) {
          setContactWriter({ status: 'unavailable' })
        } else if (control.state === 'available') {
          if (typeof control.stage !== 'string' || control.stage.length === 0) {
            setContactWriter({ status: 'unavailable' })
          } else if (control.stage === 'legacy_primary') {
            setContactWriter({ status: 'hidden' })
          } else {
            setContactWriter({ status: 'ready', stage: control.stage })
          }
        } else if (control.state === 'not_applicable') {
          setContactWriter({ status: 'hidden' })
        } else if (control.state === 'error') {
          setContactWriter({ status: 'error' })
        } else {
          setContactWriter({ status: 'unavailable' })
        }
      })
      .catch(() => {
        if (active) setContactWriter({ status: 'error' })
      })

    return () => {
      active = false
    }
  }, [contactId])

  // A new contact or language starts from nothing; a re-read keeps the page it already shows and
  // says so if it fails, rather than trading a readable page for an error.
  useEffect(() => {
    let active = true
    const key = `${contactId}|${language}`
    const keep = keyRef.current === key && pageRef.current !== null
    const initialSeed = initialSeedPendingRef.current && keep
    initialSeedPendingRef.current = false
    const quiet = refresh.quiet || initialSeed
    keyRef.current = key
    if (keep) {
      if (!quiet) setRereading(true)
    } else {
      refreshProjectionRef.current = undefined
      refreshWithoutActiveJobRef.current = false
      setManualRefreshing(false)
      setPage(null)
      setPhase('loading')
      setError(null)
      setActions({})
      setPeek(null)
      setChapter(null)
      setShownChapters(1)
    }
    setRereadError(null)
    setReading(true)
    void loadPage({ objectType: 'contact', objectId: contactId, language })
      .then((result) => {
        if (!active) return
        // Measured 2026-09-19: Core can serve a stored page whose subject is another contact (a
        // projection shared between subjects). Such a page is refused, never shown as this one's.
        const subject = result.subject
        if (
          subject.object_type !== 'contact' ||
          subject.object_id.toLowerCase() !== contactId.toLowerCase()
        ) {
          setPage(null)
          setPeek(null)
          setAnsweredFor(subject.object_id)
          setPhase('mismatch')
          return
        }
        setAnsweredFor(null)
        const pendingProjectionId = refreshProjectionRef.current
        const nextProjectionId = result.projection?.projection_id ?? null
        // Core only returns the old head while it remains authorized.
        setPage(result)
        setPhase('ready')
        setActions({})
        if (pendingProjectionId !== undefined) {
          if (nextProjectionId !== null && nextProjectionId !== pendingProjectionId) {
            refreshProjectionRef.current = undefined
            refreshWithoutActiveJobRef.current = false
            setManualRefreshing(false)
            setHistoryRefreshKey((current) => current + 1)
          } else if (
            refreshWithoutActiveJobRef.current ||
            result.generation.regeneration.status === 'failed'
          ) {
            refreshProjectionRef.current = undefined
            refreshWithoutActiveJobRef.current = false
            setManualRefreshing(false)
            setRereadError(t('error'))
          }
        }
      })
      .catch((cause: unknown) => {
        if (!active) return
        const message = cause instanceof Error ? cause.message : null
        const authoritative = cause instanceof ObjectWikiApiError
        if (keep && !authoritative) {
          if (!quiet) setRereadError(message ?? t('error'))
          return
        }
        // An HTTP/contract answer is authoritative. Core returns a 200 stale page when the old
        // projection remains servable, so a denied, missing, pending, or failed answer revokes it.
        refreshProjectionRef.current = undefined
        refreshWithoutActiveJobRef.current = false
        setManualRefreshing(false)
        setPage(null)
        setPeek(null)
        setActions({})
        setPhase(
          authoritative && cause.kind === 'forbidden'
            ? 'forbidden'
            : authoritative && cause.kind === 'disabled'
              ? 'disabled'
              : authoritative && cause.kind === 'pending'
                ? 'pending'
                : 'error'
        )
        setError(message)
      })
      .finally(() => {
        if (!active) return
        setReading(false)
        if (!quiet) setRereading(false)
      })
    return () => {
      active = false
    }
  }, [contactId, language, loadPage, refresh, t])

  const reload = useCallback(
    () => setRefresh((current) => ({ nonce: current.nonce + 1, quiet: false })),
    []
  )
  const regenerate = useCallback(() => {
    if (manualRefreshing || !page) return
    setManualRefreshing(true)
    setRereadError(null)
    void refreshPage({ objectType: 'contact', objectId: contactId, language })
      .then((accepted) => {
        if (accepted.regeneration.status === 'failed') {
          setManualRefreshing(false)
          setRereadError(t('error'))
          return
        }
        refreshProjectionRef.current = accepted.previous_projection_id
        refreshWithoutActiveJobRef.current = accepted.regeneration.status === 'none'
        setRefresh((current) => ({ nonce: current.nonce + 1, quiet: true }))
      })
      .catch((cause: unknown) => {
        refreshProjectionRef.current = undefined
        refreshWithoutActiveJobRef.current = false
        setManualRefreshing(false)
        if (cause instanceof ObjectWikiApiError && (cause.kind === 'forbidden' ||
            cause.kind === 'pending' || cause.kind === 'disabled' || cause.kind === 'not_found')) {
          setPage(null)
          setPeek(null)
          setActions({})
          setPhase(cause.kind === 'not_found' ? 'error' : cause.kind)
          setError(cause.message)
          return
        }
        setRereadError(t('error'))
      })
  }, [contactId, language, manualRefreshing, page, refreshPage, t])
  const stale = page?.generation.state === 'stale' || page?.generation.state === 'regenerating'
  const actionsAvailable = Boolean(page?.projection && page.actions.enabled && !stale)
  const generationPending =
    manualRefreshing ||
    phase === 'pending' ||
    (page?.generation.state === 'regenerating' &&
      (page.generation.regeneration.status === 'queued' ||
        page.generation.regeneration.status === 'running'))

  // A read that enqueued regeneration has either an honest no-page placeholder or the last
  // servable page on screen. Re-check quietly until Core publishes the replacement.
  useEffect(() => {
    if (!generationPending || reading) return
    const timer = window.setTimeout(
      () => setRefresh((current) => ({ nonce: current.nonce + 1, quiet: true })),
      2_000
    )
    return () => window.clearTimeout(timer)
  }, [generationPending, reading])

  useEffect(() => {
    if (phase !== 'ready' || reading) return
    const refreshVisiblePage = () => {
      if (document.visibilityState !== 'visible') return
      setRefresh((current) => ({ nonce: current.nonce + 1, quiet: true }))
    }
    window.addEventListener('focus', refreshVisiblePage)
    document.addEventListener('visibilitychange', refreshVisiblePage)
    return () => {
      window.removeEventListener('focus', refreshVisiblePage)
      document.removeEventListener('visibilitychange', refreshVisiblePage)
    }
  }, [phase, reading])

  const runAction = useCallback(
    (input: ItemActionInput) => {
      if (!page?.projection || !page.actions.enabled || stale) return
      setActions((current) => ({ ...current, [input.itemKey]: { phase: 'in_flight' } }))
      void submitAction({
        objectType: 'contact',
        objectId: contactId,
        itemKey: input.itemKey,
        request: {
          request_id: newWikiRequestId(),
          action: input.action,
          unit_id: input.unitId,
          expected: { ...page.projection, unit_head: input.unitHead },
          ...(input.correctionText ? { correction_text: input.correctionText } : {}),
        },
      })
        .then((report) => {
          setActions((current) => ({
            ...current,
            [input.itemKey]: {
              phase: 'applied',
              report:
                report && typeof report === 'object' && 'revision_id' in report
                  ? (report as ItemActionState['report'])
                  : null,
            },
          }))
          setHistoryRefreshKey((current) => current + 1)
          setRefresh((current) => ({ nonce: current.nonce + 1, quiet: true }))
        })
        .catch((cause: unknown) =>
          setActions((current) => ({
            ...current,
            [input.itemKey]: {
              phase:
                cause instanceof ObjectWikiApiError && cause.kind === 'conflict'
                  ? 'conflict'
                  : 'failed',
              message: cause instanceof Error ? cause.message : null,
            },
          }))
        )
    },
    [contactId, page, stale, submitAction]
  )

  const model = useMemo(() => (page ? readDossier(page, WIKI_SECTION_KEYS) : null), [page])
  const semanticReview = page ? readObjectWikiSemanticReview(page) : null
  const name = firstName?.trim() || page?.subject.display_name || ''
  const title = page ? wiki('wiki.title', { name }) : t('title')

  if (phase !== 'ready' || !page || !model) {
    const denied = phase === 'forbidden' || phase === 'disabled'
    const mismatch = phase === 'mismatch'
    return (
      <div className={styles.single}>
        <Card role="region" aria-labelledby={headingId} data-testid={`contact-dossier-${phase}`}>
          <div>
            <div className={local.head}>
              <h2 id={headingId} className={local.title}>
                {title}
              </h2>
            </div>
            {mismatch ? (
              <EmptyState
                state="empty"
                density="compact"
                icon="status.warning"
                className={local.empty}
                title={t3('wrongSubjectTitle')}
                description={
                  <>
                    <p>{t3('wrongSubject', { name })}</p>
                    <p className={local.note}>
                      {t3('wrongSubjectIds', {
                        requested: contactId,
                        answered: answeredFor ?? '—',
                      })}
                    </p>
                  </>
                }
                action={
                  <Button variant="secondary" size="sm" onClick={reload}>
                    {t3('rereadShort')}
                  </Button>
                }
              />
            ) : phase === 'loading' ? (
              <LoadingRows label={wiki('wiki.status.loading')} />
            ) : phase === 'pending' ? (
              <EmptyState
                state="empty"
                density="compact"
                icon="navigation.knowledge"
                className={local.empty}
                title={wiki('wiki.status.loading')}
                description={error ?? ''}
              />
            ) : denied ? (
              <EmptyState
                state="forbidden"
                density="compact"
                className={local.empty}
                title={
                  phase === 'forbidden' ? wiki('wiki.forbidden.title') : wiki('wiki.disabled.title')
                }
                description={
                  <>
                    <p>
                      {phase === 'forbidden'
                        ? t('forbidden')
                        : wiki('wiki.disabled.description')}
                    </p>
                    <p className={local.note} hidden={!error}>
                      {error ?? ''}
                    </p>
                  </>
                }
              />
            ) : (
              <StateNotice
                kind="error"
                className={local.empty}
                message={error ?? t('error')}
                action={{ label: t('retry'), onAction: reload }}
              />
            )}
            {!denied && !mismatch ? <RevisionHistory contactId={contactId} /> : null}
          </div>
        </Card>
      </div>
    )
  }

  const complete = coverageIsComplete(page)
  const visibleChapters = model.chapters.slice(0, shownChapters)
  const remainingChapters = model.chapters.slice(shownChapters)
  const remainingStatements = remainingChapters.reduce((sum, entry) => sum + entry.count, 0)
  const claimsOnPage = model.chapters.reduce((sum, entry) => sum + entry.items.length, 0)
  const attribution = page.coverage.attribution ?? null
  const summarySupport = summarySources(page)
  const narrativeExcluded = page.coverage.narrative_excluded?.count ?? 0
  const statementFor = (itemKey: string) => {
    for (const entry of model.chapters)
      for (const item of entry.items) if (item.item_key === itemKey) return item.statement
    return null
  }
  const openPeek = (target: PeekTarget) => setPeek(target)
  const jump = (key: ChapterKey) => {
    setChapter(key)
    const targetIndex = model.chapters.findIndex((entry) => entry.key === key)
    if (targetIndex >= shownChapters) setShownChapters(targetIndex + 1)
    window.requestAnimationFrame(() => {
      const heading = document.getElementById(`dossier-${key}`)
      heading?.scrollIntoView({ behavior: 'smooth', block: 'start' })
      heading?.focus({ preventScroll: true })
    })
  }
  const chapterLabel = (key: ChapterKey) => t3(`chapter.${key}`, { name })
  const peekOthers = peek
    ? citingItems(model, peek.source.source_ref)
        .filter((item) => item.item_key !== peek.item?.item_key)
        .map((item) => item.statement)
    : []
  const peekOrdinal = peek ? (model.ordinalBySource.get(peek.source.source_ref) ?? null) : null

  return (
    <div className={styles.single}>
      <Card
        role="region"
        aria-labelledby={headingId}
        data-testid="contact-dossier-ready"
        data-projection={page.projection ? 'stored' : 'none'}
      >
        <div>
          <div className={local.head}>
            <h2 id={headingId} className={local.title}>
              {title}
            </h2>
            <span className={local.headMeta} data-testid="dossier-freshness">
              <span>
                <AsOf value={page.generation.generated_at} />
              </span>
              <Button
                variant="neutral"
                size="2xs"
                onClick={regenerate}
                disabled={manualRefreshing}
                aria-label={t3('reread')}
                title={t3('rereadHint')}
                data-testid="dossier-reread"
              >
                {t3('rereadShort')}
              </Button>
            </span>
          </div>
          {rereading || manualRefreshing ? (
            <p className={local.note} role="status">
              {t3('rereading')}
            </p>
          ) : null}
          {rereadError ? (
            <p className={local.alert} role="alert">
              {t3('rereadFailed')} {rereadError}{' '}
              <TextAction onClick={reload}>{t('retry')}</TextAction>
            </p>
          ) : null}

          <StateLine page={page} name={name} />

          {page.summary ? (
            <div className={local.summary} data-testid="dossier-summary">
              <p className={styles.prose}>{page.summary.statement}</p>
              <div className={local.meta} data-testid="dossier-summary-sources">
                {summarySupport.citations.map(({ source, item }) => (
                  <DossierSourceChip
                    key={source.source_ref}
                    source={source}
                    ordinal={model.ordinalBySource.get(source.source_ref)}
                    onPeek={() => openPeek({ source, item })}
                  />
                ))}
              </div>
              {summarySupport.unresolved ? (
                <p className={local.note}>{t3('summarySourcesUnresolved')}</p>
              ) : null}
            </div>
          ) : claimsOnPage > 0 ? (
            <p className={local.note}>{t3('noSummary')}</p>
          ) : null}
          {claimsOnPage > 0 && !actionsAvailable ? (
            <p
              className={local.note}
              data-testid="dossier-actions-note"
              data-reason={page.actions.reason ?? undefined}
              title={page.actions.reason ?? undefined}
            >
              {!page.projection
                ? t3('actionsNoProjection')
                : stale
                  ? wiki('wiki.actions.disabledStale')
                  : wiki('wiki.actions.disabledCapability')}
            </p>
          ) : null}

          {claimsOnPage === 0 ? (
            <EmptyState
              state="empty"
              density="compact"
              icon="navigation.knowledge"
              className={local.empty}
              data-testid="dossier-empty"
              title={complete ? wiki('wiki.empty.title') : wiki('wiki.empty.partialTitle')}
              description={
                complete
                  ? wiki('wiki.empty.description', { name })
                  : wiki('wiki.empty.partialDescription', { name })
              }
            />
          ) : (
            <>
              <nav aria-label={t3('chapters')}>
                <ul className={local.chips}>
                  {model.chapters.map((entry) => (
                    <li key={entry.key}>
                      <Button
                        variant="neutral"
                        size="2xs"
                        shape="pill"
                        aria-current={chapter === entry.key ? 'true' : undefined}
                        title={t3('chapterJump', { chapter: chapterLabel(entry.key) })}
                        onClick={() => jump(entry.key)}
                      >
                        {chapterLabel(entry.key)}
                      </Button>
                    </li>
                  ))}
                </ul>
              </nav>

              {visibleChapters.map((entry) => {
                const sections =
                  CHAPTERS.find((chapterDef) => chapterDef.key === entry.key)?.sections ?? []
                return (
                  <section
                    key={entry.key}
                    className={local.chapter}
                    aria-labelledby={`dossier-${entry.key}`}
                    data-chapter={entry.key}
                  >
                    <h3 id={`dossier-${entry.key}`} className={local.chapterHead} tabIndex={-1}>
                      {chapterLabel(entry.key)}
                    </h3>
                    {entry.key === 'surroundings' &&
                    entry.items.some((item) => item.section === 'environment') ? (
                      <p className={local.caveat}>{t('environmentCaveat')}</p>
                    ) : null}
                    {entry.items.length ? (
                      sections
                        .filter((section) => section !== 'recent_changes')
                        .map((section) => {
                          const items = entry.items.filter((item) => item.section === section)
                          if (!items.length) return null
                          return (
                            <ul
                              key={section}
                              className={local.list}
                              data-testid={`dossier-section-${section}`}
                            >
                              {items.map((item) => (
                                <DossierStatement
                                  key={item.item_key}
                                  item={item}
                                  ordinalBySource={model.ordinalBySource}
                                  onPeek={(source, owner) => openPeek({ source, item: owner })}
                                  actionsAvailable={actionsAvailable}
                                  state={actions[item.item_key]}
                                  onAction={runAction}
                                  onReload={reload}
                                />
                              ))}
                            </ul>
                          )
                        })
                    ) : (
                      <p className={local.chapterNote}>
                        {complete ? t3('chapterEmptyComplete') : t3('chapterEmptyPartial')}
                      </p>
                    )}
                    {entry.count !== entry.items.length ? (
                      <p className={local.note} data-testid="dossier-count-mismatch">
                        {t3('countMismatch', { count: entry.count, shown: entry.items.length })}
                      </p>
                    ) : null}
                    {entry.key === 'current' && model.recent.length ? (
                      <div data-testid="dossier-section-recent_changes">
                        <DossierFold
                          nested
                          label={`${t3('recentChanges')} · ${model.recent.length}`}
                          hint={t3('recentChangesHint')}
                        >
                          <ul className={`${local.list} ${local.viewList}`}>
                            {model.recent.map(({ item, home }) => (
                              <DossierStatement
                                key={item.item_key}
                                item={item}
                                view
                                peekItem={home}
                                ordinalBySource={model.ordinalBySource}
                                onPeek={(source, owner) => openPeek({ source, item: owner })}
                              />
                            ))}
                          </ul>
                          {model.recentMore ? (
                            <p className={local.note}>
                              {t('moreInView', { count: model.recentMore.count })}
                              {model.recentMore.unit_ids_truncated ? ` · ${t('truncated')}` : null}
                            </p>
                          ) : null}
                        </DossierFold>
                      </div>
                    ) : null}
                  </section>
                )
              })}
              {remainingChapters.length ? (
                <div className={local.stateLine} data-testid="dossier-chapters-remaining">
                  <p>
                    {t3('chaptersRemaining', {
                      chapters: remainingChapters.length,
                      statements: remainingStatements,
                    })}
                  </p>
                  <Button
                    variant="neutral"
                    size="sm"
                    onClick={() => setShownChapters((count) => count + 1)}
                  >
                    {t3('showNextChapter', {
                      chapter: chapterLabel(remainingChapters[0]!.key),
                      count: remainingChapters[0]!.count,
                    })}
                  </Button>
                </div>
              ) : null}
            </>
          )}

          <DossierFold nested label={details('details')} testId="dossier-details">
            <DossierLeavesOut page={page} name={name} />
            {!model.allSectionsPresent ? (
              <p className={local.note}>{t('sectionsMissing')}</p>
            ) : null}
            <div className={local.folds}>
              <section className={local.stateLine} aria-label={t3('contactRecords.title')}>
                <h3 className={local.stateBadge}>{t3('contactRecords.title')}</h3>
                {contactWriter.status === 'loading' ? (
                  <LoadingRows label={wiki('entityPanel.writerLoading')} />
                ) : contactWriter.status === 'ready' ? (
                  <p data-testid="contact-writer-stage">
                    {['shadow', 'compatibility_primary', 'writer_freeze'].includes(
                      contactWriter.stage
                    )
                      ? wiki('entityPanel.writerStage', {
                          stage: wiki(`entityPanel.writerStages.${contactWriter.stage}`),
                        })
                      : wiki('entityPanel.writerUnknown')}
                  </p>
                ) : contactWriter.status === 'hidden' ? null : contactWriter.status === 'error' ? (
                  <p role="alert" data-testid="contact-writer-stage-error">
                    {wiki('entityPanel.writerError')}
                  </p>
                ) : (
                  <p role="status" data-testid="contact-writer-stage-unavailable">
                    {wiki('entityPanel.writerUnknown')}
                  </p>
                )}
                {contactKnowledge.status === 'loading' ? (
                  <div data-testid="contact-knowledge-loading">
                    <LoadingRows label={t3('contactRecords.loading')} />
                  </div>
                ) : contactKnowledge.status === 'error' ? (
                  <p role="alert" data-testid="contact-knowledge-error">
                    {t3('contactRecords.error')}
                  </p>
                ) : contactKnowledge.records.length === 0 ? (
                  <p data-testid="contact-knowledge-empty">{t3('contactRecords.empty')}</p>
                ) : (
                  <ul data-testid="contact-knowledge-records">
                    {contactKnowledge.records.map(({ record }) => {
                      const generated = readUnitGeneratedDisclosure(record.metadata_json)
                      const origin = record.metadata_json?.projection_origin
                      return (
                        <li key={record.id} data-testid={`contact-knowledge-record-${record.id}`}>
                          <span>
                            {record.title?.trim() || record.record_type.replace(/_/g, ' ')}
                          </span>
                          {generated ? <span> · {wiki('entityPanel.unitGenerated')}</span> : null}
                          {!generated && typeof origin === 'string' && origin.length > 0 ? (
                            <span> · {t3('contactRecords.unknownOrigin')}</span>
                          ) : null}
                        </li>
                      )
                    })}
                  </ul>
                )}
              </section>
              {narrativeExcluded > 0 ? <p className={local.note}>{t3('summaryPartial')}</p> : null}
              {claimsOnPage > 0 && (!attribution || attribution.total > 0) ? (
                <p className={local.note} data-testid="dossier-attribution">
                  {!attribution
                    ? t3('attributionUnknown')
                    : attribution.subject === attribution.total
                      ? wiki('wiki.attribution.allSubject', { count: attribution.total, name })
                      : t3('attribution', { ...attribution, name })}
                </p>
              ) : null}
              <DossierFold label={t3('pageRecordsTitle')} testId="dossier-page-units-fold">
                <PageUnits model={model} />
                <RawUnitPages
                  contactId={contactId}
                  nested
                  label={t3('storedUnits', { name })}
                  hint={t3('storedUnitsHint')}
                />
              </DossierFold>
              <div data-testid="dossier-section-sources">
                <DossierFold label={t3('registerTitle', { count: model.registerCount })}>
                  <SourceRegister model={model} sourcesMore={model.sourcesMore} onPeek={openPeek} />
                </DossierFold>
              </div>
              <RevisionHistory
                contactId={contactId}
                statementFor={statementFor}
                semanticReview={semanticReview}
                refreshKey={historyRefreshKey}
              />
              <DossierFold label={t3('aboutTitle')} testId="dossier-coverage">
                <DossierAbout page={page} orderLocal={!model.fromCore} />
              </DossierFold>
            </div>
          </DossierFold>
        </div>
      </Card>

      <Sheet open={Boolean(peek)} onOpenChange={(open) => (open ? null : setPeek(null))}>
        {peek ? (
          <SheetContent
            title={peekOrdinal !== null ? t3('peekTitle', { n: peekOrdinal }) : t('evidenceTitle')}
            closeLabel={t('close')}
            side="right"
          >
            <EvidencePeek
              embedded
              source={peek.source}
              itemKey={peek.item?.item_key ?? null}
              claim={peek.item?.statement ?? null}
              otherClaims={peekOthers}
              projectionId={page.projection?.projection_id ?? null}
              objectId={contactId}
              language={language}
              onClose={() => setPeek(null)}
            />
          </SheetContent>
        ) : null}
      </Sheet>
    </div>
  )
}
