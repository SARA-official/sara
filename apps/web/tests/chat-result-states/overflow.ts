import type { Page } from '@playwright/test'

export interface OverflowViolation {
  selector: string
  reason: string
}

/** Shared geometry detector for every state and its seeded positive control. It checks every
 * rendered edge plus the page/fixture width boundaries; screenshots alone prove neither. */
export async function detectOverflow(page: Page): Promise<OverflowViolation[]> {
  return page.evaluate(() => {
    const viewportWidth = document.documentElement.clientWidth
    const nodes = [document.documentElement, document.body, ...document.querySelectorAll('body *')]
    const widthBoundaries = new Set<Element>([
      document.documentElement,
      document.body,
      document.querySelector('[data-testid="fixture-root"]')!,
    ])
    const label = (element: Element) => {
      if (element.hasAttribute('data-seeded-overflow')) return '[data-seeded-overflow]'
      if (element.id) return `#${element.id}`
      return element.tagName.toLowerCase()
    }
    const violations: OverflowViolation[] = []
    for (const element of nodes) {
      const html = element as HTMLElement
      const rect = html.getBoundingClientRect()
      if (rect.width > 1 && (rect.left < -1 || rect.right > viewportWidth + 1)) {
        violations.push({ selector: label(element), reason: 'outside viewport' })
      }
      const overflowX = getComputedStyle(html).overflowX
      if (
        widthBoundaries.has(element) &&
        html.clientWidth > 0 &&
        html.scrollWidth > html.clientWidth + 1 &&
        overflowX !== 'auto'
      ) {
        violations.push({ selector: label(element), reason: 'content wider than box' })
      }
    }
    return violations
  })
}
