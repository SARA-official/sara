import { fireEvent } from '@testing-library/react'
import { computeAccessibleName } from 'dom-accessibility-api'

import {
  assertFocusTokenSource,
  assertTargetTokenSource,
  resolveSaraColorToken,
  resolveSaraPixelToken,
  type CssSourceEvidence,
} from './token-resolver'

export class NotVerifiableInJsdom extends Error {
  constructor(check: string, fallback: string) {
    super(`${check} is not verifiable in jsdom. Verify it in ${fallback}.`)
    this.name = 'NotVerifiableInJsdom'
  }
}

export interface JsdomProxyEvidence {
  criterion: string
  jsdomProxyOnly: true
  requiresBrowserVerification: true
}

export interface MeasuredTargetSizeOptions {
  min?: 24 | 44
  token?: undefined
  source?: never
}

export interface TokenTargetSizeOptions {
  min?: 24 | 44
  token: string
  source: CssSourceEvidence
}

export type TargetSizeOptions = MeasuredTargetSizeOptions | TokenTargetSizeOptions

export interface VisibleFocusOptions {
  widthToken: string
  colorToken: string
  source: CssSourceEvidence
}

function fail(message: string): never {
  throw new Error(message)
}

function parsePixels(value: string | null | undefined): number | null {
  if (!value) return null
  const match = value.trim().match(/^(-?\d+(?:\.\d+)?)px$/)
  return match ? Number(match[1]) : null
}

function tailwindDimension(className: string, axis: 'width' | 'height'): number | null {
  const tokens = className.split(/\s+/).filter(Boolean)
  const prefixes = axis === 'width' ? ['w-', 'min-w-'] : ['h-', 'min-h-']

  for (const token of tokens) {
    // Responsive and state variants are not active in jsdom without the compiled stylesheet.
    if (token.includes(':')) continue
    const normalized = token
    if (normalized.startsWith('size-')) {
      const value = normalized.slice('size-'.length)
      const arbitrary = value.match(/^\[(\d+(?:\.\d+)?)px\]$/)
      if (arbitrary) return Number(arbitrary[1])
      if (/^\d+(?:\.\d+)?$/.test(value)) return Number(value) * 4
    }

    for (const prefix of prefixes) {
      if (!normalized.startsWith(prefix)) continue
      const value = normalized.slice(prefix.length)
      const arbitrary = value.match(/^\[(\d+(?:\.\d+)?)px\]$/)
      if (arbitrary) return Number(arbitrary[1])
      if (/^\d+(?:\.\d+)?$/.test(value)) return Number(value) * 4
    }
  }

  return null
}

function explicitDimension(element: HTMLElement, axis: 'width' | 'height'): number | null {
  const computed = getComputedStyle(element)
  const values =
    axis === 'width'
      ? [element.style.minWidth, element.style.width, computed.minWidth, computed.width]
      : [element.style.minHeight, element.style.height, computed.minHeight, computed.height]

  for (const value of values) {
    const pixels = parsePixels(value)
    if (pixels !== null && pixels > 0) return pixels
  }

  return tailwindDimension(element.className, axis)
}

function isInteractive(element: HTMLElement): boolean {
  if (element.matches('button, input, select, textarea, summary, a[href], area[href]')) return true
  return (
    element.tabIndex >= 0 ||
    [
      'button',
      'checkbox',
      'link',
      'menuitem',
      'option',
      'radio',
      'slider',
      'switch',
      'tab',
    ].includes(element.getAttribute('role') ?? '')
  )
}

function isDialogClosed(dialog: HTMLElement): boolean {
  return (
    !dialog.isConnected ||
    dialog.hidden ||
    dialog.getAttribute('aria-hidden') === 'true' ||
    dialog.getAttribute('data-state') === 'closed' ||
    (dialog instanceof HTMLDialogElement && !dialog.open)
  )
}

/** WCAG 2.4.11 / 2.4.13 — jsdom proxy; real perimeter and contrast remain a 4B check. */
export function expectVisibleFocus(
  element: HTMLElement,
  options?: VisibleFocusOptions
): JsdomProxyEvidence {
  const before = getComputedStyle(element)
  const beforeOutline = `${before.outlineStyle}|${before.outlineWidth}|${before.outlineColor}`
  const beforeShadow = before.boxShadow
  const beforeInlineOutline = element.style.outline
  element.focus()
  if (document.activeElement !== element) fail('Expected the element to receive focus.')

  if (options) {
    assertFocusTokenSource(element, options.source, options.widthToken, options.colorToken)
    const width = resolveSaraPixelToken(options.widthToken)
    if (width < 2)
      fail(`Expected ${options.widthToken} to resolve to at least 2px; received ${width}px.`)
    resolveSaraColorToken(options.colorToken)
    return {
      criterion: 'WCAG 2.4.11, 2.4.13',
      jsdomProxyOnly: true,
      requiresBrowserVerification: true,
    }
  }

  const style = getComputedStyle(element)
  const outlineWidth =
    parsePixels(style.outlineWidth) ?? parsePixels(element.style.outlineWidth) ?? 0
  const shorthandOutlineWidth =
    element.style.outline.match(/(?:^|\s)(\d+(?:\.\d+)?)px(?:\s|$)/)?.[1] ?? null
  const hasOutline =
    (style.outlineStyle !== 'none' && outlineWidth >= 2) ||
    (element.style.outlineStyle !== 'none' && Number(shorthandOutlineWidth) >= 2)
  const focusChanged =
    beforeOutline !== `${style.outlineStyle}|${style.outlineWidth}|${style.outlineColor}` ||
    beforeShadow !== style.boxShadow ||
    beforeInlineOutline !== element.style.outline

  if (!focusChanged || !hasOutline) {
    fail('Expected focus to produce an explicit perimeter of at least 2 CSS pixels.')
  }

  return {
    criterion: 'WCAG 2.4.11, 2.4.13',
    jsdomProxyOnly: true,
    requiresBrowserVerification: true,
  }
}

/** WCAG 2.5.8 — requires an explicit, inspectable interactive-box floor in jsdom. */
export function expectTargetSize(
  element: HTMLElement,
  minOrOptions: number | TargetSizeOptions = 44
): JsdomProxyEvidence {
  if (!isInteractive(element)) fail('Target-size assertions require an interactive element.')
  const options = typeof minOrOptions === 'number' ? undefined : minOrOptions
  const min = typeof minOrOptions === 'number' ? minOrOptions : (minOrOptions.min ?? 44)
  if (min !== 44 && min !== 24) fail('SARA target-size thresholds are exactly 44px or 24px.')

  if (options?.token) {
    assertTargetTokenSource(element, options.source, options.token)
    const tokenSize = resolveSaraPixelToken(options.token)
    if (tokenSize < min) {
      fail(`Expected ${options.token} to resolve to at least ${min}px; received ${tokenSize}px.`)
    }
    return {
      criterion: 'WCAG 2.5.8',
      jsdomProxyOnly: true,
      requiresBrowserVerification: true,
    }
  }

  const width = explicitDimension(element, 'width')
  const height = explicitDimension(element, 'height')
  if (width === null || height === null) {
    throw new NotVerifiableInJsdom(
      'Interactive target size without explicit width and height proxies',
      'the 4B Playwright target-size check'
    )
  }
  if (width < min || height < min) {
    fail(
      `Expected an interactive target of at least ${min}×${min}px; received ${width}×${height}px.`
    )
  }

  return {
    criterion: 'WCAG 2.5.8',
    jsdomProxyOnly: true,
    requiresBrowserVerification: true,
  }
}

/** WCAG 2.1.1 / 2.1.2 — checks focus, activation semantics, and dialog escape. */
export function expectKeyboardOperable(element: HTMLElement): void {
  if (!isInteractive(element)) fail('Expected a keyboard-focusable interactive element.')
  if (element.closest('[hidden], [aria-hidden="true"], [inert]')) {
    fail('Expected the element to be perceivable and reachable in the accessibility tree.')
  }
  if (
    element.matches(':disabled, [aria-disabled="true"]') ||
    (element instanceof HTMLInputElement && element.type === 'hidden')
  ) {
    fail('Expected an enabled keyboard-operable element.')
  }
  if (element.tabIndex < 0)
    fail('Expected the element to be reachable by Tab (tabIndex must be >= 0).')

  element.focus()
  if (document.activeElement !== element)
    fail('Expected the element to be reachable by keyboard focus.')

  const tabWasCancelled = !fireEvent.keyDown(element, { key: 'Tab', code: 'Tab' })
  const dialog = element.closest<HTMLElement>('[role="dialog"], [aria-modal="true"], dialog')
  if (tabWasCancelled && !dialog) {
    fail('Keyboard focus is trapped: the control cancelled Tab outside a dialog.')
  }

  const isNative = element.matches('button, input, select, textarea, summary, a[href], area[href]')
  if (!isNative) {
    let activations = 0
    const recordActivation = () => {
      activations += 1
    }
    element.addEventListener('click', recordActivation)
    const enterHandled = !fireEvent.keyDown(element, { key: 'Enter', code: 'Enter' })
    const afterEnter = activations
    const spaceHandled = !fireEvent.keyDown(element, { key: ' ', code: 'Space' })
    element.removeEventListener('click', recordActivation)

    if (!enterHandled && !spaceHandled && activations === 0) {
      fail('Custom interactive elements must handle Enter or Space activation.')
    }
    if (afterEnter === 0 && activations === 0) {
      fail('Keyboard activation did not invoke the element action.')
    }
  }

  if (dialog && !isDialogClosed(dialog)) {
    fireEvent.keyDown(dialog, { key: 'Escape', code: 'Escape' })
    if (!isDialogClosed(dialog)) fail('Keyboard focus is trapped: Escape did not close the dialog.')
  }
}

function referencedText(
  element: HTMLElement,
  attribute: 'aria-labelledby' | 'aria-describedby'
): string {
  return (element.getAttribute(attribute) ?? '')
    .split(/\s+/)
    .filter(Boolean)
    .map((id) => document.getElementById(id)?.textContent?.trim() ?? '')
    .filter(Boolean)
    .join(' ')
}

function accessibleName(element: HTMLElement): string {
  return computeAccessibleName(element).trim()
}

function perceivableText(element: HTMLElement): string {
  const text: string[] = []
  const visit = (node: Node, hidden: boolean) => {
    const parent = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement
    const nodeIsHidden =
      hidden ||
      parent?.hasAttribute('hidden') === true ||
      parent?.getAttribute('aria-hidden') === 'true'
    if (node.nodeType === Node.TEXT_NODE && !nodeIsHidden) text.push(node.textContent ?? '')
    node.childNodes.forEach((child) => visit(child, nodeIsHidden))
  }
  visit(element, false)
  return text.join(' ').replace(/\s+/g, ' ').trim()
}

/** WCAG 4.1.2 — evaluates the supported SARA naming paths without visual text heuristics. */
export function expectAccessibleName(element: HTMLElement): void {
  if (!accessibleName(element)) fail('Expected a non-empty accessible name.')
}

/** WCAG 1.4.1 — state must have text/name or an explicit non-colour shape indicator. */
export function expectNotColorOnly(element: HTMLElement, state: string | RegExp): void {
  const semanticText = [
    accessibleName(element),
    referencedText(element, 'aria-describedby'),
    perceivableText(element),
  ]
    .filter(Boolean)
    .join(' ')
  const statePattern =
    state instanceof RegExp
      ? new RegExp(state.source, state.flags.replace(/[gy]/g, ''))
      : new RegExp(state.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
  const markerMatchesState = (candidate: string) =>
    typeof state === 'string'
      ? candidate.localeCompare(state, undefined, { sensitivity: 'accent' }) === 0
      : statePattern.test(candidate)
  const namedState = statePattern.test(semanticText)
  const stateMarker = '[data-state-shape], [data-state-icon], svg[role="img"][aria-label]'
  const markerElements = [
    ...(element.matches(stateMarker) ? [element] : []),
    ...Array.from(element.querySelectorAll<HTMLElement>(stateMarker)),
  ]
  const shapedState = markerElements.some((marker) => {
    const markerValue =
      marker.getAttribute('data-state-shape') ?? marker.getAttribute('data-state-icon')
    if (markerValue) {
      const separator = markerValue.indexOf(':')
      if (separator <= 0 || separator === markerValue.length - 1) return false
      return markerMatchesState(markerValue.slice(0, separator))
    }
    return statePattern.test(marker.getAttribute('aria-label') ?? '')
  })

  if (!namedState && !shapedState) {
    fail(
      'Expected state to be conveyed by text, an accessible name, an icon, or a shape—not colour alone.'
    )
  }
}

function explicitFixedWidth(element: HTMLElement): number | null {
  const values = [element.style.minWidth, element.style.width]
  for (const value of values) {
    const pixels = parsePixels(value)
    if (pixels !== null) return pixels
    const rem = value.trim().match(/^(\d+(?:\.\d+)?)rem$/)
    if (rem) return Number(rem[1]) * 16
  }

  const arbitrary = element.className.match(
    /(?:^|\s)(?:min-)?w-\[(\d+(?:\.\d+)?)(px|rem)\](?:\s|$)/
  )
  if (arbitrary) return Number(arbitrary[1]) * (arbitrary[2] === 'rem' ? 16 : 1)
  const standard = element.className.match(/(?:^|\s)(?:min-)?w-(\d+(?:\.\d+)?)(?:\s|$)/)
  return standard ? Number(standard[1]) * 4 : null
}

/** WCAG 1.4.10 — jsdom proxy; actual scrollWidth/clientWidth measurement belongs to 4B. */
export function expectReflow(container: HTMLElement, width = 320): JsdomProxyEvidence {
  const inspected = [container, ...Array.from(container.querySelectorAll<HTMLElement>('*'))]
  for (const element of inspected) {
    const fixedWidth = explicitFixedWidth(element)
    if (fixedWidth !== null && fixedWidth > width) {
      fail(`Fixed width ${fixedWidth}px exceeds the ${width}px reflow viewport.`)
    }
    const style = getComputedStyle(element)
    if (
      ['auto', 'scroll'].includes(style.overflowX) ||
      element.className.includes('overflow-x-auto')
    ) {
      fail('Horizontal scrolling is present in the reflow proxy.')
    }
    if (
      style.whiteSpace === 'nowrap' ||
      /(?:^|\s)whitespace-nowrap(?:\s|$)/.test(element.className)
    ) {
      fail('Non-wrapping content cannot be accepted by the jsdom reflow proxy.')
    }
  }

  return {
    criterion: 'WCAG 1.4.10',
    jsdomProxyOnly: true,
    requiresBrowserVerification: true,
  }
}

function durationsAreZero(value: string): boolean {
  if (!value || value === 'none') return true
  return value.split(',').every((part) => {
    const token = part.trim()
    return token === '0s' || token === '0ms' || token === '0'
  })
}

/** WCAG 2.3.3 — expects the fixture to be rendered with reduced motion active. */
export function expectMotionRespected(element: HTMLElement): void {
  const reducedContext =
    document.documentElement.getAttribute('data-reduced-motion') === 'always' ||
    window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true
  if (!reducedContext) {
    fail('Reduced-motion context is not active for this assertion.')
  }
  const style = getComputedStyle(element)
  const classTokens = element.className.split(/\s+/).filter(Boolean)
  const declaresAnimation = classTokens.some((token) =>
    token.split(':').at(-1)?.startsWith('animate-')
  )
  const declaresTransition = classTokens.some((token) => {
    const utility = token.split(':').at(-1) ?? token
    return (
      utility === 'transition' ||
      utility.startsWith('transition-') ||
      utility.startsWith('duration-')
    )
  })
  if (declaresAnimation && !style.animationName && !style.animationDuration) {
    throw new NotVerifiableInJsdom(
      'Reduced-motion animation utility without computed animation values',
      'the 4B Playwright reduced-motion check'
    )
  }
  if (declaresTransition && !style.transitionDuration) {
    throw new NotVerifiableInJsdom(
      'Reduced-motion transition utility without a computed transition duration',
      'the 4B Playwright reduced-motion check'
    )
  }
  const hasNoAnimation = style.animationName === 'none' || durationsAreZero(style.animationDuration)
  const hasNoTransition = durationsAreZero(style.transitionDuration)

  if (!hasNoAnimation || !hasNoTransition) {
    fail(
      'Expected animation and transition duration to resolve to 0 when reduced motion is active.'
    )
  }
}
