'use client'

/**
 * The card a chat message shows for one persisted artifact revision (PPW-104).
 *
 * The stored message params provide immutable refs and receipt state; the authenticated revision
 * read provides the title. The card is OPEN by default (decided 2026-10-10): its header carries the
 * title and ONE collapse chevron (chart receipt state stays in Details) — collapsing
 * leaves exactly that header. There is no separate "show preview"/"hide preview" control any more,
 * and the reader's choice is remembered per artifact, so reloading the conversation restores it.
 */
import {
  createContext,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { useTranslations } from 'next-intl'

import { Button, SaraIcon, SegmentedControl, Skeleton } from '@/design-system'
import { getApiBaseUrl } from '@/lib/api-config'
import { getAuthHeaders } from '@/lib/auth-utils'

import { ChartViewer, deckSlidesOf } from './ChartViewer'
import { readChartSource } from './chart/source'
import { slidePageOutputRefs, type DeckView } from './DeckPreview'
import { useCachedOutputBlob } from './data/artifact-outputs'
import { useArtifactRevision } from './data/artifact-revision'
import type { ArtifactReceiptState, ArtifactRevisionParams, ArtifactRevisionRead } from './types'
import styles from './ArtifactCard.module.css'

/** Catalogue keys of the receipt-state vocabulary, for the header's one state word. */
const STATE_LABEL_KEY: Readonly<Record<ArtifactReceiptState, string>> = {
  ready: 'artifact.state.ready',
  queued: 'artifact.state.queued',
  rendering: 'artifact.state.rendering',
  partial: 'artifact.state.partial',
  failed: 'artifact.state.failed',
  cancelled: 'artifact.state.cancelled',
}

/* Per artifact, so collapsing one deck leaves every other card standing — the same per-item
   discipline the audio-presentation dismissal uses (`AudioPresentationStatus.tsx`). The identity is
   the artifact's own ref, falling back to the revision ref for a message that carries none, so a
   second revision of the same artifact inherits the reader's choice rather than resetting it. */
const COLLAPSE_KEY_PREFIX = 'sara.chat.artifactCard.collapsed.'

function collapseKey(artifactId: string): string {
  return `${COLLAPSE_KEY_PREFIX}${artifactId}`
}

function readCollapsed(artifactId: string): boolean {
  try {
    return globalThis.localStorage?.getItem(collapseKey(artifactId)) !== null
  } catch {
    // Blocked or unavailable storage simply means "no stored choice": the card opens by default.
    return false
  }
}

function writeCollapsed(artifactId: string, collapsed: boolean): void {
  try {
    if (collapsed) globalThis.localStorage?.setItem(collapseKey(artifactId), String(Date.now()))
    else globalThis.localStorage?.removeItem(collapseKey(artifactId))
  } catch {
    // A reader whose storage is blocked gets the default next time; nothing but the choice is lost.
  }
}

export interface ArtifactCardProps {
  /** Persisted refs and state stored with the message. */
  params: ArtifactRevisionParams
  /** The message sentence, already resolved to the reader's locale. */
  body: ReactNode
  /**
   * One quiet line under the card, supplied by the surface that knows more about where the
   * artifact came from (for example the template and transcript of an audio presentation). Links
   * inside it take the card's own link style through `artifactCardFooterLinkClassName`.
   */
  footer?: ReactNode
  /** User actions for an audio-produced deck, rendered with its preview controls. */
  actions?: ReactNode | ((read: ArtifactRevisionRead | undefined) => ReactNode)
  /**
   * Extra technical lines for the card's collapsed "Technische Details" block, from the surface
   * that knows them (for example the recording an audio presentation was built from). The card
   * never derives such a fact itself, and nothing passed here appears on the card face.
   */
  details?: ReactNode
  /** User-facing failure reason and existing retry action, when the surface has them. */
  failureContent?: ReactNode
  /** The enclosing turn's avatar, moved into this card's header at phone widths. */
  headerAvatar?: ReactNode
}

/** Button-like link style for user actions a surface adds to the deck action row. */
export const artifactCardActionLinkClassName = styles.actionLink
export const artifactCardTemplateMenuClassName = styles.templateMenu

/**
 * The revision read the card already holds, for a `footer` node the card's own surface supplied.
 * A footer reads the revision's stored facts (its template pin) through this instead of issuing a
 * second read or guessing from a live job; with no card above it, it is simply undefined.
 */
export const ArtifactRevisionReadContext = createContext<ArtifactRevisionRead | undefined>(
  undefined
)

/** The enclosing card's revision read, or undefined outside one. */
export function useEnclosingArtifactRevision(): ArtifactRevisionRead | undefined {
  return useContext(ArtifactRevisionReadContext)
}

/** The first page and full PDF use the same authenticated sealed-output reader as deck files. */
function DocumentPreview({
  read,
  revisionRef,
  title,
  state,
}: {
  read: ArtifactRevisionRead
  revisionRef: string
  title: string
  state: ArtifactReceiptState
}) {
  const t = useTranslations('chat')
  const pageRef = slidePageOutputRefs(read.receipt.outputs).get(1) ?? null
  const pdfRef =
    read.receipt.outputs.find(
      (slot) =>
        slot.format === 'pdf' &&
        slot.state === 'ready' &&
        (!slot.role || slot.role === 'primary') &&
        slot.output_ref !== null
    )?.output_ref ?? null
  const savedImage =
    read.document_preview?.output_ref === pageRef ? read.document_preview.data_url : null
  const [failedSavedImage, setFailedSavedImage] = useState<string | null>(null)
  const savedImageReady = savedImage !== null && savedImage !== failedSavedImage
  const image = useCachedOutputBlob(savedImageReady ? null : pageRef, 'png', revisionRef)
  const pdf = useCachedOutputBlob(pdfRef, 'pdf', revisionRef)
  const [failedImageRef, setFailedImageRef] = useState<string | null>(null)
  const imageUrl = savedImageReady ? savedImage : image.kind === 'ready' ? image.url : null
  const imageReady = imageUrl !== null && pageRef !== failedImageRef
  const pending = state === 'queued' || state === 'rendering'
  const loading = !imageReady && (image.kind === 'loading' || (pending && pageRef === null))
  const preview =
    imageReady && imageUrl !== null ? (
      <img
        src={imageUrl}
        loading="eager"
        alt={t('artifact.document.previewAlt', { title })}
        onError={() => {
          if (savedImageReady) setFailedSavedImage(savedImage)
          else setFailedImageRef(pageRef)
        }}
      />
    ) : (
      <SaraIcon name="entity.file" size="sm" decorative />
    )

  return (
    <div className={styles.documentPreview} data-document-preview="">
      {pdf.kind === 'ready' ? (
        <a
          className={styles.documentThumbnail}
          href={pdf.url}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={t('artifact.document.openPdf', { title })}
          title={t('artifact.document.openPdf', { title })}
        >
          {preview}
        </a>
      ) : (
        <div className={styles.documentThumbnail}>{preview}</div>
      )}
      {loading ? (
        <div role="status" className={styles.documentLoading}>
          <span className="sr-only">{t('artifact.document.previewLoading')}</span>
          <Skeleton size="sm" />
          <Skeleton size="sm" />
        </div>
      ) : null}
      {!loading && !imageReady ? (
        <p role="status">{t('artifact.document.previewUnavailable')}</p>
      ) : null}
      {pdf.kind === 'unavailable' && !(pending && pdfRef === null) ? (
        <p role="status">{t('artifact.document.pdfUnavailable')}</p>
      ) : null}
    </div>
  )
}

export function ArtifactCard({
  params,
  body,
  footer,
  details,
  actions,
  failureContent,
  headerAvatar,
}: ArtifactCardProps) {
  const t = useTranslations('chat')
  const [deckView, setDeckView] = useState<DeckView>('slides')
  const [chartView, setChartView] = useState<'chart' | 'table'>('chart')
  const [deckIndex, setDeckIndex] = useState(0)
  const [regenerating, setRegenerating] = useState(false)
  const [regenerateFailed, setRegenerateFailed] = useState(false)
  const artifactId = params.artifact_ref ?? params.revision_ref
  const contentId = useId()
  const collapseControl = useRef<HTMLButtonElement>(null)
  const revision = useArtifactRevision(params.state === 'cancelled' ? null : params.revision_ref)
  const read = revision.data
  const spec = read?.source_json.spec
  const specTitle =
    spec && typeof spec === 'object' && !Array.isArray(spec) && 'title' in spec
      ? spec.title
      : undefined
  // Each presentation revision retains its own name; the shared instance title may differ.
  const title =
    read?.instance.artifact_type === 'presentation' &&
    typeof specTitle === 'string' &&
    specTitle.trim() !== ''
      ? specTitle
      : read?.instance.title || t('artifact.card.label')
  /* The card owns the deck's view and index so the two tabs share ONE pager: an outline row jumps
     to its slide and switches back to the stage. A source that is not a renderable deck gets no
     tabs at all — the viewer's own policy stays the only authority on what a deck is. */
  const deckSlides = useMemo(() => deckSlidesOf(read?.source_json), [read])
  const hasDeckTabs = deckSlides !== null && deckSlides.length > 0
  const chartSource = useMemo(() => (read ? readChartSource(read.source_json) : null), [read])
  const isChartCard = read?.instance.artifact_type === 'chart' || chartSource !== null
  const chartSpecTitle = chartSource?.spec.title
  const legacySubtitle =
    chartSpecTitle && typeof chartSpecTitle === 'object' && !Array.isArray(chartSpecTitle)
      ? (chartSpecTitle as Record<string, unknown>).subtitle
      : undefined
  const chartSubtitle = chartSource?.intent
    ? chartSource.subtitle?.trim() === chartSource.unit?.trim()
      ? ''
      : (chartSource.subtitle ?? '')
    : typeof legacySubtitle === 'string'
      ? legacySubtitle
      : Array.isArray(legacySubtitle) && legacySubtitle.every((line) => typeof line === 'string')
        ? legacySubtitle.join(' · ')
        : ''
  const isDocumentCard =
    read?.instance.artifact_type === 'document' || read?.source_json.schema === 'document.v1'
  const isPresentationCard = read?.instance.artifact_type === 'presentation' && hasDeckTabs
  const nativePptxOnly =
    read?.revision?.output_capability?.reason === 'NATIVE_TEMPLATE_PPTX_ONLY' &&
    !read.receipt.outputs.some(
      (slot) =>
        slot.state === 'ready' && (slot.format === 'pdf' || slot.role?.startsWith('slide-page-'))
    )
  // Ready files do not erase a partial delivery (for example a recorded content limitation).
  const state =
    read?.receipt.state === 'ready' && params.state === 'partial'
      ? 'partial'
      : (read?.receipt.state ?? params.state)
  const showDeckSummary = hasDeckTabs && !(state === 'failed' && failureContent)
  const pageOutputRefs = useMemo(
    () => (read ? slidePageOutputRefs(read.receipt.outputs) : new Map<number, string>()),
    [read]
  )
  const firstPageRef = pageOutputRefs.get(1) ?? null
  const hasPageImages = pageOutputRefs.size > 0
  const nativePreviewFailed =
    isPresentationCard &&
    read?.receipt.warnings.some(
      (warning) => warning.code === 'NATIVE_PRESENTATION_PREVIEW_FAILED'
    ) === true
  const failedOutputs =
    read?.receipt.outputs.some(
      (slot) => slot.state === 'failed' && (!slot.role || slot.role === 'primary')
    ) === true
  const outputsInProgress =
    read?.receipt.outputs.some(
      (slot) => slot.state === 'queued' || slot.state === 'rendering' || slot.state === 'validating'
    ) === true
  const regenerate = async () => {
    if (!read || regenerating) return
    setRegenerating(true)
    setRegenerateFailed(false)
    try {
      const formats = failedOutputs
        ? [
            ...new Set(
              read.receipt.outputs
                .filter(
                  (slot) => slot.state === 'failed' && (!slot.role || slot.role === 'primary')
                )
                .map((slot) => slot.format)
            ),
          ]
        : (read.revision?.requested_outputs ??
          read.receipt.outputs
            .filter(
              (slot) => slot.role === 'primary' && (slot.format === 'pdf' || slot.format === 'pptx')
            )
            .map((slot) => slot.format))
      if (formats.length === 0) return
      const headers = new Headers(await getAuthHeaders())
      headers.set('Content-Type', 'application/json')
      headers.set('Idempotency-Key', `artifact-output:${crypto.randomUUID()}`)
      const response = await fetch(
        `${getApiBaseUrl()}/api/artifacts/${encodeURIComponent(artifactId)}/outputs`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({ revision_ref: params.revision_ref, formats }),
        }
      )
      if (!response.ok) throw new Error('The presentation could not be regenerated.')
      await revision.refetch()
    } catch {
      setRegenerateFailed(true)
    } finally {
      setRegenerating(false)
    }
  }
  const cardActions = typeof actions === 'function' ? actions(read) : actions
  const revisionVersion =
    read?.instance.artifact_type === 'presentation' && read.revision?.revision_number
      ? t('artifact.card.revisionVersion', { number: read.revision.revision_number })
      : null

  /* `cancelled` is the projection of retired storage (K1): a viewer would promise a read Core
     refuses. Every other state has a persisted revision source that may be shown. */
  const canOpen = params.state !== 'cancelled'

  /* Open by default. The stored choice is read in an effect rather than in the initializer so the
     server and the client render the same first frame — a collapsed card costs one frame, and no
     reader ever sees a hydration mismatch instead. */
  const [collapsed, setCollapsed] = useState(false)
  const [retainedArtifactId, setRetainedArtifactId] = useState<string | null>(null)
  useEffect(() => {
    const storedCollapsed = readCollapsed(artifactId)
    setCollapsed(storedCollapsed)
    if (!storedCollapsed && hasPageImages) setRetainedArtifactId(artifactId)
  }, [artifactId, hasPageImages])
  const open = !collapsed
  const retainOpenedContent = retainedArtifactId === artifactId
  const headerImage = useCachedOutputBlob(
    collapsed && showDeckSummary ? firstPageRef : null,
    'png',
    params.revision_ref
  )

  const toggle = () => {
    const next = !collapsed
    writeCollapsed(artifactId, next)
    setCollapsed(next)
    if (hasPageImages) setRetainedArtifactId(artifactId)
    // Chart chrome moves between the expanded frame and the collapsed card. Keep keyboard focus.
    if (isChartCard)
      requestAnimationFrame(() => collapseControl.current?.focus({ preventScroll: true }))
  }

  /* The LIVE receipt state once the read has arrived, else the state persisted with the message: a
     deck that finished rendering after its message was stored must not keep saying "queued". */
  /* Chart receipt states stay in Details; other artifacts retain their existing progress word. */
  const stateLabel =
    isChartCard || (state === 'ready' && !isDocumentCard) ? null : t(STATE_LABEL_KEY[state])
  const toggleLabel = open
    ? t('artifact.card.close', { title })
    : t('artifact.card.open', { title })

  /* Slides/Outline, the dummy's tab pair (§5(b)): a 2px-padded segmented container whose active
     tab is the raised white one. Rendered between the card's title and its stage. */
  const deckTabs =
    hasDeckTabs && open ? (
      <SegmentedControl
        className={styles.tabs}
        semantics="tablist"
        size="compact"
        label={t('artifact.deck.tabsLabel')}
        value={nativePptxOnly ? 'outline' : deckView}
        options={(nativePptxOnly ? (['outline'] as const) : (['slides', 'outline'] as const)).map(
          (view) => ({
            value: view,
            id: `artifact-deck-${params.revision_ref}-${view}`,
            label: t(view === 'slides' ? 'artifact.deck.viewSlides' : 'artifact.deck.viewOutline'),
          })
        )}
        onValueChange={(view) => setDeckView(view as DeckView)}
      />
    ) : null

  const cardHeader = (
    <header className={styles.header} data-collapsed={collapsed || undefined}>
      {headerAvatar ? <span className={styles.headerAvatar}>{headerAvatar}</span> : null}
      {collapsed && showDeckSummary && !nativePptxOnly ? (
        <span className={styles.thumbnail} aria-hidden="true">
          {headerImage.kind === 'ready' ? (
            <img src={headerImage.url} alt="" />
          ) : (
            <SaraIcon name="entity.file" size="sm" decorative />
          )}
        </span>
      ) : null}
      {isChartCard ? (
        <div className={styles.chartHeading}>
          <p className={styles.headerTitle}>{title}</p>
          {open && chartSubtitle ? <p className={styles.chartSubtitle}>{chartSubtitle}</p> : null}
        </div>
      ) : (
        <p className={styles.headerTitle}>{title}</p>
      )}
      {isChartCard && open ? (
        <SegmentedControl
          className={styles.tabs}
          semantics="tablist"
          size="compact"
          label={t('artifact.chart.viewLabel')}
          value={chartView}
          options={(['chart', 'table'] as const).map((view) => ({
            value: view,
            label: t(`artifact.chart.${view}Tab`),
          }))}
          onValueChange={(view) => setChartView(view as 'chart' | 'table')}
        />
      ) : null}
      {revisionVersion ? <span className={styles.headerCount}>{revisionVersion}</span> : null}
      {collapsed && showDeckSummary && deckSlides ? (
        <span className={styles.headerCount}>
          {t('artifact.card.slideCount', { count: deckSlides.length })}
        </span>
      ) : null}
      {stateLabel === null ? null : (
        <span
          className={styles.headerState}
          data-artifact-header-state={state}
          role={isDocumentCard ? 'status' : undefined}
        >
          {stateLabel}
        </span>
      )}
      {canOpen ? (
        /* `aria-controls` points at the content region only while it exists: a collapsed card
           removes it, and a reference to an absent id is invalid rather than merely stale. */
        <Button
          variant="ghost"
          size="2xs"
          iconOnly
          icon={open ? 'navigation.chevronUp' : 'action.expand'}
          ref={collapseControl}
          className={styles.chevron}
          aria-expanded={open}
          aria-controls={open ? contentId : undefined}
          aria-label={toggleLabel}
          title={toggleLabel}
          onClick={toggle}
        />
      ) : null}
    </header>
  )

  return (
    <ArtifactRevisionReadContext.Provider value={read}>
      <section
        className={styles.root}
        aria-label={title}
        data-chart-card={isChartCard ? 'true' : undefined}
        data-presentation-card={isPresentationCard ? 'true' : undefined}
        data-artifact-state={params.state}
        data-artifact-revision={params.revision_ref}
      >
        {/* ONE header, ONE title, ONE chevron (SPEC §5(b), dummy line 356). Collapsed, this header
            is the whole card. */}
        {!isChartCard || !open || (state === 'failed' && failureContent) ? cardHeader : null}

        {state === 'failed' && failureContent && collapsed ? (
          <div className={styles.failedCollapsed} data-failed-artifact="">
            {failureContent}
          </div>
        ) : null}

        {canOpen && (open || retainOpenedContent) ? (
          <div
            id={open ? contentId : undefined}
            className={styles.content}
            hidden={!open}
            aria-hidden={!open}
          >
            {(nativePreviewFailed || failedOutputs) && !failureContent ? (
              <div className={styles.footer} data-artifact-retry="">
                {nativePreviewFailed ? <p>{t('artifact.deck.nativePreviewFailed')}</p> : null}
                <Button
                  size="sm"
                  variant="neutral"
                  disabled={outputsInProgress}
                  loading={regenerating}
                  onClick={() => void regenerate()}
                >
                  {regenerating ? t('artifact.card.retrying') : t('artifact.card.retry')}
                </Button>
                {regenerateFailed ? (
                  <p role="alert">{t('artifact.deck.regenerateFailed')}</p>
                ) : null}
              </div>
            ) : null}
            {isDocumentCard && read ? (
              <DocumentPreview
                key={params.revision_ref}
                read={read}
                revisionRef={params.revision_ref}
                title={title}
                state={state}
              />
            ) : null}
            {nativePptxOnly ? (
              <p className={styles.footer} data-native-pptx-only="">
                {t('artifact.deck.nativePptxOnly')}
              </p>
            ) : null}
            {state === 'failed' && failureContent ? (
              <div className={styles.failedArtifact} data-failed-artifact="">
                {failureContent}
              </div>
            ) : (
              <ChartViewer
                params={params}
                read={read}
                titleInCard
                chartHeaderInCard={isChartCard}
                chartCardHeader={isChartCard && open ? cardHeader : undefined}
                chartView={isChartCard ? chartView : undefined}
                onChartViewChange={isChartCard ? setChartView : undefined}
                deckTabs={deckTabs}
                extraDetails={
                  isPresentationCard ? (
                    <>
                      {details}
                      {footer ? <p className={styles.footer}>{footer}</p> : null}
                    </>
                  ) : (
                    details
                  )
                }
                deckActions={cardActions}
                deckView={nativePptxOnly ? 'outline' : deckView}
                deckIndex={deckIndex}
                onDeckIndexChange={(index) => {
                  setDeckIndex(index)
                  setDeckView('slides')
                }}
              />
            )}
            {(state !== 'failed' || !failureContent) && body !== null && body !== undefined ? (
              <div className={styles.body}>{body}</div>
            ) : null}
            {footer && !isPresentationCard ? <p className={styles.footer}>{footer}</p> : null}
          </div>
        ) : null}
      </section>
    </ArtifactRevisionReadContext.Provider>
  )
}
