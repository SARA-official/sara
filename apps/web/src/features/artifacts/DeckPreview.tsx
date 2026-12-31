'use client'

/**
 * The deck preview of one persisted presentation revision: the image-based slide stage, its
 * outline, the action row and the full-screen present mode.
 *
 * Split out of `ChartViewer.tsx` (which stays the source discriminator and policy owner) so the
 * deck surface has ONE pager: the image stage, the outline list and the present mode all read the
 * same selected index, and the card's Slides/Outline tabs drive it from above. Slide bytes come
 * only from the sealed per-page outputs Core registers as `slide-page-<nnn>`; there is no frame and
 * no second fetch path.
 */

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react'
import { useTranslations } from 'next-intl'

import {
  Button,
  ListRow,
  Popover,
  PopoverContent,
  PopoverTrigger,
  SaraIcon,
  Skeleton,
} from '@/design-system'
import { cn } from '@/lib/utils'

import { useCachedOutputBlob } from './data/artifact-outputs'
import { ARTIFACT_FORMAT_LABEL, type ArtifactOutputSlot } from './types'
import styles from './DeckPreview.module.css'
import viewerStyles from './ChartViewer.module.css'

export type PresentationPreviewSlide = {
  title: string
  body?: string
  bullets: string[]
  metrics?: { label: string; value: string }[]
  table?: { headers: string[]; rows: string[][] }
  /** The persisted speaker notes; the present mode shows them behind a toggle. */
  notes?: string
}

/** Project only persisted text into the preview; figure bytes are never fetched or rendered. */
export function presentationPreviewSlides(
  spec: Record<string, unknown>
): PresentationPreviewSlide[] | null {
  if (!Array.isArray(spec.slides)) return null
  const slides: PresentationPreviewSlide[] = []
  for (const value of spec.slides) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
    const slide = value as Record<string, unknown>
    // Every persisted text value must survive projection; never omit or filter damaged data.
    if (
      typeof slide.title !== 'string' ||
      (Object.prototype.hasOwnProperty.call(slide, 'body') && typeof slide.body !== 'string') ||
      (Object.prototype.hasOwnProperty.call(slide, 'notes') && typeof slide.notes !== 'string') ||
      (Object.prototype.hasOwnProperty.call(slide, 'bullets') &&
        (!Array.isArray(slide.bullets) ||
          !slide.bullets.every((bullet) => typeof bullet === 'string')))
    )
      return null
    if (slide.layout !== 'metrics' && Object.prototype.hasOwnProperty.call(slide, 'metrics'))
      return null
    if (slide.layout === 'metrics') {
      const { metrics } = slide
      // Preserve every pair or refuse the deck; Core owns authoring bounds.
      if (
        typeof slide.title !== 'string' ||
        slide.title.length === 0 ||
        !Array.isArray(metrics) ||
        metrics.length === 0 ||
        !metrics.every(
          (metric): metric is { label: string; value: string } =>
            typeof metric === 'object' &&
            metric !== null &&
            !Array.isArray(metric) &&
            typeof metric.label === 'string' &&
            metric.label.length > 0 &&
            typeof metric.value === 'string' &&
            metric.value.length > 0 &&
            Object.keys(metric).every((key) => key === 'label' || key === 'value')
        ) ||
        ['body', 'bullets', 'figure', 'figure_ref', 'headers', 'rows'].some((key) =>
          Object.prototype.hasOwnProperty.call(slide, key)
        )
      )
        return null
      slides.push({
        title: slide.title,
        bullets: [],
        metrics,
        ...(typeof slide.notes === 'string' ? { notes: slide.notes } : {}),
      })
      continue
    }
    if (slide.layout === 'table') {
      const { headers, rows } = slide
      // Core owns numeric bounds. Stored tables must still project completely or fail closed:
      // filtering a bad row or rendering only the title would misrepresent the persisted data.
      if (
        typeof slide.title !== 'string' ||
        slide.title.length === 0 ||
        !Array.isArray(headers) ||
        headers.length === 0 ||
        !headers.every(
          (header): header is string => typeof header === 'string' && header.length > 0
        ) ||
        !Array.isArray(rows) ||
        !rows.every(
          (row): row is string[] =>
            Array.isArray(row) &&
            row.length === headers.length &&
            row.every((cell) => typeof cell === 'string')
        ) ||
        ['body', 'bullets', 'figure', 'figure_ref'].some((key) =>
          Object.prototype.hasOwnProperty.call(slide, key)
        )
      ) {
        return null
      }
      slides.push({
        title: slide.title,
        bullets: [],
        table: { headers, rows },
        ...(typeof slide.notes === 'string' ? { notes: slide.notes } : {}),
      })
      continue
    }
    slides.push({
      title: slide.title,
      ...(typeof slide.body === 'string' ? { body: slide.body } : {}),
      bullets: Array.isArray(slide.bullets) ? slide.bullets : [],
      ...(typeof slide.notes === 'string' ? { notes: slide.notes } : {}),
    })
  }
  return slides
}

/** One rendered page image of a deck, addressed by Core's per-slot role: `slide-page-001` is
    page 1. The zero padding makes lexical role order the page order. */
const SLIDE_PAGE_ROLE = /^slide-page-(\d{3})$/u

/**
 * Whether a receipt slot is one of a rendered deck's page images. ONE answer to that question,
 * shared by the slide stage and the receipt list, so a viewer and its output list cannot disagree
 * about what a page raster is. A slot without a role is honestly not one.
 */
export function isSlidePageOutput(slot: ArtifactOutputSlot): boolean {
  return slot.role !== undefined && SLIDE_PAGE_ROLE.test(slot.role)
}

/** The sealed refs of every ready page image in this revision, by 1-based page number. */
export function slidePageOutputRefs(outputs: ArtifactOutputSlot[]): Map<number, string> {
  const pages = new Map<number, string>()
  for (const slot of outputs) {
    // Only a sealed, ready slot can be read; anything else is honestly no image for that page.
    if (slot.format !== 'png' || slot.state !== 'ready' || slot.output_ref === null) continue
    if (!isSlidePageOutput(slot)) continue
    const match = SLIDE_PAGE_ROLE.exec(slot.role ?? '')
    if (match === null) continue
    const page = Number(match[1])
    if (page >= 1 && !pages.has(page)) pages.set(page, slot.output_ref)
  }
  return pages
}

/** The two views the card's tab pair switches between. */
export type DeckView = 'slides' | 'outline'

export interface DeckOutlineRow {
  index: number
  title: string
  /** Short readable bullet list; the viewer shows at most two before an explicit remainder count. */
  bullets: string[]
  /** Non-bullet content the slide itself carries, when present. */
  sub: string | null
}

function outlineSub(slide: PresentationPreviewSlide): string | null {
  if (slide.metrics)
    return slide.metrics.map((metric) => `${metric.label}: ${metric.value}`).join(' · ')
  if (slide.table) return slide.table.headers.join(' · ')
  return slide.body ?? null
}

/** The outline tab's rows, in deck order; an outline row is a jump to its slide, never a copy. */
export function deckOutlineRows(slides: PresentationPreviewSlide[]): DeckOutlineRow[] {
  return slides.map((slide, index) => ({
    index,
    title: slide.title,
    bullets: slide.bullets,
    sub: outlineSub(slide),
  }))
}

/** The deck files a reader can download: sealed, ready slots of the two deck formats, in the
    dummy's order (PDF, then PPTX). Page images are not offered here — the stage shows them. */
export const DECK_DOWNLOAD_FORMATS = ['pdf', 'pptx'] as const

export function deckDownloadSlots(outputs: ArtifactOutputSlot[]): ArtifactOutputSlot[] {
  return DECK_DOWNLOAD_FORMATS.flatMap((format) =>
    outputs.filter(
      (slot) => slot.format === format && slot.state === 'ready' && slot.output_ref !== null
    )
  )
}

/** `<key>@<version>` — a revision's stored `template_pin`. Null when absent or unreadable, so the
    template line is simply not rendered rather than guessed at. */
export function parseTemplatePin(
  pin: string | null | undefined
): { key: string; version: number } | null {
  if (typeof pin !== 'string') return null
  const at = pin.lastIndexOf('@')
  if (at <= 0 || at === pin.length - 1) return null
  const version = Number(pin.slice(at + 1))
  if (!Number.isInteger(version) || version < 1) return null
  return { key: pin.slice(0, at), version }
}

/** The accessible text of exactly one slide: the fallback view behind the disclosure. */
function PresentationTextPreview({ slide }: { slide: PresentationPreviewSlide }) {
  const t = useTranslations('chat')
  return (
    <article className={styles.slide}>
      <h3 className={styles.slideTitle}>{slide.title}</h3>
      {slide.metrics ? (
        <dl className={styles.slideBody}>
          {slide.metrics.map((metric, index) => (
            <div key={index}>
              <dt>{metric.label}</dt>
              <dd className={styles.slideBody}>{metric.value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {slide.table ? (
        <div
          className={viewerStyles.tableScroll}
          role="region"
          aria-label={`${slide.title} — ${t('artifact.deck.textPreview')}`}
          tabIndex={0}
          data-presentation-table-scroll
        >
          <table className={styles.slideTable} aria-label={slide.title}>
            <thead>
              <tr>
                {slide.table.headers.map((header, index) => (
                  <th scope="col" key={index}>
                    {header}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {slide.table.rows.map((row, rowIndex) => (
                <tr key={rowIndex}>
                  {row.map((cell, columnIndex) => (
                    <td key={columnIndex}>{cell}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      {slide.body ? <p className={styles.slideBody}>{slide.body}</p> : null}
      {slide.bullets.length > 0 ? (
        <ul className={styles.bullets}>
          {slide.bullets.map((bullet, index) => (
            <li key={index}>{bullet}</li>
          ))}
        </ul>
      ) : null}
    </article>
  )
}

/** Idle time after which the present mode hides its control bar and the pointer. */
const PRESENT_CHROME_IDLE_MS = 2500

/** Swipe distance that counts as "next"/"previous" in the present mode. */
const SWIPE_THRESHOLD_PX = 40

export interface DeckPreviewProps {
  slides: PresentationPreviewSlide[]
  outlineOnly?: boolean
  outputs: ArtifactOutputSlot[]
  revisionRef: string
  /** Which tab the card shows; the card owns it so an outline row can switch back to the stage. */
  view?: DeckView
  /** The selected slide, owned by the card so the outline and the stage share one index. */
  index?: number
  onIndexChange?: (index: number) => void
  onDownload?: (slot: ArtifactOutputSlot) => Promise<void>
  detailsTabs?: ReactNode
  detailsContent?: ReactNode
  extraActions?: ReactNode
  detailsInitiallyOpen?: boolean
}

/**
 * The deck preview. The image stage and the text fallback read the SAME index, so there is exactly
 * one way to move through the deck. A revision without page images (every deck rendered before page
 * images existed) shows no frame at all and opens its text instead.
 */
export function DeckPreview({
  slides,
  outputs,
  revisionRef,
  view: requestedView = 'slides',
  outlineOnly = false,
  index = 0,
  onIndexChange,
  onDownload,
  detailsTabs,
  detailsContent,
  extraActions,
  detailsInitiallyOpen = false,
}: DeckPreviewProps) {
  const t = useTranslations('chat')
  const view = outlineOnly ? 'outline' : requestedView
  const pages = useMemo(() => slidePageOutputRefs(outputs), [outputs])
  const outline = useMemo(() => deckOutlineRows(slides), [slides])
  const downloads = useMemo(
    () =>
      deckDownloadSlots(outlineOnly ? outputs.filter((slot) => slot.format === 'pptx') : outputs),
    [outputs, outlineOnly]
  )
  const [selectedIndex, setSelectedIndex] = useState(index)
  const [displayedPage, setDisplayedPage] = useState<{
    outputRef: string
    index: number
    url: string
    revisionRef: string
  } | null>(null)
  const [failedPage, setFailedPage] = useState<{
    outputRef: string | null
    revisionRef: string
  } | null>(null)
  const [presenting, setPresenting] = useState(false)
  const [notesOpen, setNotesOpen] = useState(false)
  const [downloadFailed, setDownloadFailed] = useState(false)
  const presentButtonRef = useRef<HTMLButtonElement>(null)
  const presentRef = useRef<HTMLDivElement>(null)
  const [chromeVisible, setChromeVisible] = useState(true)
  const chromeTimer = useRef<number | null>(null)
  const barHovered = useRef(false)
  const filmstripRef = useRef<HTMLElement>(null)
  const lastIndex = Math.max(0, slides.length - 1)
  const currentIndex = Math.min(Math.max(0, selectedIndex), lastIndex)
  const slide = slides[currentIndex]
  const hasPageImages = pages.size > 0
  const currentPageRef = pages.get(currentIndex + 1) ?? null
  const [visiblePages, setVisiblePages] = useState<{ revisionRef: string; refs: string[] }>({
    revisionRef,
    refs: [],
  })
  const [failedThumbnails, setFailedThumbnails] = useState<Set<string>>(new Set())
  const preloadOutputRefs = useMemo(() => {
    const pageNumbers = [...pages.keys()].sort((left, right) => left - right)
    const selectedNumber = currentIndex + 1
    const selectedRefs =
      slides.length <= 40
        ? pageNumbers
        : pageNumbers.filter((number) => Math.abs(number - selectedNumber) <= 3)
    const selected = selectedRefs.flatMap((number) => {
      const ref = pages.get(number)
      return ref ? [ref] : []
    })
    return [
      ...new Set([
        ...selected,
        ...(visiblePages.revisionRef === revisionRef ? visiblePages.refs : []),
      ]),
    ]
  }, [currentIndex, pages, slides.length, visiblePages, revisionRef])
  // The selected output and the requested prefetch window share the canonical sealed-output cache.
  const pageImage = useCachedOutputBlob(
    slide === undefined ? null : currentPageRef,
    'png',
    revisionRef,
    preloadOutputRefs
  )
  const [detailsOpen, setDetailsOpen] = useState(detailsInitiallyOpen)
  const [downloadOpen, setDownloadOpen] = useState(false)
  const pointerStart = useRef<{ id: number; x: number; y: number } | null>(null)

  /* The card owns the index when it drives the tabs; the local state is the same value, kept so a
     viewer rendered without a card (the page sections) still pages on its own. */
  useEffect(() => {
    setSelectedIndex(index)
  }, [index])

  const select = (next: number) => {
    const clamped = Math.min(Math.max(0, next), lastIndex)
    setSelectedIndex(clamped)
    onIndexChange?.(clamped)
  }

  useEffect(() => {
    setSelectedIndex((current) => Math.min(current, Math.max(0, slides.length - 1)))
  }, [slides.length])

  useEffect(() => {
    const strip = filmstripRef.current
    const item = strip?.querySelector<HTMLElement>(`[data-slide-index="${currentIndex}"]`)
    if (!strip || !item) return
    const stripBounds = strip.getBoundingClientRect()
    const itemBounds = item.getBoundingClientRect()
    if (itemBounds.left < stripBounds.left) {
      strip.scrollLeft -= stripBounds.left - itemBounds.left
    } else if (itemBounds.right > stripBounds.right) {
      strip.scrollLeft += itemBounds.right - stripBounds.right
    }
  }, [currentIndex, revisionRef, view])

  // Scrolling the filmstrip makes each exposed page eligible for the same sealed-output cache.
  // Keep the existing stage prefetch window; no off-screen thumbnail is a second fetch owner.
  useEffect(() => {
    const strip = filmstripRef.current
    if (!strip || view !== 'slides') return undefined
    const updateVisible = () => {
      const bounds = strip.getBoundingClientRect()
      if (bounds.width === 0) return
      const refs = Array.from(strip.querySelectorAll<HTMLElement>('[data-slide-index]'))
        .filter((item) => {
          const itemBounds = item.getBoundingClientRect()
          return itemBounds.right > bounds.left && itemBounds.left < bounds.right
        })
        .flatMap((item) => {
          const ref = pages.get(Number(item.dataset.slideIndex) + 1)
          return ref ? [ref] : []
        })
      setVisiblePages((current) =>
        current.revisionRef === revisionRef && refs.join() === current.refs.join()
          ? current
          : { revisionRef, refs }
      )
    }
    updateVisible()
    strip.addEventListener('scroll', updateVisible, { passive: true })
    const observer =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(updateVisible)
    observer?.observe(strip)
    window.addEventListener('resize', updateVisible)
    return () => {
      strip.removeEventListener('scroll', updateVisible)
      observer?.disconnect()
      window.removeEventListener('resize', updateVisible)
    }
  }, [pages, revisionRef, view])

  useEffect(() => {
    if (pageImage.kind === 'unavailable' && pageImage.outputRef === currentPageRef) {
      setFailedPage({ outputRef: currentPageRef, revisionRef })
      return undefined
    }
    if (
      pageImage.kind !== 'ready' ||
      currentPageRef === null ||
      pageImage.outputRef !== currentPageRef
    ) {
      return undefined
    }

    let active = true
    const image = new Image()
    image.src = pageImage.url
    const decoded = typeof image.decode === 'function' ? image.decode() : Promise.resolve()
    void decoded
      .then(() => {
        if (!active) return
        setDisplayedPage({
          outputRef: currentPageRef,
          index: currentIndex,
          url: pageImage.url,
          revisionRef,
        })
        setFailedPage(null)
      })
      .catch(() => {
        if (active) setFailedPage({ outputRef: currentPageRef, revisionRef })
      })

    return () => {
      active = false
    }
  }, [currentIndex, currentPageRef, pageImage, revisionRef])

  const onPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0) return
    pointerStart.current = { id: event.pointerId, x: event.clientX, y: event.clientY }
  }
  const onPointerUp = (event: ReactPointerEvent<HTMLElement>) => {
    const start = pointerStart.current
    pointerStart.current = null
    if (start === null || start.id !== event.pointerId) return
    const deltaX = event.clientX - start.x
    const deltaY = event.clientY - start.y
    if (Math.abs(deltaX) < SWIPE_THRESHOLD_PX || Math.abs(deltaX) <= Math.abs(deltaY)) return
    select(deltaX < 0 ? currentIndex + 1 : currentIndex - 1)
  }

  // Leaving the present mode returns focus to the button that opened it.
  useEffect(() => {
    if (!presenting) return undefined
    presentRef.current?.focus()
    return () => presentButtonRef.current?.focus()
  }, [presenting])

  /* The present mode fills the screen: real fullscreen while it is open, and the control bar
     floats over the slide, shown on pointer movement, tap or Tab and hidden again (with the
     pointer) after a short idle time unless the pointer rests on it or the notes are open. */
  const showChrome = () => {
    setChromeVisible(true)
    if (chromeTimer.current !== null) window.clearTimeout(chromeTimer.current)
    chromeTimer.current = window.setTimeout(() => {
      chromeTimer.current = null
      if (!barHovered.current) setChromeVisible(false)
    }, PRESENT_CHROME_IDLE_MS)
  }

  useEffect(() => {
    if (!presenting) return undefined
    showChrome()
    const onFullscreenChange = () => {
      // Leaving fullscreen with the browser's own Escape also leaves the present mode.
      if (!document.fullscreenElement) setPresenting(false)
    }
    document.addEventListener('fullscreenchange', onFullscreenChange)
    return () => {
      document.removeEventListener('fullscreenchange', onFullscreenChange)
      if (chromeTimer.current !== null) window.clearTimeout(chromeTimer.current)
      chromeTimer.current = null
      barHovered.current = false
      if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined)
    }
    // showChrome only touches refs and a state setter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [presenting])

  useEffect(() => {
    if (!presenting || !slide) return undefined
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Tab') showChrome()
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return
      switch (event.key) {
        case 'Escape':
          event.preventDefault()
          setPresenting(false)
          return
        case 'ArrowLeft':
        case 'PageUp':
          event.preventDefault()
          select(currentIndex - 1)
          return
        case 'ArrowRight':
        case 'PageDown':
        case ' ':
          event.preventDefault()
          select(currentIndex + 1)
          return
        case 'Home':
          event.preventDefault()
          select(0)
          return
        case 'End':
          event.preventDefault()
          select(lastIndex)
          return
        default:
          return
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
    // `select` closes over the current index; re-binding per slide keeps the step honest.
  }, [presenting, slide, currentIndex, lastIndex])

  const pager = (
    <div className={styles.slideNavigation}>
      <Button
        variant="ghost"
        size="sm"
        iconOnly
        icon="navigation.chevronLeft"
        aria-label={t('artifact.deck.previousSlide')}
        disabled={currentIndex === 0}
        onClick={() => select(currentIndex - 1)}
      />
      <p className={styles.slideStatus} role="status" aria-live="polite" aria-atomic="true">
        {t('artifact.deck.slideStatus', { current: currentIndex + 1, total: slides.length })}
      </p>
      <Button
        variant="ghost"
        size="sm"
        iconOnly
        icon="navigation.chevronRight"
        aria-label={t('artifact.deck.nextSlide')}
        disabled={currentIndex === lastIndex}
        onClick={() => select(currentIndex + 1)}
      />
    </div>
  )

  const currentPageUnavailable =
    currentPageRef === null ||
    (failedPage?.revisionRef === revisionRef && failedPage.outputRef === currentPageRef)

  const stageImage = (
    /* The box keeps its reserved 16/9 size while loading, ready and failed, so a slow or missing
       page image never reflows the disclosure below it. */
    <div
      className={styles.slideCard}
      data-slide-image-state={
        currentPageUnavailable
          ? 'unavailable'
          : displayedPage?.revisionRef === revisionRef && displayedPage.outputRef === currentPageRef
            ? 'ready'
            : displayedPage?.revisionRef === revisionRef
              ? 'transitioning'
              : 'loading'
      }
    >
      {displayedPage?.revisionRef === revisionRef ? (
        <>
          <img
            className={styles.slideImage}
            src={displayedPage.url}
            alt={slides[displayedPage.index]?.title ?? ''}
          />
          {currentPageUnavailable ? (
            <p className={styles.slideImageFailure} role="status" aria-live="polite">
              {t('artifact.deck.pageImageUnavailable')}
            </p>
          ) : displayedPage.outputRef !== currentPageRef ? (
            <span className={styles.slideImageTransition} aria-hidden="true" />
          ) : null}
        </>
      ) : currentPageUnavailable ? (
        <p className={styles.slideImageNotice} role="status" aria-live="polite">
          {t('artifact.deck.pageImageUnavailable')}
        </p>
      ) : (
        <>
          <p className="sr-only" role="status" aria-live="polite">
            {t('artifact.deck.pageImageLoading')}
          </p>
          <Skeleton className={styles.slideImageLoading} />
        </>
      )}
    </div>
  )

  return (
    <>
      {detailsTabs}
      {slide === undefined ? (
        <section className={styles.preview} aria-label={t('artifact.deck.textPreview')}>
          <p className={styles.slideStatus} role="status">
            {t('artifact.deck.emptyPreview')}
          </p>
        </section>
      ) : outlineOnly ? (
        <ol className={styles.outline} aria-label={t('artifact.deck.outlineList')}>
          {slides.map((item, slideIndex) => (
            <li key={slideIndex}>
              <div className={styles.outlineRow}>
                <span className={styles.outlineNumber}>{slideIndex + 1}</span>
                <div className={styles.outlineText}>
                  <strong className={styles.outlineTitle}>{item.title}</strong>
                  {item.body ? <p className={styles.outlineBody}>{item.body}</p> : null}
                  {item.bullets.length > 0 ? (
                    <ul className={styles.outlineBullets}>
                      {item.bullets.map((bullet, index) => (
                        <li key={index}>{bullet}</li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              </div>
            </li>
          ))}
        </ol>
      ) : view === 'outline' ? (
        <ol className={styles.outline} aria-label={t('artifact.deck.outlineList')}>
          {outline.map((row) => (
            <li key={row.index}>
              {/* The outline is the whole text of the deck: the clamped title and preview slots of the
                  row would cut it, so every line is free content. */}
              <ListRow
                selected={row.index === currentIndex}
                leading={<span className={styles.outlineNumber}>{row.index + 1}</span>}
                meta={
                  row.bullets.length > 2
                    ? t('artifact.deck.moreBullets', { count: row.bullets.length - 2 })
                    : undefined
                }
                onClick={() => select(row.index)}
              >
                <span className={styles.outlineTitle}>{row.title}</span>
                {row.bullets.length > 0 ? (
                  <ul className={styles.outlineBullets}>
                    {row.bullets.slice(0, 2).map((bullet, index) => (
                      <li key={index}>{bullet}</li>
                    ))}
                  </ul>
                ) : row.sub === null ? null : (
                  <span className={styles.outlineSub}>{row.sub}</span>
                )}
              </ListRow>
            </li>
          ))}
        </ol>
      ) : (
        <section
          className={styles.preview}
          aria-label={t('artifact.deck.textPreview')}
          tabIndex={0}
          onKeyDown={(event) => {
            if (
              event.defaultPrevented ||
              event.nativeEvent.isComposing ||
              event.altKey ||
              event.ctrlKey ||
              event.metaKey ||
              event.shiftKey ||
              (event.target instanceof Element &&
                event.target.closest(
                  'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [data-presentation-table-scroll]'
                ))
            ) {
              return
            }
            switch (event.key) {
              case 'ArrowLeft':
                select(currentIndex - 1)
                break
              case 'ArrowRight':
                select(currentIndex + 1)
                break
              case 'Home':
                select(0)
                break
              case 'End':
                select(lastIndex)
                break
              default:
                return
            }
            event.preventDefault()
            event.stopPropagation()
          }}
        >
          {hasPageImages ? (
            <div
              className={styles.stage}
              onPointerDown={onPointerDown}
              onPointerUp={onPointerUp}
              onPointerCancel={() => {
                pointerStart.current = null
              }}
            >
              {stageImage}
            </div>
          ) : null}
          {pager}
        </section>
      )}

      {view === 'slides' && slides.length > 0 ? (
        <nav
          ref={filmstripRef}
          className={styles.filmstrip}
          aria-label={t('artifact.deck.slideOverview')}
          data-slide-filmstrip
        >
          {slides.map((item, slideIndex) => {
            const outputRef = pages.get(slideIndex + 1)
            const thumbnail = outputRef ? pageImage.cachedOutputs.get(outputRef) : undefined
            const slot = outputs.find(
              (candidate) =>
                candidate.format === 'png' &&
                candidate.role === `slide-page-${String(slideIndex + 1).padStart(3, '0')}`
            )
            const pending =
              slot?.state === 'queued' ||
              slot?.state === 'rendering' ||
              slot?.state === 'validating'
            const failureKey = `${revisionRef}:${outputRef}:${thumbnail?.kind === 'ready' ? thumbnail.url : ''}`
            const unavailable =
              (!outputRef && !pending) ||
              thumbnail?.kind === 'unavailable' ||
              failedThumbnails.has(failureKey)
            return (
              <button
                key={`${revisionRef}:${slideIndex}`}
                type="button"
                className={styles.filmstripItem}
                aria-label={t('artifact.deck.slideOverviewItem', {
                  current: slideIndex + 1,
                  title: item.title,
                })}
                title={item.title}
                aria-current={slideIndex === currentIndex ? 'true' : undefined}
                data-slide-index={slideIndex}
                onClick={() => select(slideIndex)}
              >
                <span className={styles.filmstripTile} data-selected={slideIndex === currentIndex}>
                  {thumbnail?.kind === 'ready' && !unavailable ? (
                    <img
                      className={styles.filmstripImage}
                      src={thumbnail.url}
                      alt=""
                      decoding="async"
                      onError={() =>
                        setFailedThumbnails((current) => new Set(current).add(failureKey))
                      }
                    />
                  ) : (
                    <span className={styles.filmstripNotice}>
                      <span className="sr-only">
                        {t(
                          unavailable
                            ? 'artifact.deck.pageImageUnavailable'
                            : 'artifact.deck.pageImageLoading'
                        )}
                      </span>
                      {unavailable ? (
                        <SaraIcon name="status.fileWarning" size="md" decorative />
                      ) : (
                        <Skeleton className={styles.slideImageLoading} />
                      )}
                    </span>
                  )}
                </span>
                <span
                  className={styles.filmstripNumber}
                  data-selected={slideIndex === currentIndex}
                  aria-hidden="true"
                >
                  {slideIndex + 1}
                </span>
              </button>
            )
          })}
        </nav>
      ) : null}

      {/* The action row is the deck's only download path, so it stays for a revision without page
          images; only "Präsentieren" needs an image to show. */}
      {(view === 'slides' || outlineOnly) &&
      (hasPageImages || downloads.length > 0 || extraActions) ? (
        <div className={styles.actions}>
          {hasPageImages && !outlineOnly ? (
            <Button
              ref={presentButtonRef}
              compactPadding
              leadingIcon="action.present"
              aria-haspopup="dialog"
              aria-expanded={presenting}
              onClick={() => {
                setNotesOpen(false)
                setPresenting(true)
                // Requested inside the click so the browser grants it; without support the overlay
                // still fills the window.
                void document.documentElement.requestFullscreen?.().catch(() => undefined)
              }}
            >
              {t('artifact.deck.present')}
            </Button>
          ) : null}
          {onDownload && downloads.length > 0 ? (
            <Popover open={downloadOpen} onOpenChange={setDownloadOpen}>
              <PopoverTrigger asChild>
                <Button
                  variant="neutral"
                  compactPadding
                  leadingIcon="action.download"
                  trailingIcon="action.expand"
                >
                  {t('artifact.download.menu')}
                </Button>
              </PopoverTrigger>
              <PopoverContent align="start" sideOffset={4} width="2xs" inset="compact">
                {downloads.map((slot) => (
                  <Button
                    key={slot.format}
                    variant="ghost"
                    size="sm"
                    align="start"
                    onClick={() => {
                      setDownloadOpen(false)
                      setDownloadFailed(false)
                      void onDownload(slot).catch(() => setDownloadFailed(true))
                    }}
                  >
                    {t('artifact.download.action', { format: ARTIFACT_FORMAT_LABEL[slot.format] })}
                  </Button>
                ))}
              </PopoverContent>
            </Popover>
          ) : null}
          {extraActions}
          {downloadFailed ? (
            <p className={styles.alert} role="alert">
              {t('artifact.download.failed')}
            </p>
          ) : null}
        </div>
      ) : null}

      <details
        className={styles.detailsDisclosure}
        data-artifact-technical=""
        open={detailsOpen}
        onToggle={(event) => setDetailsOpen(event.currentTarget.open)}
      >
        <summary className={styles.detailsSummary}>
          {t('artifact.details.toggle')}
          <SaraIcon
            name="action.expand"
            size="xs"
            decorative
            className={detailsOpen ? styles.detailsChevronOpen : undefined}
          />
        </summary>
        <div className={styles.detailsBody}>
          {slide !== undefined ? (
            <div className={styles.textPreview}>
              <h3>{t('artifact.deck.textPreview')}</h3>
              <PresentationTextPreview slide={slide} />
            </div>
          ) : null}
          {detailsContent}
        </div>
      </details>

      {!outlineOnly && presenting && slide !== undefined ? (
        <div
          ref={presentRef}
          // The stage behind a slide is dark in both themes: `dark` re-points every token in here.
          className={cn('dark', styles.presentOverlay)}
          role="dialog"
          aria-modal="true"
          aria-label={t('artifact.deck.presentTitle')}
          tabIndex={-1}
          data-present-notes={notesOpen ? 'open' : 'closed'}
          data-present-chrome={chromeVisible || notesOpen ? 'visible' : 'hidden'}
          onPointerMove={showChrome}
          onPointerDown={showChrome}
        >
          <div
            className={styles.presentStage}
            onPointerDown={onPointerDown}
            onPointerUp={onPointerUp}
            onPointerCancel={() => {
              pointerStart.current = null
            }}
          >
            {stageImage}
          </div>
          <div
            className={styles.presentBar}
            onPointerEnter={() => {
              barHovered.current = true
              setChromeVisible(true)
            }}
            onPointerLeave={() => {
              barHovered.current = false
              showChrome()
            }}
            onFocus={() => setChromeVisible(true)}
          >
            <Button
              variant="ghost"
              size="sm"
              leadingIcon="navigation.chevronLeft"
              aria-label={t('artifact.deck.previousSlide')}
              disabled={currentIndex === 0}
              onClick={() => select(currentIndex - 1)}
            >
              {t('artifact.deck.previous')}
            </Button>
            <p className={styles.presentCounter} aria-live="polite" aria-atomic="true">
              {t('artifact.deck.slideStatus', { current: currentIndex + 1, total: slides.length })}
            </p>
            <Button
              variant="ghost"
              size="sm"
              trailingIcon="navigation.chevronRight"
              aria-label={t('artifact.deck.nextSlide')}
              disabled={currentIndex === lastIndex}
              onClick={() => select(currentIndex + 1)}
            >
              {t('artifact.deck.next')}
            </Button>
            {slide.notes ? (
              <Button
                variant="ghost"
                size="sm"
                leadingIcon="entity.note"
                aria-expanded={notesOpen}
                onClick={() => setNotesOpen((open) => !open)}
              >
                {t('artifact.deck.notes')}
              </Button>
            ) : null}
            <Button
              variant="ghost"
              size="sm"
              leadingIcon="action.close"
              onClick={() => setPresenting(false)}
            >
              {t('artifact.deck.exitPresent')}
            </Button>
          </div>
          {notesOpen && slide.notes ? <p className={styles.presentNotes}>{slide.notes}</p> : null}
        </div>
      ) : null}
    </>
  )
}
