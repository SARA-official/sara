'use client'
import Link from 'next/link'

/**
 * Viewer for one persisted artifact revision. Source discrimination and validation happen before
 * either runtime is imported; chart reads additionally pass through Vega's deny-all loader.
 */

import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { useLocale, useTranslations } from 'next-intl'

import type { EmbedOptions } from 'vega-embed'
import { ROOT_ATTRIBUTE } from '@sara/contracts/src/appearance-preferences'
import { normalizeChartTemporalOrder } from '@sara/contracts/src/chart-temporal-order'
import { ChartDataTable } from './chart/DataTable'
import { ChartExportPanel } from './chart/ExportPanel'
import {
  buildChartVegaConfig,
  buildChartNumberLocale,
  formatChartNumber,
} from './chart/design'
import { readChartTheme } from './chart/runtime-theme'
import { chartMonthLabels, mobileBarSpec } from './chart/mobile'
import { readChartSource, chartDataText } from './chart/source'

import { asChartSpec, ChartPolicyError, chartPolicy } from './chart-policy'
import { useArtifactRevision } from './data/artifact-revision'
import { downloadArtifactOutput } from './data/artifact-outputs'
import {
  DeckPreview,
  isSlidePageOutput,
  presentationPreviewSlides,
  type DeckView,
  type PresentationPreviewSlide,
} from './DeckPreview'
import { Button, SegmentedControl, Skeleton } from '@/design-system'
import { formatFileSize } from '@/lib/file-size'
import { DEFAULT_UI_LOCALE, isUiLocale, type UiLocale } from '@/i18n/config'
import { formatDisplayDate, formatDisplayTime } from '@/i18n/formats'
import {
  ARTIFACT_FORMAT_LABEL,
  type ArtifactOutputSlot,
  type ArtifactOutputState,
  type ArtifactReceiptState,
  type ArtifactRevisionParams,
  type ArtifactRevisionRead,
} from './types'
import styles from './ChartViewer.module.css'

const MAX_DIAGRAM_SOURCE_LENGTH = 12_000
const UNSAFE_DIAGRAM_PATTERNS = [
  /^\s*---\s*(?:\r\n?|\n)/u,
  /%%\{|</u,
  /\b(?:https?|data|file|javascript|blob|ftp):|\/\/[^\s/]+/iu,
  /\b(?:click|href|src|include)\b/iu,
]

function staticChartTitle(source: Record<string, unknown>) {
  const lines = (value: unknown): string[] | null =>
    typeof value === 'string'
      ? [value]
      : Array.isArray(value) && value.every((line) => typeof line === 'string')
        ? value
        : null
  const title = source.title
  const fields =
    typeof title === 'object' && title !== null && !Array.isArray(title)
      ? (title as Record<string, unknown>)
      : { text: title }
  const text = lines(fields.text)
  const subtitle = fields.subtitle === undefined ? [] : lines(fields.subtitle)
  // Runtime expressions are Vega's responsibility: never remove a title we cannot render fully.
  return text && subtitle ? { text, subtitle } : null
}

type SelectedSource =
  | { kind: 'chart'; source: Record<string, unknown> }
  | { kind: 'diagram'; source: string }
  | { kind: 'document' }
  | { kind: 'presentation'; spec: Record<string, unknown> }
  | { kind: 'page' }
  | {
      kind: 'invalid'
      sourceKind: 'chart' | 'diagram' | 'document' | 'presentation'
    }

function selectSource(source: Record<string, unknown>): SelectedSource {
  if (source.schema === 'page.v1') return { kind: 'page' }
  const envelope =
    source.schema === 'document.v1'
      ? ('document' as const)
      : source.schema === 'presentation.v1'
        ? ('presentation' as const)
        : null
  if (envelope !== null) {
    const spec = source.spec
    const keys = Object.keys(source)
    const validDigest =
      Object.prototype.hasOwnProperty.call(source, '$digest') &&
      typeof source.$digest === 'string' &&
      /^[a-f0-9]{64}$/u.test(source.$digest)
    const validEnvelope =
      (keys.length === 2 ||
        (keys.length === 3 && keys.includes('$digest') && validDigest)) &&
      typeof spec === 'object' &&
      spec !== null &&
      !Array.isArray(spec)
    return validEnvelope
      ? envelope === 'presentation'
        ? { kind: envelope, spec: spec as Record<string, unknown> }
        : { kind: envelope }
      : { kind: 'invalid', sourceKind: envelope }
  }
  if (Object.prototype.hasOwnProperty.call(source, 'mermaid')) {
    const keys = Object.keys(source)
    const diagram = source.mermaid
    const validDigest =
      !Object.prototype.hasOwnProperty.call(source, '$digest') ||
      (typeof source.$digest === 'string' &&
        /^[a-f0-9]{64}$/u.test(source.$digest))
    const validSourceKeys =
      keys.length === 1 ||
      (keys.length === 2 && keys.includes('$digest') && validDigest)
    if (
      validSourceKeys &&
      typeof diagram === 'string' &&
      diagram.length > 0 &&
      diagram.length <= MAX_DIAGRAM_SOURCE_LENGTH &&
      !UNSAFE_DIAGRAM_PATTERNS.some((pattern) => pattern.test(diagram))
    ) {
      return { kind: 'diagram', source: diagram }
    }
    return { kind: 'invalid', sourceKind: 'diagram' }
  }

  const chart =
    source.schema === 'sara.chart.v2'
      ? (readChartSource(source)?.spec ?? null)
      : Object.prototype.hasOwnProperty.call(source, 'vega_lite_spec')
        ? Object.keys(source).length === 1 &&
          typeof source.vega_lite_spec === 'object' &&
          source.vega_lite_spec !== null &&
          !Array.isArray(source.vega_lite_spec)
          ? (source.vega_lite_spec as Record<string, unknown>)
          : null
        : source
  return chart === null
    ? { kind: 'invalid', sourceKind: 'chart' }
    : { kind: 'chart', source: chart }
}
/** Mermaid is client-only and loaded only for persisted diagram sources. */
const MERMAID_CONFIG = {
  startOnLoad: false,
  // Mermaid 13's 'strict' turns markdown links in labels into anchors; 'stricter' refuses
  // absolute URLs, and unwrapDiagramLinks removes the relative ones it still allows.
  securityLevel: 'stricter' as const,
  htmlLabels: false,
  suppressErrorRendering: true,
  maxTextSize: MAX_DIAGRAM_SOURCE_LENGTH,
  secure: ['securityLevel', 'startOnLoad', 'htmlLabels', 'maxTextSize'],
  // Literal colours: page CSS restyles them, and no browser needs color-mix()/relative colours.
  output: { cssVariables: false },
}

let mermaidRuntime: Promise<(typeof import('mermaid'))['default']> | undefined
let mermaidRenderSequence = 0

function loadMermaid() {
  // Share initialization too: reinitializing while another render is queued changes global config.
  return (mermaidRuntime ??= import('mermaid').then(({ default: mermaid }) => {
    mermaid.initialize(MERMAID_CONFIG)
    return mermaid
  }))
}

/** Diagram labels are never navigation: keep the text of a link, drop the anchor. */
function unwrapDiagramLinks(host: HTMLElement) {
  for (const link of host.querySelectorAll('a')) link.replaceWith(...link.childNodes)
}

type ViewerFailure = 'render' | 'resize'

/** The loader entry points a viewer may never use: fetching a URL and following a resource. */
export const DENIED_LOADER_METHODS = ['load', 'sanitize'] as const

export type EmbedLoader = NonNullable<EmbedOptions['loader']>

async function denyLoaderRequest(): Promise<never> {
  throw new Error('External chart data is disabled')
}

/** Wraps a real Vega loader so every data/resource read rejects while identity and the rest of
    the surface pass through untouched. */
export function denyLoaderNetwork(loader: EmbedLoader): EmbedLoader {
  return new Proxy(loader, {
    get(target, property, receiver) {
      if (
        typeof property === 'string' &&
        (DENIED_LOADER_METHODS as readonly string[]).includes(property)
      ) {
        return denyLoaderRequest
      }
      return Reflect.get(target, property, receiver)
    },
  })
}

/** Catalogue keys for the combined receipt/output projection vocabulary. */
const STATE_LABEL_KEY: Readonly<
  Record<ArtifactOutputState | ArtifactReceiptState, string>
> = {
  ready: 'artifact.state.ready',
  queued: 'artifact.state.queued',
  rendering: 'artifact.state.rendering',
  validating: 'artifact.state.validating',
  partial: 'artifact.state.partial',
  failed: 'artifact.state.failed',
  cancelled: 'artifact.state.cancelled',
}

/** One line of the output list: a single sealed file, or ALL of a deck's page images together. */
export type ReceiptOutputLine =
  | { kind: 'slot'; slot: ArtifactOutputSlot }
  | { kind: 'slideImages'; slots: ArtifactOutputSlot[] }

/**
 * The output lines a reader sees. A rendered deck stores one page raster per slide next to its two
 * files; printing "PNG · ready" ten times states one fact ten times and buries the two files a
 * reader can actually download, so the page images collapse into ONE counted line. Nothing is
 * dropped or hidden: the count is the number of stored page slots, and every other slot — including
 * a `png` that carries no page role — keeps its own line.
 */
export function receiptOutputLines(
  outputs: readonly ArtifactOutputSlot[],
): ReceiptOutputLine[] {
  const lines: ReceiptOutputLine[] = []
  const pageImages: ArtifactOutputSlot[] = []
  for (const slot of outputs) {
    if (isSlidePageOutput(slot)) pageImages.push(slot)
    else lines.push({ kind: 'slot', slot })
  }
  if (pageImages.length > 0)
    lines.push({ kind: 'slideImages', slots: pageImages })
  return lines
}

/** State precedence, worst first: an aggregate line may never claim more than every slot holds. */
const OUTPUT_STATE_SEVERITY = [
  'failed',
  'cancelled',
  'validating',
  'rendering',
  'queued',
] as const

function aggregateOutputState(
  slots: readonly ArtifactOutputSlot[],
): ArtifactOutputState {
  for (const state of OUTPUT_STATE_SEVERITY) {
    if (slots.some((slot) => slot.state === state)) return state
  }
  return 'ready'
}

/**
 * The receipt projection shared by every viewer branch: state, output slots, and warnings
 * verbatim. With `onDownload` a ready slot that actually carries an `output_ref` offers the
 * authenticated content route as its only action; queued slots never fake one (PPW L04).
 */
function ArtifactReceipt({
  read,
  locale,
  onDownload,
  hideReadyState = false,
  hideStateWords = false,
}: {
  read: ArtifactRevisionRead
  /** The reader's locale, for the byte size of a sealed slot. */
  locale: UiLocale
  onDownload?: (slot: ArtifactOutputSlot) => Promise<void>
  hideReadyState?: boolean
  /** The enclosing document card announces the live state once in its header. */
  hideStateWords?: boolean
}) {
  const t = useTranslations('chat')
  const [downloadFailed, setDownloadFailed] = useState(false)
  const showReceiptState = !hideStateWords && (!hideReadyState || read.receipt.state !== 'ready')
  if (
    !showReceiptState &&
    read.receipt.outputs.length === 0 &&
    read.receipt.warnings.length === 0 &&
    !downloadFailed
  ) {
    return null
  }
  const lines = receiptOutputLines(read.receipt.outputs)
  return (
    <figcaption className={styles.receipt}>
      {onDownload && downloadFailed ? (
        <p className={styles.alert} role="alert">
          {t('artifact.download.failed')}
        </p>
      ) : null}
      {showReceiptState ? (
        <span className={styles.state} data-artifact-state={read.receipt.state}>
          {t(STATE_LABEL_KEY[read.receipt.state])}
        </span>
      ) : null}
      {lines.length > 0 ? (
        <ul className={styles.outputs}>
          {lines.map((line, index) => {
            /* ONE counted line for every page image of the deck instead of one identical line per
               page: the reader learns how many slides were rendered, not that the format is png. */
            if (line.kind === 'slideImages') {
              const state = aggregateOutputState(line.slots)
              return (
                <li
                  key="slide-images"
                  className={styles.output}
                  data-output-line="slide-images"
                >
                  <span>
                    {t('artifact.deck.slideImageCount', {
                      count: line.slots.length,
                    })}
                  </span>
                  {(hideStateWords && state === read.receipt.state) || (hideReadyState && state === 'ready') ? null : (
                    <span data-output-state={state}>
                      {t(STATE_LABEL_KEY[state])}
                    </span>
                  )}
                </li>
              )
            }
            const { slot } = line
            // Owner-language format names: a reader is never shown the internal lowercase token.
            const size = formatFileSize(locale, slot.size_bytes)
            return (
              <li
                key={`${slot.format}-${slot.role ?? index}`}
                className={styles.output}
              >
                <span>{ARTIFACT_FORMAT_LABEL[slot.format]}</span>
                {size === null ? null : (
                  <span className={styles.outputSize}>{size}</span>
                )}
                {(hideStateWords && slot.state === read.receipt.state) || (hideReadyState && slot.state === 'ready') ? null : (
                  <span data-output-state={slot.state}>
                    {t(STATE_LABEL_KEY[slot.state])}
                  </span>
                )}
                {onDownload &&
                slot.state === 'ready' &&
                slot.output_ref !== null ? (
                  <Button
                    variant="neutral"
                    size="xs"
                    onClick={() => {
                      setDownloadFailed(false)
                      void onDownload(slot).catch(() => setDownloadFailed(true))
                    }}
                  >
                    {t('artifact.download.action', {
                      format: ARTIFACT_FORMAT_LABEL[slot.format],
                    })}
                  </Button>
                ) : null}
              </li>
            )
          })}
        </ul>
      ) : null}
      {read.receipt.warnings.length > 0 ? (
        <ul className={styles.warnings}>
          {read.receipt.warnings.map((warning, index) => (
            <li key={`${warning.code}-${index}`}>
              {warning.code}: {warning.message}
            </li>
          ))}
        </ul>
      ) : null}
    </figcaption>
  )
}

/** The shape of the coming picture; the sentence is for assistive technology. */
function ViewerLoading({ text }: { text: string }) {
  return (
    <div className={styles.loadingStage} role="status" aria-live="polite">
      <span className="sr-only">{text}</span>
      <Skeleton className={styles.loadingShape} />
    </div>
  )
}

/** The revision's own stored facts, named in the reader's language: what built it, and when. */
function RevisionFacts({
  read,
  locale,
}: {
  read: ArtifactRevisionRead
  locale: UiLocale
}) {
  const t = useTranslations('chat')
  const pin = read.revision?.template_pin ?? null
  const created = read.revision?.created_at ?? null
  if (pin === null && created === null) return null
  return (
    <dl className={styles.facts}>
      {pin === null ? null : (
        <>
          <dt>{t('artifact.details.templatePin')}</dt>
          <dd>{pin}</dd>
        </>
      )}
      {created === null ? null : (
        <>
          <dt>{t('artifact.details.createdAt')}</dt>
          <dd>{`${formatDisplayDate(locale, created)} · ${formatDisplayTime(locale, created)}`}</dd>
        </>
      )}
    </dl>
  )
}

/**
 * The card's technical block: everything a reader does not need on the card face — the output and
 * status list, byte sizes, the stored template pin, the revision's creation time — behind ONE
 * collapsed-by-default chevron at the very bottom (decided 2026-10-10). A viewer rendered without a
 * card (the Page sections) has no card face to keep quiet, so it shows the same receipt directly.
 */
function TechnicalBlock({
  inCard,
  read,
  locale,
  extraDetails,
  children,
  disclosure,
}: {
  inCard: boolean
  read: ArtifactRevisionRead
  locale: UiLocale
  extraDetails?: ReactNode
  children: ReactNode
  disclosure?: { id: string; open: boolean }
}) {
  const t = useTranslations('chat')
  if (!inCard) return <>{children}</>
  const body = (
    <div className={styles.technicalBody}>
      {children}
      <RevisionFacts read={read} locale={locale} />
      {extraDetails}
    </div>
  )
  if (disclosure) return (
    <div id={disclosure.id} className={styles.technical} data-artifact-technical="" hidden={!disclosure.open}>
      {body}
    </div>
  )
  return (
    <details className={styles.technical} data-artifact-technical="">
      <summary className={styles.technicalSummary}>
        {t('artifact.details.toggle')}
      </summary>
      {body}
    </details>
  )
}

export interface ChartViewerProps {
  params: ArtifactRevisionParams
  /** The enclosing chart card owns its header and two views. */
  chartView?: 'chart' | 'table'
  onChartViewChange?: (view: 'chart' | 'table') => void
  chartHeaderInCard?: boolean
  /** Card title, compact view switch and collapse control inside the chart frame. */
  chartCardHeader?: ReactNode
  /** Optional title-aware control rendered immediately after the visual artifact. */
  controls?: ReactNode
  /**
   * The persisted revision in the documented `{ receipt, source_json, instance.title }` shape,
   * when the parent already holds it. Without it the viewer performs the one documented GET;
   * either way the spec only ever comes from persisted revision storage.
   */
  read?: ArtifactRevisionRead
  /** The card's Slides/Outline tab pair, rendered between the title and the stage. */
  deckTabs?: ReactNode
  /** User actions for an audio-produced deck, kept beside Present/Download. */
  deckActions?: ReactNode
  /**
   * The card's Slides/Outline tab and its selected slide, for a deck source. The card owns both so
   * an outline row can switch back to the stage and land on its own slide; a viewer rendered
   * without them (a Page section) defaults to the stage and pages on its own.
   */
  deckView?: DeckView
  deckIndex?: number
  onDeckIndexChange?: (index: number) => void
  /**
   * Set by the card that already renders the artifact title in its own header. The viewer then
   * repeats no title, and its technical block (outputs, sizes, pin, creation time) moves behind the
   * card's collapsed "Technische Details" chevron instead of sitting on the card face. A viewer
   * rendered without a card — the Page sections — leaves this unset and is unchanged.
   */
  titleInCard?: boolean
  /**
   * Extra technical lines a surface contributes to the card's details block (for example the
   * recording an audio presentation was built from). The card owns it: only the surface that knows
   * the fact may state it, and this viewer never derives one.
   */
  extraDetails?: ReactNode
}

/**
 * The renderable deck of a persisted revision source, or null when it is not one: the single
 * answer to "does this card get a Slides/Outline tab pair", derived from the same envelope check
 * and the same fail-closed slide projection the viewer itself uses.
 */
export function deckSlidesOf(
  source: Record<string, unknown> | undefined,
): PresentationPreviewSlide[] | null {
  if (source === undefined || source.schema !== 'presentation.v1') return null
  const selected = selectSource(source)
  if (selected.kind !== 'presentation') return null
  return presentationPreviewSlides(selected.spec)
}

export function ChartViewer({
  params,
  read,
  controls,
  deckTabs,
  deckActions,
  deckView,
  deckIndex,
  onDeckIndexChange,
  titleInCard = false,
  chartView,
  onChartViewChange,
  chartHeaderInCard = false,
  chartCardHeader,
  extraDetails,
}: ChartViewerProps) {
  const t = useTranslations('chat')
  const locale = useLocale()
  /* The display formatters take the narrowed UI locale, so an unexpected one falls back to the
     default rather than printing an unformatted instant. The raw `locale` string stays the input
     to the chart number-formatting test below, which only needs its `de` prefix. */
  const uiLocale = isUiLocale(locale) ? locale : DEFAULT_UI_LOCALE
  const hostRef = useRef<HTMLDivElement>(null)
  const tooltipId = useId()
  const tooltipGeneration = useRef(0)
  const [failure, setFailure] = useState<ViewerFailure | null>(null)
  const [rendering, setRendering] = useState(false)
  const [appearanceVersion, setAppearanceVersion] = useState(0)
  const [localChartTab, setLocalChartTab] = useState<'chart' | 'table'>('chart')
  const chartTab = chartView ?? localChartTab
  const setChartTab = onChartViewChange ?? setLocalChartTab
  const [shownData, setShownData] = useState(false)
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>(
    'idle',
  )
  const [exportOpen, setExportOpen] = useState(false)
  const [chartDetailsOpen, setChartDetailsOpen] = useState(false)
  const chartDetailsId = useId()

  /* A parent-provided read is the same persisted object; the query stays disabled so the
     revision is never fetched twice for one mounted viewer. */
  const fetched = useArtifactRevision(
    read === undefined ? params.revision_ref : null,
  )
  const revisionRead = read ?? fetched.data
  const chartSource = useMemo(
    () => (revisionRead ? readChartSource(revisionRead.source_json) : null),
    [revisionRead],
  )
  const selectedTable =
    shownData && chartSource?.shownTable
      ? chartSource.shownTable
      : chartSource?.table
  useEffect(() => {
    setCopyState('idle')
  }, [selectedTable])

  const policy = useMemo(() => {
    const storedSource = revisionRead?.source_json
    if (storedSource === undefined) return null
    const selected = selectSource(storedSource)
    if (selected.kind === 'invalid') {
      return {
        ok: false as const,
        code: 'SOURCE_INVALID',
        kind: selected.sourceKind,
      }
    }
    if (selected.kind === 'presentation') {
      const slides = presentationPreviewSlides(selected.spec)
      return slides === null
        ? { ok: false as const, code: 'SOURCE_INVALID', kind: selected.kind }
        : { ok: true as const, ...selected, slides }
    }
    if (
      selected.kind === 'diagram' ||
      selected.kind === 'page' ||
      selected.kind === 'document'
    ) {
      return { ok: true as const, ...selected }
    }
    try {
      chartPolicy(selected.source)
      return { ok: true as const, ...selected }
    } catch (error) {
      if (error instanceof ChartPolicyError) {
        return { ok: false as const, code: error.code, kind: 'chart' as const }
      }
      throw error
    }
  }, [revisionRead])

  const chartTitle = useMemo(
    () =>
      policy?.ok && policy.kind === 'chart'
        ? staticChartTitle(policy.source)
        : null,
    [policy],
  )

  useEffect(() => {
    if (!policy?.ok || policy.kind !== 'chart') return
    // Vega consumes resolved colors and pixel sizes rather than CSS variables. Re-read them when
    // the effective theme, custom palette or reader's text scale changes on the root element.
    const root = document.documentElement
    const observer = new MutationObserver((records) => {
      if (records.some(record => record.attributeName &&
        record.oldValue !== root.getAttribute(record.attributeName))) {
        setAppearanceVersion((version) => version + 1)
      }
    })
    observer.observe(root, {
      attributes: true,
      attributeOldValue: true,
      // Focus modality changes on every pointerdown. Replacing the SVG/tooltip during that
      // gesture can disrupt native touch activation; only actual appearance changes rebuild Vega.
      attributeFilter: ['class', 'style', 'data-theme', ...Object.values(ROOT_ATTRIBUTE)],
    })
    return () => observer.disconnect()
  }, [policy])

  useEffect(() => {
    if (
      !policy?.ok ||
      policy.kind === 'page' ||
      policy.kind === 'document' ||
      policy.kind === 'presentation'
    ) {
      return undefined
    }

    let cancelled = false
    let cleanup: (() => void) | undefined
    // Each effect owns its tooltip, including a late embed resolving after replacement.
    const tooltipElementId = `sara-chart-tooltip-${tooltipId}-${++tooltipGeneration.current}`

    const start = async (): Promise<void> => {
      const host = hostRef.current
      if (cancelled || host === null) return
      if (policy.kind === 'diagram') {
        // Lazy loading prevents chart-only sessions from paying for Mermaid's parser bundle.
        const mermaid = await loadMermaid()
        if (cancelled) return
        // Mermaid's public render API serializes its global state. Each attempt also needs its
        // own SVG/marker namespace, including concurrent viewers of the same persisted revision.
        const { svg } = await mermaid.render(
          `artifact-${params.revision_ref}-${++mermaidRenderSequence}`,
          policy.source,
          // Mermaid 13 no longer reads the page width: without these a Gantt chart is laid out for
          // 1200px and C4 boxes always sit four in a row, both unreadable on a phone. Below 390px
          // the Gantt date labels run into each other.
          {
            config: {
              gantt: { useWidth: Math.max(host.clientWidth, 390) },
              c4: { c4ShapeInRow: host.clientWidth < 480 ? 1 : 4 },
            },
          },
        )
        if (cancelled) return
        host.innerHTML = svg
        unwrapDiagramLinks(host)
        setRendering(false)
        cleanup = () => {
          host.replaceChildren()
        }
        return
      }

      const [vegaModule, embedModule] = await Promise.all([
        import('vega'),
        import('vega-embed'),
      ])
      if (cancelled) return

      const theme = readChartTheme(host)
      const accent = theme.series[0]
      const rootStyle = getComputedStyle(document.documentElement)
      const orderedSource = normalizeChartTemporalOrder(policy.source)
      const storedMark = orderedSource.mark
      // Single-series authored colors are presentation defaults. Data-driven encoding colors
      // retain their meaning; the persisted mark and revision source remain unchanged.
      let displaySource =
        typeof storedMark === 'object' &&
        storedMark !== null &&
        !Array.isArray(storedMark) &&
        Object.prototype.hasOwnProperty.call(storedMark, 'color')
          ? { ...orderedSource, mark: { ...storedMark, color: accent } }
          : orderedSource
      if (chartTitle) {
        displaySource = { ...displaySource }
        delete displaySource.title
      }
      const encoding = orderedSource.encoding as Record<string, unknown>
      // Lite normalizes a null tooltip encoding away. Preserve its explicit opt-out even
      // when an authored mark or the view default would otherwise enable tooltips.
      if (encoding.tooltip === null) {
        displaySource = {
          ...displaySource,
          mark:
            typeof displaySource.mark === 'object' &&
            displaySource.mark !== null
              ? { ...displaySource.mark, tooltip: false }
              : { type: displaySource.mark, tooltip: false },
        }
      }
      const x = encoding.x as Record<string, unknown> | undefined
      const data = orderedSource.data as { values?: Record<string, unknown>[] }
      const values =
        typeof x?.field === 'string'
          ? data.values?.map((row) => row[x.field as string])
          : []
      // A single calendar year's monthly categories need neither repeated years nor rotated text.
      // Keep multi-year or transformed domains intact: shortening those could merge their meaning.
      const monthLabels = chartMonthLabels(x, values ?? [], locale)
      if (monthLabels) {
        displaySource = {
          ...displaySource,
          encoding: {
            ...encoding,
            x: {
              ...x,
              axis: {
                ...(typeof x?.axis === 'object' ? x.axis : {}),
                labelExpr: `${JSON.stringify(monthLabels)}[toNumber(slice(toString(datum.value), 5, 7)) - 1]`,
                labelAngle: 0,
                labelOverlap: 'greedy',
              },
            },
          },
        }
      }

      const displayY = (displaySource.encoding as Record<string, unknown>).y as
        | Record<string, unknown> | undefined
      if (chartSource?.unit && displayY?.type === 'quantitative' &&
          displayY.axis !== null && displayY.axis !== false) {
        const axis = typeof displayY.axis === 'object' && displayY.axis !== null
          ? displayY.axis as Record<string, unknown> : {}
        const axisTitle = axis.title ?? displayY.title ?? displayY.field
        const unitSuffix = chartSource.unit === 'EUR' ? '€' : chartSource.unit
        const ticksCarryUnit = axis.labelExpr === undefined ||
          typeof axis.labelExpr === 'string' && axis.labelExpr.includes(unitSuffix)
        if (axisTitle === chartSource.unit && ticksCarryUnit) {
          displaySource = {
            ...displaySource,
            encoding: {
              ...displaySource.encoding as Record<string, unknown>,
              y: { ...displayY, axis: { ...axis, title: null } },
            },
          }
        }
      }

      // Set the view width before Lite compiles: otherwise an implicit categorical step-width
      // signal can override Embed's later view.width() and clip the plot to a few pixels.
      const hostWidth = host.clientWidth
      if (hostWidth > 0) displaySource = { ...displaySource, width: hostWidth }
      const mobileSource = chartSource
        ? mobileBarSpec(chartSource, hostWidth, locale, {
            series: theme.series,
            grid: theme.grid,
            text: theme.text,
            radius: theme.barCornerRadius,
            fontSize: theme.fontSizes.label,
            gap: Number.parseFloat(
              rootStyle.getPropertyValue('--sara-space-2'),
            ),
          })
        : null
      if (mobileSource) displaySource = mobileSource
      if (!mobileSource) {
        const displayEncoding = displaySource.encoding as Record<
          string,
          unknown
        >
        const categoryAxis = displayEncoding.x as
          | Record<string, unknown>
          | undefined
        if (
          categoryAxis &&
          categoryAxis.type !== 'quantitative' &&
          categoryAxis.axis !== null &&
          categoryAxis.axis !== false
        ) {
          displaySource = {
            ...displaySource,
            encoding: {
              ...displayEncoding,
              x: {
                ...categoryAxis,
                axis: {
                  ...(typeof categoryAxis.axis === 'object'
                    ? categoryAxis.axis
                    : {}),
                  labelOverlap: 'greedy',
                  labelBound: true,
                },
              },
            },
          }
        }
      }
      // Lite formats numeric tooltip cells before the HTML formatter receives them. Keep the
      // plotted numbers intact and give simple charts the shared full unit/locale display string.
      const valueEncoding = (encoding.y ?? encoding.theta) as
        | Record<string, unknown>
        | undefined
      const valueField = valueEncoding?.field
      const tooltipField = '__sara_chart_tooltip_value'
      const displayEncoding = displaySource.encoding as Record<string, unknown> | undefined
      if (
        !mobileSource && typeof chartSource?.intent?.x === 'string' &&
        Array.isArray(chartSource.intent.series) && chartSource.intent.series.length > 0 &&
        chartSource.intent.series.every(series => typeof series === 'string') &&
        typeof valueField === 'string' && valueEncoding?.type === 'quantitative' &&
        Array.isArray(displayEncoding?.tooltip) && data.values &&
        data.values.every(row => !Object.prototype.hasOwnProperty.call(row, tooltipField))
      ) {
        displaySource = {
          ...displaySource,
          data: { values: data.values.map(row => ({
            ...row,
            [tooltipField]: formatChartNumber(row[valueField], chartSource.unit, locale),
          })) },
          encoding: {
            ...displayEncoding,
            tooltip: displayEncoding.tooltip.map(field => {
              if (field === null || typeof field !== 'object' ||
                  field.field !== valueField || field.type !== 'quantitative') return field
              return { ...field, field: tooltipField, type: 'nominal' }
            }),
          },
        }
      }
      const seriesCount = Array.isArray(chartSource?.intent?.series)
        ? chartSource.intent.series.length
        : (() => {
            const seriesEncoding = encoding.color as
              | Record<string, unknown>
              | undefined
            return typeof seriesEncoding?.field === 'string'
              ? new Set(
                  data.values?.map(
                    (row) => row[seriesEncoding.field as string],
                  ),
                ).size
              : 1
          })()

      const result = await embedModule.default(
        host,
        asChartSpec(displaySource),
        {
          // Embed uses its bundled expression interpreter; no unsafe-eval is needed by the view.
          ast: true,
          renderer: 'svg',
          actions: false,
          hover: true,
          tooltip: {
            id: tooltipElementId,
            theme: 'sara-chart',
            disableDefaultStyle: true,
            // Every field is text, including "image": the stock formatter turns that key into
            // an img URL outside Vega's denied loader. Keep complete keys/values escaped instead.
            formatTooltip: (
              value: unknown,
              sanitize: (value: unknown) => string,
            ) => {
              if (typeof value !== 'object' || value === null)
                return sanitize(value)
              return `<table>${Object.entries(value)
                .map(
                  ([key, cell]) =>
                    `<tr><th>${sanitize(key)}</th><td>${sanitize(
                      typeof cell === 'object' && cell !== null
                        ? JSON.stringify(cell)
                        : cell,
                    )}</td></tr>`,
                )
                .join('')}</table>`
            },
          },
          // Keep the persisted source intact; these are view-only theme and layout settings.
          config: buildChartVegaConfig(theme, {
            locale,
            unit: chartSource?.unit,
            width: hostWidth,
            seriesCount,
          }),
          width: host.clientWidth || undefined,
          patch: (spec) => {
            const number = buildChartNumberLocale(locale)
            const currency: [string, string] = [number.currency[0], number.currency[1]]
            return {
              ...spec,
              autosize: {
                type: mobileSource ? 'pad' : 'fit-x',
                contains: 'padding',
                resize: true,
              },
              // Locale belongs to this view; do not mutate Vega's global number formatter.
              config: {
                ...spec.config,
                locale: {
                  ...spec.config?.locale,
                  number: { ...number, currency },
                },
              },
            }
          },
          loader: denyLoaderNetwork(vegaModule.loader()),
        },
      )
      if (cancelled) {
        result.view.finalize()
        document.getElementById(tooltipElementId)?.remove()
        return
      }

      // Vega SVG shows tooltips on pointermove. A tap forwards the same hit target and
      // coordinates through that existing handler, without introducing another tooltip renderer.
      let tapped: { target: Element; clientX: number; clientY: number } | undefined
      const showTap = () => {
        const tap = tapped
        requestAnimationFrame(() => {
          if (cancelled || tapped !== tap || !tap || !host.contains(tap.target))
            return
          tap.target.dispatchEvent(
            new PointerEvent('pointermove', {
              bubbles: true,
              clientX: tap.clientX,
              clientY: tap.clientY,
              pointerType: 'touch',
            }),
          )
        })
      }
      const onTap = (event: PointerEvent) => {
        if (event.pointerType !== 'touch' || !(event.target instanceof Element))
          return
        tapped = {
          target: event.target,
          clientX: event.clientX,
          clientY: event.clientY,
        }
        showTap()
      }
      const onMouseOut = (event: MouseEvent) => {
        // Touch's compatibility mouseout can arrive after the first frame and hide Vega's
        // tooltip. Reuse its handler after that actual dismissal, preserving the tapped mark.
        if (tapped?.target === event.target) showTap()
      }
      const onMouseMove = (event: PointerEvent) => {
        if (event.pointerType === 'mouse') tapped = undefined
      }
      const dismissTap = (event: PointerEvent) => {
        tapped = undefined
        if (event.target instanceof Node && !host.contains(event.target))
          document.getElementById(tooltipElementId)?.classList.remove('visible')
      }
      host.addEventListener('pointerup', onTap)
      host.addEventListener('mouseout', onMouseOut)
      host.addEventListener('pointermove', onMouseMove)
      document.addEventListener('pointerdown', dismissTap)
      let observedWidth = host.clientWidth
      let observer: ResizeObserver | undefined
      if (typeof ResizeObserver !== 'undefined') {
        observer = new ResizeObserver(() => {
          if (cancelled) return
          if (
            host.clientWidth > 0 &&
            Math.abs(host.clientWidth - observedWidth) > 0.5
          ) {
            observedWidth = host.clientWidth
            setAppearanceVersion((version) => version + 1)
            return
          }
          void result.view
            .resize()
            .runAsync()
            .catch(() => setFailure('resize'))
        })
        observer.observe(host)
      }

      cleanup = () => {
        tapped = undefined
        observer?.disconnect()
        host.removeEventListener('pointerup', onTap)
        host.removeEventListener('mouseout', onMouseOut)
        host.removeEventListener('pointermove', onMouseMove)
        document.removeEventListener('pointerdown', dismissTap)
        result.view.finalize()
        document.getElementById(tooltipElementId)?.remove()
      }
      await result.view.runAsync()
      if (!cancelled) setRendering(false)
    }

    setFailure(null)
    setRendering(true)
    void start().catch(() => {
      if (!cancelled) {
        setFailure('render')
        setRendering(false)
      }
    })
    return () => {
      cancelled = true
      cleanup?.()
    }
  }, [
    params.revision_ref,
    policy,
    chartTitle,
    chartSource,
    locale,
    appearanceVersion,
    tooltipId,
  ])
  const kind = policy?.kind ?? null
  const isDiagram = kind === 'diagram'
  const isPage = kind === 'page'
  const isDocument = kind === 'document'
  const isDeck = kind === 'presentation'
  const statusGroup = isDiagram
    ? 'diagram'
    : isDocument
      ? 'document'
      : isDeck
        ? 'deck'
        : 'chart'
  const description =
    policy?.ok &&
    policy.kind === 'chart' &&
    typeof policy.source.description === 'string'
      ? policy.source.description
      : (revisionRead?.instance.title ??
        t(
          isDiagram
            ? 'artifact.diagram.label'
            : isPage
              ? 'artifact.page.label'
              : isDocument
                ? 'artifact.document.label'
                : isDeck
                  ? 'artifact.deck.label'
                  : 'artifact.chart.label',
        ))

  if (revisionRead === undefined) {
    return (
      <>
        {chartCardHeader ? <div className={styles.chartFrame}>{chartCardHeader}</div> : null}
        {fetched.isError ? (
          <p className={styles.alert} role="alert">
            {t(`artifact.${statusGroup}.fetchFailed`)}
            <Button
              variant="neutral"
              size="xs"
              onClick={() => {
                void fetched.refetch()
              }}
            >
              {t('artifact.chart.retry')}
            </Button>
          </p>
        ) : (
          <ViewerLoading text={t(`artifact.${statusGroup}.loading`)} />
        )}
        {controls}
      </>
    )
  }

  if (policy && !policy.ok) {
    const blockedGroup =
      policy.kind === 'diagram'
        ? 'diagram'
        : policy.kind === 'document'
          ? 'document'
          : policy.kind === 'presentation'
            ? 'deck'
            : 'chart'
    return (
      <>
        {chartCardHeader ? <div className={styles.chartFrame}>{chartCardHeader}</div> : null}
        <p
          className={styles.alert}
          role="alert"
          data-chart-denied-code={policy.code}
        >
          {t(`artifact.${blockedGroup}.policyBlocked`)}
        </p>
        {controls}
      </>
    )
  }

  if (policy?.ok && policy.kind === 'page') {
    return (
      <>
        <div>
          <Button asChild variant="neutral" size="sm">
            <Link href={`/pages/${encodeURIComponent(params.revision_ref)}`}>
              {t('artifact.page.open')}
            </Link>
          </Button>
        </div>
        {controls}
      </>
    )
  }

  const downloadOutput = (slot: ArtifactOutputSlot) =>
    slot.output_ref === null
      ? Promise.reject(new Error('output not sealed'))
      : downloadArtifactOutput(slot.output_ref, slot.format)

  // The first content line shares the turn's avatar row, for every artifact kind.
  const title = chartSource?.intent
    ? {
        text: [revisionRead.instance.title],
        subtitle: chartSource.subtitle && chartSource.subtitle.trim() !== chartSource.unit?.trim()
          ? [chartSource.subtitle] : [],
      }
    : (chartTitle ?? { text: [revisionRead.instance.title], subtitle: [] })
  /* The card renders the artifact title ONCE, in its own header, so the viewer does not repeat it.
     A chart's own subtitle is a second fact and not a second title, so it is kept rather than
     dropped with the heading it used to sit under. */
  const header =
    titleInCard && title.subtitle.length === 0 ? null : (
      <header className={styles.header}>
        {titleInCard ? null : (
          <h3 className={styles.title}>
            {title.text.map((line, index) => (
              <span key={index}>{line}</span>
            ))}
          </h3>
        )}
        {title.subtitle.length > 0 ? (
          <p className={styles.subtitle}>
            {title.subtitle.map((line, index) => (
              <span key={index}>{line}</span>
            ))}
          </p>
        ) : null}
      </header>
    )

  /* Document and deck sources bypass both runtimes: their identity is the persisted title and
     the live receipt, and their bytes arrive only through sealed outputs. */
  if (policy?.ok && (isDocument || isDeck)) {
    return (
      <figure
        className={styles.figure}
        aria-label={description}
        data-artifact-revision={params.revision_ref}
        data-artifact-kind={isDeck ? 'presentation' : 'document'}
      >
        {header}
        {policy.kind === 'presentation' ? (
          <DeckPreview
            outlineOnly={revisionRead.revision?.output_capability?.reason === 'NATIVE_TEMPLATE_PPTX_ONLY' && !revisionRead.receipt.outputs.some(slot => slot.state === 'ready' && (slot.format === 'pdf' || slot.role?.startsWith('slide-page-')))}
            key={params.revision_ref}
            slides={policy.slides}
            outputs={revisionRead.receipt.outputs}
            revisionRef={params.revision_ref}
            view={deckView}
            index={deckIndex}
            onIndexChange={onDeckIndexChange}
            onDownload={downloadOutput}
            detailsTabs={deckTabs}
            extraActions={deckActions}
            detailsInitiallyOpen={!titleInCard}
            detailsContent={
              <>
                <ArtifactReceipt
                  read={revisionRead}
                  locale={uiLocale}
                  onDownload={undefined}
                />
                <RevisionFacts read={revisionRead} locale={uiLocale} />
                {extraDetails}
              </>
            }
          />
        ) : null}
        {isDocument ? (
          <TechnicalBlock
            inCard={titleInCard}
            read={revisionRead}
            locale={uiLocale}
            extraDetails={extraDetails}
          >
            <ArtifactReceipt
              read={revisionRead}
              locale={uiLocale}
              onDownload={downloadOutput}
              hideStateWords={titleInCard}
            />
          </TechnicalBlock>
        ) : null}
        {controls}
        {/* A deck downloads from its own action row, so its receipt stays the state and warning
            list: the same sealed output is never offered from two places. */}
      </figure>
    )
  }

  return (
    <figure
      className={styles.figure}
      aria-label={description}
      data-artifact-revision={params.revision_ref}
      data-artifact-kind={kind ?? 'chart'}
      data-chart-header-in-card={chartHeaderInCard || undefined}
    >
      <div className={isDiagram ? styles.diagramFrame : styles.chartFrame}>
        {chartCardHeader}
        {chartHeaderInCard && !isDiagram ? null : header}
        {!isDiagram && !chartHeaderInCard ? (
          <SegmentedControl
            className={styles.segments}
            semantics="tablist"
            size="compact"
            label={t('artifact.chart.viewLabel')}
            value={chartTab}
            options={(['chart', 'table'] as const).map((tab) => ({
              value: tab,
              label: t(`artifact.chart.${tab}Tab`),
            }))}
            onValueChange={(tab) => setChartTab(tab as 'chart' | 'table')}
          />
        ) : null}
        <div className={!isDiagram ? styles.chartStage : undefined}>
          {rendering && chartTab === 'chart' ? (
            <ViewerLoading
              text={t(
                isDiagram ? 'artifact.diagram.loading' : 'artifact.chart.loading',
              )}
            />
          ) : null}
          <div
            aria-hidden={!isDiagram && chartTab !== 'chart'}
            ref={hostRef}
            className={
              isDiagram
                ? `${styles.host} ${styles.diagramHost}`
                : `${styles.host} ${chartTab !== 'chart' ? styles.hiddenHost : ''}`
            }
          />
          {!isDiagram && selectedTable ? (
            <div
              aria-hidden={chartTab !== 'table'}
              className={chartTab !== 'table' ? styles.hiddenHost : undefined}
            >
              {chartSource?.shownTable ? (
                <SegmentedControl
                  className={styles.segments}
                  semantics="group"
                  size="compact"
                  label={t('artifact.chart.tableTab')}
                  value={shownData ? 'shown' : 'source'}
                  options={[
                    { value: 'source', label: t('artifact.chart.sourceData') },
                    { value: 'shown', label: t('artifact.chart.shownData') },
                  ]}
                  onValueChange={(value) => setShownData(value === 'shown')}
                />
              ) : null}
              <ChartDataTable
                table={selectedTable}
                title={revisionRead.instance.title}
              />
            </div>
          ) : null}
        </div>
      </div>
      {!isDiagram && selectedTable?.rows.length === 0 ? (
        <p className={styles.loading}>{t('artifact.chart.emptyData')}</p>
      ) : null}
      {failure ? (
        <p className={styles.alert} role="alert">
          {failure === 'render'
            ? t(
                isDiagram
                  ? 'artifact.diagram.renderFailed'
                  : 'artifact.chart.renderFailed',
              )
            : t('artifact.chart.resizeFailed')}
          <Button
            variant="neutral"
            size="xs"
            onClick={() => setAppearanceVersion((v) => v + 1)}
          >
            {t('artifact.chart.retry')}
          </Button>
        </p>
      ) : null}
      {!isDiagram && selectedTable ? (
        <>
          {chartSource?.sourceNote ? (
            <p className={styles.sourceNote}>{chartSource.sourceNote.replace(
              /\b(status\s*[:=]?\s+)(partially_paid|paid|unpaid|overdue|draft|sent|cancelled|canceled)(?![\w-])/giu,
              (_match, prefix: string, status: string) =>
                `${prefix}${t(`artifact.chart.sourceStatus.${status.toLowerCase()}`)}`,
            )}</p>
          ) : null}
          <footer className={styles.chartFooter}>
            <Button
              variant="neutral"
              size="sm"
              onClick={() => {
                void navigator.clipboard
                  .writeText(chartDataText(selectedTable, 'tsv'))
                  .then(
                    () => setCopyState('copied'),
                    () => setCopyState('failed'),
                  )
              }}
            >
              {t(
                `artifact.chart.${copyState === 'copied' ? 'copied' : copyState === 'failed' ? 'copyFailed' : 'copy'}`,
              )}
            </Button>
            {titleInCard ? (
              <Button
                variant="ghost"
                size="sm"
                aria-expanded={chartDetailsOpen}
                aria-controls={chartDetailsId}
                onClick={() => setChartDetailsOpen((v) => !v)}
              >
                {t('artifact.details.toggle')}
              </Button>
            ) : null}
            <Button
              variant="secondary"
              size="sm"
              aria-expanded={exportOpen}
              onClick={() => setExportOpen((v) => !v)}
            >
              {t('artifact.chart.exportOptions')}
            </Button>
          </footer>
          {exportOpen ? (
            <ChartExportPanel
              artifactId={revisionRead.receipt.artifact_ref}
              table={selectedTable}
              title={revisionRead.instance.title}
            />
          ) : null}
        </>
      ) : null}
      {controls}
      <TechnicalBlock
        inCard={titleInCard}
        disclosure={titleInCard && !isDiagram && selectedTable ? { id: chartDetailsId, open: chartDetailsOpen } : undefined}
        read={revisionRead}
        locale={uiLocale}
        extraDetails={extraDetails}
      >
        <ArtifactReceipt
          read={revisionRead}
          locale={uiLocale}
          onDownload={downloadOutput}
          hideReadyState={kind === 'chart' || isDiagram}
        />
      </TechnicalBlock>
    </figure>
  )
}
