import type { Page } from '@playwright/test'

import { LAYOUT_SECTION_NAMES, NAVIGATION_PREVIEW_NAMES, VISUAL_PREVIEW_ROOT } from '../matrix'
import { advanceVisualReadiness } from './readiness'

export const VISUAL_CAPTURE_MAX_HEIGHT = 25_600
export const VISUAL_CAPTURE_MAX_TAIL = 192
export const VISUAL_CAPTURE_MIN_PAINTED_COVERAGE = 0.75
export const VISUAL_CAPTURE_MAX_INLINE_DRIFT = 1

const CAPTURE_STYLE = `
  html[data-sara-visual-catalogue-capture],
  html[data-sara-visual-catalogue-capture] body {
    height: auto !important;
    min-height: 100% !important;
    overflow: visible !important;
  }

  [data-sara-visual-capture-shell] {
    position: relative !important;
    height: auto !important;
    min-height: 100vh !important;
    overflow: visible !important;
    align-items: stretch !important;
  }

  [data-sara-visual-capture-owner] {
    height: auto !important;
    min-height: 100vh !important;
    overflow: visible !important;
  }

  [data-sara-visual-capture-navigation] {
    position: static !important;
    height: auto !important;
    min-height: 100vh !important;
    align-self: stretch !important;
  }

  [data-sara-visual-capture-mobile-footer] {
    position: absolute !important;
    inset-block-start: auto !important;
    inset-block-end: 0 !important;
  }

  [data-sara-visual-capture-toast] {
    position: absolute !important;
  }
`

interface CapturePreparation {
  inlineSizeDrift: number
  viewportHeight: number
  viewportWidth: number
}

export interface VisualCatalogueCaptureMetrics extends CapturePreparation {
  documentHeight: number
  imageHeight: number
  imageWidth: number
  paintedCoverage: number
  tailPixels: number
}

export interface VisualCatalogueCapture {
  buffer: Buffer
  metrics: VisualCatalogueCaptureMetrics
}

interface RegionMeasurement {
  bottom: number
  height: number
  left: number
  right: number
  top: number
  width: number
}

function readPngSize(buffer: Buffer) {
  const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  if (buffer.length < 24 || !buffer.subarray(0, 8).equals(pngSignature)) {
    throw new Error('Visual catalogue capture did not produce a PNG buffer.')
  }
  return { height: buffer.readUInt32BE(20), width: buffer.readUInt32BE(16) }
}

export async function prepareVisualCatalogueCapture(page: Page): Promise<CapturePreparation> {
  const viewport = page.viewportSize()
  if (!viewport) throw new Error('Visual catalogue capture requires a fixed viewport.')

  const initialWidths = await page.locator(VISUAL_PREVIEW_ROOT).evaluate((preview) => {
    const regions = [
      preview,
      ...preview.querySelectorAll<HTMLElement>(
        ':scope > header, :scope > aside, section[aria-labelledby^="tokens-"], [data-preview-section], [data-navigation-section], [data-layout-section]'
      ),
    ]
    return regions.map((region) => region.getBoundingClientRect().width)
  })

  await page.locator(VISUAL_PREVIEW_ROOT).evaluate((preview) => {
    const isVerticalScrollOwner = (element: HTMLElement) => {
      const overflow = getComputedStyle(element).overflowY
      return (
        /^(?:auto|scroll|overlay)$/u.test(overflow) && element.scrollHeight > element.clientHeight
      )
    }

    let routeOwner: HTMLElement | null = preview.parentElement
    while (routeOwner && !isVerticalScrollOwner(routeOwner)) routeOwner = routeOwner.parentElement
    if (!routeOwner || preview.contains(routeOwner)) {
      throw new Error('Visual catalogue route scroll owner was not found outside the preview.')
    }

    const shell = routeOwner.parentElement
    if (!shell) throw new Error('Visual catalogue AppShell container was not found.')

    document.documentElement.dataset.saraVisualCatalogueCapture = ''
    shell.dataset.saraVisualCaptureShell = ''
    routeOwner.dataset.saraVisualCaptureOwner = ''

    const navigation = shell.querySelector<HTMLElement>('.blue-main-sidebar')
    if (navigation) navigation.dataset.saraVisualCaptureNavigation = ''

    const mobileFooters = [...shell.querySelectorAll<HTMLElement>('nav')].filter((element) => {
      const rect = element.getBoundingClientRect()
      return (
        !preview.contains(element) &&
        getComputedStyle(element).position === 'fixed' &&
        rect.width > 0 &&
        rect.height > 0
      )
    })
    if (mobileFooters.length > 1) {
      throw new Error('Visual catalogue found multiple visible fixed mobile navigation elements.')
    }
    if (mobileFooters[0]) mobileFooters[0].dataset.saraVisualCaptureMobileFooter = ''

    const toastViewport = document.querySelector<HTMLElement>('[data-radix-toast-viewport]')
    if (toastViewport) toastViewport.dataset.saraVisualCaptureToast = ''

    window.scrollTo(0, 0)
    for (const element of [
      document.documentElement,
      document.body,
      ...document.querySelectorAll<HTMLElement>('*'),
    ]) {
      const style = getComputedStyle(element)
      const scrollable = /(?:auto|scroll|overlay)/u.test(`${style.overflowX} ${style.overflowY}`)
      if (scrollable || element.scrollTop !== 0 || element.scrollLeft !== 0) {
        element.scrollTop = 0
        element.scrollLeft = 0
      }
    }
  })

  await page.addStyleTag({ content: CAPTURE_STYLE })
  await advanceVisualReadiness(page)

  const prepared = await page.locator(VISUAL_PREVIEW_ROOT).evaluate((preview, beforeWidths) => {
    const regions = [
      preview,
      ...preview.querySelectorAll<HTMLElement>(
        ':scope > header, :scope > aside, section[aria-labelledby^="tokens-"], [data-preview-section], [data-navigation-section], [data-layout-section]'
      ),
    ]
    const afterWidths = regions.map((region) => region.getBoundingClientRect().width)
    const inlineSizeDrift = Math.max(
      ...afterWidths.map((width, index) => Math.abs(width - (beforeWidths[index] ?? width)))
    )

    window.scrollTo(0, 0)
    const nonZeroScrollers: string[] = []
    for (const element of [
      document.documentElement,
      document.body,
      ...document.querySelectorAll<HTMLElement>('*'),
    ]) {
      const style = getComputedStyle(element)
      const scrollable = /(?:auto|scroll|overlay)/u.test(`${style.overflowX} ${style.overflowY}`)
      if (scrollable || element.scrollTop !== 0 || element.scrollLeft !== 0) {
        element.scrollTop = 0
        element.scrollLeft = 0
        if (element.scrollTop !== 0 || element.scrollLeft !== 0) {
          nonZeroScrollers.push(element.dataset.saraScrollOwner ?? element.tagName)
        }
      }
    }
    if (window.scrollX !== 0 || window.scrollY !== 0 || nonZeroScrollers.length > 0) {
      throw new Error(`Visual catalogue scroll reset failed: ${nonZeroScrollers.join(', ')}`)
    }

    return { inlineSizeDrift }
  }, initialWidths)

  if (prepared.inlineSizeDrift > VISUAL_CAPTURE_MAX_INLINE_DRIFT) {
    throw new Error(
      `Visual catalogue capture changed an inline size by ${prepared.inlineSizeDrift}px.`
    )
  }

  return {
    inlineSizeDrift: prepared.inlineSizeDrift,
    viewportHeight: viewport.height,
    viewportWidth: viewport.width,
  }
}

async function measureCatalogueCoverage(page: Page) {
  return page.locator(VISUAL_PREVIEW_ROOT).evaluate(
    (preview, expectedSectionNames) => {
      const rectangle = (element: Element): RegionMeasurement => {
        const rect = element.getBoundingClientRect()
        return {
          bottom: rect.bottom + window.scrollY,
          height: rect.height,
          left: rect.left + window.scrollX,
          right: rect.right + window.scrollX,
          top: rect.top + window.scrollY,
          width: rect.width,
        }
      }
      const hero = preview.querySelector(':scope > header')
      const controls = preview.querySelector(':scope > aside')
      const tokens = [...preview.querySelectorAll('section[aria-labelledby^="tokens-"]')]
      const primitives = [...preview.querySelectorAll('[data-preview-section]')]
      const navigation = [...preview.querySelectorAll('[data-navigation-section]')]
      const layouts = [...preview.querySelectorAll('[data-layout-section]')]
      if (!hero || !controls) throw new Error('Visual catalogue hero or controls are missing.')
      if (
        tokens.length !== 7 ||
        primitives.length !== 30 ||
        navigation.length !== 4 ||
        layouts.length !== 5
      ) {
        throw new Error(
          `Visual catalogue inventory mismatch: ${tokens.length} tokens, ${primitives.length} primitives, ${navigation.length} navigation previews, ${layouts.length} layouts.`
        )
      }

      const navigationNames = navigation.map((section) =>
        section.getAttribute('data-navigation-section')
      )
      const layoutNames = layouts.map((layout) => layout.getAttribute('data-layout-section'))
      if (navigationNames.join('|') !== expectedSectionNames.navigation.join('|')) {
        throw new Error(
          `Visual catalogue navigation order mismatch: ${navigationNames.join(', ')}.`
        )
      }
      if (layoutNames.join('|') !== expectedSectionNames.layouts.join('|')) {
        throw new Error(`Visual catalogue layout order mismatch: ${layoutNames.join(', ')}.`)
      }

      const previewRect = rectangle(preview)
      const measuredRegions = [
        hero,
        controls,
        ...tokens,
        ...primitives,
        ...navigation,
        ...layouts,
      ].map(rectangle)
      for (const region of measuredRegions) {
        if (region.width <= 0 || region.height <= 0) {
          throw new Error('Visual catalogue contains an empty capture region.')
        }
        if (
          region.left < previewRect.left - 1 ||
          region.right > previewRect.right + 1 ||
          region.top < previewRect.top - 1 ||
          region.bottom > previewRect.bottom + 1
        ) {
          throw new Error('Visual catalogue contains a region outside the expanded preview.')
        }
      }

      const orderedAnchors = [
        rectangle(hero).top,
        rectangle(controls).top,
        rectangle(tokens[0]).top,
        rectangle(tokens.at(-1) as Element).bottom,
        rectangle(primitives[0]).top,
        rectangle(primitives.at(-1) as Element).bottom,
        rectangle(navigation[0]).top,
        rectangle(navigation.at(-1) as Element).bottom,
        rectangle(layouts[0]).top,
        rectangle(layouts.at(-1) as Element).bottom,
      ]
      if (orderedAnchors.some((value, index) => index > 0 && value < orderedAnchors[index - 1])) {
        throw new Error('Visual catalogue landmarks are not in document order.')
      }

      const lastLayoutBottom = rectangle(layouts.at(-1) as Element).bottom
      const documentHeight = Math.max(
        document.documentElement.scrollHeight,
        document.body.scrollHeight,
        Math.ceil(previewRect.bottom)
      )
      return {
        documentHeight,
        lastLayoutBottom,
        paintedCoverage: (lastLayoutBottom - rectangle(hero).top) / documentHeight,
        tailPixels: documentHeight - lastLayoutBottom,
      }
    },
    {
      layouts: [...LAYOUT_SECTION_NAMES],
      navigation: [...NAVIGATION_PREVIEW_NAMES],
    }
  )
}

export async function capturePreparedVisualCatalogue(
  page: Page,
  preparation: CapturePreparation
): Promise<VisualCatalogueCapture> {
  const coverage = await measureCatalogueCoverage(page)
  if (coverage.documentHeight > VISUAL_CAPTURE_MAX_HEIGHT) {
    throw new Error(
      `Visual catalogue height ${coverage.documentHeight}px exceeds ${VISUAL_CAPTURE_MAX_HEIGHT}px.`
    )
  }
  if (coverage.tailPixels > VISUAL_CAPTURE_MAX_TAIL) {
    throw new Error(
      `Visual catalogue has ${coverage.tailPixels}px after its final painted layout region.`
    )
  }
  if (coverage.paintedCoverage < VISUAL_CAPTURE_MIN_PAINTED_COVERAGE) {
    throw new Error(
      `Visual catalogue painted coverage ${coverage.paintedCoverage} is below ${VISUAL_CAPTURE_MIN_PAINTED_COVERAGE}.`
    )
  }

  const buffer = await page.screenshot({
    animations: 'disabled',
    caret: 'hide',
    fullPage: true,
    scale: 'css',
  })
  const image = readPngSize(buffer)
  if (image.width !== preparation.viewportWidth) {
    throw new Error(
      `Visual catalogue PNG width ${image.width}px does not match viewport ${preparation.viewportWidth}px.`
    )
  }
  if (Math.abs(image.height - Math.ceil(coverage.documentHeight)) > 1) {
    throw new Error(
      `Visual catalogue PNG height ${image.height}px does not match expanded document ${coverage.documentHeight}px.`
    )
  }

  return {
    buffer,
    metrics: {
      ...preparation,
      documentHeight: coverage.documentHeight,
      imageHeight: image.height,
      imageWidth: image.width,
      paintedCoverage: coverage.paintedCoverage,
      tailPixels: coverage.tailPixels,
    },
  }
}

export async function captureVisualCatalogue(page: Page): Promise<VisualCatalogueCapture> {
  const preparation = await prepareVisualCatalogueCapture(page)
  return capturePreparedVisualCatalogue(page, preparation)
}
