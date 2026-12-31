import type { Locator, Page } from '@playwright/test'

import { advanceVisualReadiness } from './readiness'

export const INDETERMINATE_BACKGROUND = 'INDETERMINATE_BACKGROUND'

export interface TargetSizeMeasurement {
  height: number
  kind: 'standalone' | 'dense-inline'
  minimum: number
  nearestTargetCenterDistance: number | null
  targetCircleClearance: number | null
  width: number
}

export interface OverflowMeasurement {
  clientWidth: number
  overflowPixels: number
  scrollWidth: number
}

export interface FocusContrastMeasurement {
  adjacentBackground: string
  elementBackground: string
  indicatorColor: string
  indicatorWidth: number
  minimumContrast: number
  contrastAgainstAdjacent: number
  contrastAgainstElement: number
}

export interface TextContrastMeasurement {
  backgroundColor: string
  color: string
  fontSize: number
  fontWeight: number
  isLargeText: boolean
  ratio: number
  requiredRatio: number
}

interface TargetSizeOptions {
  kind?: 'standalone' | 'dense-inline'
  neighbours?: Locator[]
}

interface Rgba {
  a: number
  b: number
  g: number
  r: number
}

function parseRgba(value: string): Rgba {
  const match = value.match(
    /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/u
  )
  if (!match) throw new Error(`Unsupported computed color: ${value}`)
  const alpha = match[4]?.endsWith('%')
    ? Number.parseFloat(match[4]) / 100
    : Number.parseFloat(match[4] ?? '1')
  if (!Number.isFinite(alpha) || alpha < 0 || alpha > 1) {
    throw new Error(`Unsupported computed alpha: ${value}`)
  }
  return { r: Number(match[1]), g: Number(match[2]), b: Number(match[3]), a: alpha }
}

function composite(foreground: Rgba, background: Rgba): Rgba {
  const alpha = foreground.a + background.a * (1 - foreground.a)
  if (alpha <= 0) return { r: 255, g: 255, b: 255, a: 1 }
  return {
    r: (foreground.r * foreground.a + background.r * background.a * (1 - foreground.a)) / alpha,
    g: (foreground.g * foreground.a + background.g * background.a * (1 - foreground.a)) / alpha,
    b: (foreground.b * foreground.a + background.b * background.a * (1 - foreground.a)) / alpha,
    a: alpha,
  }
}

function resolveBackground(stack: string[]): Rgba {
  return stack
    .map(parseRgba)
    .reverse()
    .reduce((background, layer) => composite(layer, background), {
      r: 255,
      g: 255,
      b: 255,
      a: 1,
    })
}

function formatRgb(color: Rgba): string {
  return `rgb(${Math.round(color.r)}, ${Math.round(color.g)}, ${Math.round(color.b)})`
}

function luminance(color: Rgba): number {
  const channels = [color.r, color.g, color.b].map((channel) => {
    const value = channel / 255
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2]
}

function contrast(first: Rgba, second: Rgba): number {
  const firstLuminance = luminance(first)
  const secondLuminance = luminance(second)
  const lighter = Math.max(firstLuminance, secondLuminance)
  const darker = Math.min(firstLuminance, secondLuminance)
  return (lighter + 0.05) / (darker + 0.05)
}

export async function measureTargetSize(
  locator: Locator,
  options: TargetSizeOptions = {}
): Promise<TargetSizeMeasurement> {
  const kind = options.kind ?? 'standalone'
  const box = await locator.boundingBox()
  if (!box) throw new Error('Target has no rendered bounding box.')

  const neighbourBoxes = await Promise.all(
    (options.neighbours ?? []).map((item) => item.boundingBox())
  )
  const distances = neighbourBoxes
    .filter((item): item is NonNullable<typeof item> => item !== null)
    .map((item) => {
      const horizontal = box.x + box.width / 2 - (item.x + item.width / 2)
      const vertical = box.y + box.height / 2 - (item.y + item.height / 2)
      return Math.hypot(horizontal, vertical)
    })
  const nearestTargetCenterDistance = distances.length > 0 ? Math.min(...distances) : null
  const targetCircleClearance =
    nearestTargetCenterDistance === null ? null : nearestTargetCenterDistance - 24

  return {
    width: box.width,
    height: box.height,
    kind,
    minimum: kind === 'standalone' ? 44 : 24,
    nearestTargetCenterDistance,
    targetCircleClearance,
  }
}

export function targetSizePasses(measurement: TargetSizeMeasurement): boolean {
  const reachesMinimum =
    measurement.width >= measurement.minimum && measurement.height >= measurement.minimum
  if (measurement.kind === 'standalone') return reachesMinimum
  return (
    reachesMinimum &&
    measurement.targetCircleClearance !== null &&
    measurement.targetCircleClearance >= 0
  )
}

async function documentOverflow(page: Page): Promise<OverflowMeasurement> {
  return page.evaluate(() => {
    const clientWidth = document.documentElement.clientWidth
    const scrollWidth = Math.max(
      document.documentElement.scrollWidth,
      document.body?.scrollWidth ?? 0
    )
    return { clientWidth, scrollWidth, overflowPixels: Math.max(0, scrollWidth - clientWidth) }
  })
}

export async function measureNoOverflow(page: Page): Promise<OverflowMeasurement> {
  return documentOverflow(page)
}

export async function measureReflow(page: Page): Promise<OverflowMeasurement> {
  const currentViewport = page.viewportSize()
  await page.setViewportSize({ width: 320, height: currentViewport?.height ?? 900 })
  await page.evaluate(() => document.fonts.ready)
  await advanceVisualReadiness(page)
  return documentOverflow(page)
}

type BrowserContrastEvidence = {
  adjacentBackgroundStack: string[]
  elementBackgroundStack: string[]
  indicatorColor: string
  indicatorWidth: number
}

export async function measureFocusContrast(locator: Locator): Promise<FocusContrastMeasurement> {
  await locator.focus()
  const evidence = await locator.evaluate<BrowserContrastEvidence, HTMLElement>((element) => {
    function backgroundStack(node: Element | null): string[] {
      let current = node
      const stack: string[] = []
      while (current) {
        const style = getComputedStyle(current)
        if (style.backgroundImage !== 'none') throw new Error('INDETERMINATE_BACKGROUND')
        stack.push(style.backgroundColor)
        current = current.parentElement
      }
      return stack
    }

    const style = getComputedStyle(element)
    if (style.backgroundImage !== 'none') throw new Error('INDETERMINATE_BACKGROUND')
    const indicatorWidth = Number.parseFloat(style.outlineWidth)
    if (!Number.isFinite(indicatorWidth) || indicatorWidth <= 0 || style.outlineStyle === 'none') {
      throw new Error('Focus indicator has no measurable painted outline.')
    }

    return {
      indicatorColor: style.outlineColor,
      indicatorWidth,
      elementBackgroundStack: backgroundStack(element),
      adjacentBackgroundStack: backgroundStack(element.parentElement),
    }
  })
  const adjacentBackground = resolveBackground(evidence.adjacentBackgroundStack)
  const elementBackground = resolveBackground(evidence.elementBackgroundStack)
  const indicator = parseRgba(evidence.indicatorColor)
  const contrastAgainstAdjacent = contrast(
    composite(indicator, adjacentBackground),
    adjacentBackground
  )
  const contrastAgainstElement = contrast(
    composite(indicator, elementBackground),
    elementBackground
  )

  return {
    adjacentBackground: formatRgb(adjacentBackground),
    elementBackground: formatRgb(elementBackground),
    indicatorColor: evidence.indicatorColor,
    indicatorWidth: evidence.indicatorWidth,
    contrastAgainstAdjacent,
    contrastAgainstElement,
    minimumContrast: Math.min(contrastAgainstAdjacent, contrastAgainstElement),
  }
}

export function focusContrastPasses(measurement: FocusContrastMeasurement): boolean {
  return measurement.indicatorWidth >= 2 && measurement.minimumContrast >= 3
}

type BrowserTextEvidence = {
  backgroundStack: string[]
  color: string
  fontSize: number
  fontWeight: number
}

export async function measureTextContrast(locator: Locator): Promise<TextContrastMeasurement> {
  const evidence = await locator.evaluate<BrowserTextEvidence, HTMLElement>((element) => {
    function backgroundStack(node: Element | null): string[] {
      let current = node
      const stack: string[] = []
      while (current) {
        const style = getComputedStyle(current)
        if (style.backgroundImage !== 'none') throw new Error('INDETERMINATE_BACKGROUND')
        stack.push(style.backgroundColor)
        current = current.parentElement
      }
      return stack
    }

    const style = getComputedStyle(element)
    return {
      color: style.color,
      backgroundStack: backgroundStack(element),
      fontSize: Number.parseFloat(style.fontSize),
      fontWeight: Number.parseInt(style.fontWeight, 10) || 400,
    }
  })
  const isLargeText =
    evidence.fontSize >= 24 || (evidence.fontSize >= 18.6667 && evidence.fontWeight >= 700)
  const background = resolveBackground(evidence.backgroundStack)
  const effectiveTextColor = composite(parseRgba(evidence.color), background)
  const ratio = contrast(effectiveTextColor, background)

  return {
    backgroundColor: formatRgb(background),
    color: formatRgb(effectiveTextColor),
    fontSize: evidence.fontSize,
    fontWeight: evidence.fontWeight,
    isLargeText,
    ratio,
    requiredRatio: isLargeText ? 3 : 4.5,
  }
}

export function textContrastPasses(measurement: TextContrastMeasurement): boolean {
  return measurement.ratio >= measurement.requiredRatio
}
