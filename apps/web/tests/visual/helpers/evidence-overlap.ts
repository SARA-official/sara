import { expect, type Locator, type Page } from '@playwright/test'

import { advanceVisualReadiness } from './readiness'

const TRANSIENT_OBSTRUCTOR_SELECTOR = [
  '.sara-toast',
  '.sara-alert-dialog__overlay',
  '.sara-dialog__overlay',
  '.sara-sheet__overlay',
].join(', ')

interface EvidenceObstruction {
  className: string
  tagName: string
}

export async function dismissEvidenceToast(page: Page) {
  const successToast = page.locator('.sara-toast--success')
  await expect(successToast).toBeVisible()
  const close = successToast.locator('.sara-toast__close')
  await expect(close).toBeVisible()
  await expect(close).toHaveAccessibleName(/\S/u)
  await close.click()
  await advanceVisualReadiness(page)
  await expect(successToast).toHaveCount(0)
  await expect(page.locator('.sara-toast')).toHaveCount(0)
}

export async function assertEvidenceTargetUnobstructed(target: Locator, label: string) {
  const visibleToastCount = await target
    .page()
    .locator('.sara-toast')
    .evaluateAll(
      (elements) =>
        elements.filter((element) => {
          const style = getComputedStyle(element)
          const rectangle = element.getBoundingClientRect()
          return (
            style.display !== 'none' &&
            style.visibility !== 'hidden' &&
            Number.parseFloat(style.opacity || '1') > 0 &&
            rectangle.width > 0 &&
            rectangle.height > 0
          )
        }).length
    )
  expect(visibleToastCount, `${label} must be captured with zero visible Toasts`).toBe(0)

  const obstructions = await target.evaluate<EvidenceObstruction[], string>(
    (captureTarget, obstructorSelector) => {
      const targetRectangle = captureTarget.getBoundingClientRect()
      if (targetRectangle.width <= 0 || targetRectangle.height <= 0) {
        throw new Error('The evidence capture target has no rendered rectangle.')
      }

      const visibleObstructors = [
        ...document.querySelectorAll<HTMLElement>(obstructorSelector),
      ].filter((element) => {
        const style = getComputedStyle(element)
        const rectangle = element.getBoundingClientRect()
        return (
          style.display !== 'none' &&
          style.visibility !== 'hidden' &&
          Number.parseFloat(style.opacity || '1') > 0 &&
          rectangle.width > 0 &&
          rectangle.height > 0
        )
      })

      return visibleObstructors.flatMap((obstructor) => {
        if (captureTarget.contains(obstructor)) return []
        const owningDialog = captureTarget.closest('[role="dialog"]')
        if (
          obstructor.classList.contains('sara-sheet__overlay') &&
          owningDialog?.previousElementSibling === obstructor
        ) {
          return []
        }
        const obstructorRectangle = obstructor.getBoundingClientRect()
        const left = Math.max(targetRectangle.left, obstructorRectangle.left)
        const right = Math.min(targetRectangle.right, obstructorRectangle.right)
        const top = Math.max(targetRectangle.top, obstructorRectangle.top)
        const bottom = Math.min(targetRectangle.bottom, obstructorRectangle.bottom)
        if (right <= left || bottom <= top) return []

        const samplePoints = [
          [left + 0.5, top + 0.5],
          [(left + right) / 2, (top + bottom) / 2],
          [right - 0.5, bottom - 0.5],
        ] as const
        const paintsAboveTarget = samplePoints.some(([x, y]) => {
          const stack = document.elementsFromPoint(x, y)
          const obstructorIndex = stack.findIndex(
            (element) => element === obstructor || obstructor.contains(element)
          )
          const targetIndex = stack.findIndex(
            (element) => element === captureTarget || captureTarget.contains(element)
          )
          return obstructorIndex >= 0 && (targetIndex < 0 || obstructorIndex < targetIndex)
        })
        if (!paintsAboveTarget) return []

        return [{ className: obstructor.className, tagName: obstructor.tagName }]
      })
    },
    TRANSIENT_OBSTRUCTOR_SELECTOR
  )

  expect(obstructions, `${label} must be free from visible transient overlays`).toEqual([])
}
