import type { Page } from '@playwright/test'

export interface OverflowViolation {
  selector: string
  reason: 'outside viewport' | 'content wider than box'
}

export async function detectOverflow(page: Page): Promise<OverflowViolation[]> {
  return page.evaluate(() => {
    const viewportWidth = document.documentElement.clientWidth
    const nodes = [document.documentElement, document.body, ...document.querySelectorAll('body *')]
    const boundaries = new Set<Element>([
      document.documentElement,
      document.body,
      document.querySelector('[data-testid="fixture-root"]')!,
      document.querySelector('[data-testid="surface-root"]')!,
    ])
    const label = (element: Element) => {
      if (element.hasAttribute('data-seeded-overflow')) return '[data-seeded-overflow]'
      if (element.id) return `#${element.id}`
      return element.tagName.toLowerCase()
    }
    const hasContainingOverflowBoundary = (element: Element) => {
      let ancestor = element.parentElement
      while (ancestor && ancestor !== document.body) {
        const overflowX = getComputedStyle(ancestor).overflowX
        if (
          overflowX === 'auto' ||
          overflowX === 'scroll' ||
          overflowX === 'hidden' ||
          overflowX === 'clip'
        ) {
          return true
        }
        ancestor = ancestor.parentElement
      }
      return false
    }
    const violations: OverflowViolation[] = []
    for (const element of nodes) {
      const html = element as HTMLElement
      const rect = html.getBoundingClientRect()
      if (
        rect.width > 1 &&
        (rect.left < -1 || rect.right > viewportWidth + 1) &&
        !hasContainingOverflowBoundary(element)
      ) {
        violations.push({ selector: label(element), reason: 'outside viewport' })
      }
      const overflowX = getComputedStyle(html).overflowX
      if (
        boundaries.has(element) &&
        html.clientWidth > 0 &&
        html.scrollWidth > html.clientWidth + 1 &&
        overflowX !== 'auto' &&
        overflowX !== 'scroll'
      ) {
        violations.push({ selector: label(element), reason: 'content wider than box' })
      }
    }
    return violations
  })
}
