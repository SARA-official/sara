'use client'

import * as React from 'react'

const SCROLL_OWNER_SELECTOR = '[data-sara-scroll-owner]'
const FULL_HEIGHT_PATTERN = /(?:^|\s|\()100(?:%|dvh|svh|lvh|vh)(?:\s|\)|$)/

function isScrollable(style: CSSStyleDeclaration): boolean {
  return [style.overflow, style.overflowBlock, style.overflowY].some((value) =>
    /(?:auto|scroll)/.test(value)
  )
}

function isFullHeight(
  element: HTMLElement,
  owner: HTMLElement,
  style: CSSStyleDeclaration
): boolean {
  const declaredSizes = [element.style.height, element.style.minHeight, element.style.maxHeight]
  const computedSizes = [style.height, style.minHeight, style.maxHeight]
  if ([...declaredSizes, ...computedSizes].some((value) => FULL_HEIGHT_PATTERN.test(value))) {
    return true
  }

  const elementHeight = element.getBoundingClientRect().height
  const ownerHeight = owner.getBoundingClientRect().height
  return ownerHeight > 0 && elementHeight >= ownerHeight - 1
}

/**
 * Development-only guard against a consumer nesting another full-height scroll owner inside a
 * layout-owned region. Sibling owners remain valid for split and canvas compositions.
 * Tests opt in with SARA_LAYOUT_WARNINGS_IN_TEST=1 and restore it during teardown; ordinary
 * jsdom renders should not pay for diagnostic subtree scans. Development keeps every scan,
 * including transient violations. The opt-in never overrides the production exclusion.
 */
export function useNestedScrollOwnerWarning(
  rootRef: React.RefObject<HTMLElement | null>,
  layoutName: string
): void {
  React.useEffect(() => {
    if (process.env.NODE_ENV === 'production') return
    if (process.env.NODE_ENV === 'test' && process.env.SARA_LAYOUT_WARNINGS_IN_TEST !== '1') return
    const root = rootRef.current
    if (!root) return

    let warned = false
    const inspect = () => {
      if (warned) return
      const markedOwners = Array.from(root.querySelectorAll<HTMLElement>(SCROLL_OWNER_SELECTOR))
      const nestedMarkedOwner = markedOwners.find((owner) => {
        const ancestor = owner.parentElement?.closest<HTMLElement>(SCROLL_OWNER_SELECTOR)
        return ancestor !== null && ancestor !== undefined && root.contains(ancestor)
      })

      if (nestedMarkedOwner) {
        warned = true
        console.warn(
          `[SARA layout] ${layoutName} contains a nested scroll owner (${nestedMarkedOwner.dataset.saraScrollOwner ?? 'unnamed'}).`
        )
        return
      }

      const nestedFullHeightScroller = Array.from(root.querySelectorAll<HTMLElement>('*')).find(
        (element) => {
          if (element.matches(SCROLL_OWNER_SELECTOR)) return false
          const owningRegion = element.parentElement?.closest<HTMLElement>(SCROLL_OWNER_SELECTOR)
          if (!owningRegion || !root.contains(owningRegion)) return false
          const style = getComputedStyle(element)
          return isScrollable(style) && isFullHeight(element, owningRegion, style)
        }
      )

      if (nestedFullHeightScroller) {
        warned = true
        console.warn(
          `[SARA layout] ${layoutName} contains a competing full-height scroll container inside its designated owner.`
        )
      }
    }

    inspect()
    const observer = new MutationObserver(inspect)
    observer.observe(root, { attributes: true, childList: true, subtree: true })
    window.addEventListener('resize', inspect)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', inspect)
    }
  }, [layoutName, rootRef])
}
