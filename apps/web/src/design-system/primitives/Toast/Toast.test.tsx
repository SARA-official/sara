import { render, screen } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

import { Toast, ToastProvider, ToastTitle, ToastViewport } from './Toast'
import {
  createToastQueueState,
  dismissToast,
  enqueueToast,
  type ToastQueueItem,
} from './ToastQueue'

function item(id: string, tone: ToastQueueItem['tone']): ToastQueueItem {
  return { id, tone, title: id, closeLabel: `Dismiss ${id}` }
}

describe('Toast', () => {
  it('renders the live DOM: root class, variant and kind data attributes', () => {
    render(
      <ToastProvider>
        <Toast defaultOpen variant="destructive" kind="notice">
          <ToastTitle>Failure</ToastTitle>
        </Toast>
        <ToastViewport kind="notice" />
      </ToastProvider>
    )
    const root = document.querySelector('.sara-toast-root')!
    expect(root).toHaveAttribute('data-variant', 'destructive')
    expect(root).toHaveAttribute('data-kind', 'notice')
    expect(screen.getByText('Failure')).toHaveClass('sara-toast__title-text')
    expect(document.querySelector('.sara-toast__viewport--notice')).not.toBeNull()
  })

  it('drops the oldest non-danger toast while preserving errors', () => {
    let state = createToastQueueState()
    state = enqueueToast(state, item('old-error', 'danger'), 3)
    state = enqueueToast(state, item('old-info', 'info'), 3)
    state = enqueueToast(state, item('success', 'success'), 3)
    state = enqueueToast(state, item('new-error', 'danger'), 3)

    expect(state.visible.map(({ id }) => id)).toEqual(['old-error', 'success', 'new-error'])
  })

  it('queues overflow when every visible toast is an error and promotes it on dismissal', () => {
    let state = createToastQueueState()
    state = enqueueToast(state, item('error-1', 'danger'), 2)
    state = enqueueToast(state, item('error-2', 'danger'), 2)
    state = enqueueToast(state, item('error-3', 'danger'), 2)

    expect(state.visible).toHaveLength(2)
    expect(state.pending.map(({ id }) => id)).toEqual(['error-3'])
    state = dismissToast(state, 'error-1')
    expect(state.visible.map(({ id }) => id)).toEqual(['error-2', 'error-3'])
    expect(state.pending).toHaveLength(0)
  })

  it('uses the reduced-motion token override without hiding toast content', () => {
    const toastCss = readFileSync(
      resolve(process.cwd(), 'src/design-system/primitives/Toast/Toast.css'),
      'utf8'
    )
    const motionCss = readFileSync(
      resolve(process.cwd(), 'src/design-system/tokens/motion.css'),
      'utf8'
    )

    expect(toastCss).toContain(
      'animation: sara-toast-enter var(--sara-motion-enter) var(--sara-ease-standard);'
    )
    expect(motionCss).toMatch(
      /@media \(prefers-reduced-motion: reduce\)[\s\S]*--sara-motion-enter:\s*0ms;/
    )

    document.documentElement.setAttribute('data-reduced-motion', 'always')
    render(
      <ToastProvider>
        <Toast defaultOpen>
          <ToastTitle>Still visible</ToastTitle>
        </Toast>
        <ToastViewport />
      </ToastProvider>
    )
    expect(screen.getByText('Still visible')).toBeVisible()
    document.documentElement.removeAttribute('data-reduced-motion')
  })
})
