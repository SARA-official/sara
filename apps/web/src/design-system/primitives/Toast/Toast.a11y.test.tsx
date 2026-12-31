import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import { Toast, ToastClose, ToastProvider, ToastTitle, ToastViewport } from './Toast'
import {
  createToastQueueState,
  dismissToast,
  enqueueToast,
  type ToastQueueItem,
} from './ToastQueue'

function item(id: string, tone: ToastQueueItem['tone']): ToastQueueItem {
  return { id, tone, title: id, closeLabel: `Dismiss ${id}` }
}

describe('Toast accessibility', () => {
  it('uses one Radix live region per urgency and names the close control', async () => {
    render(
      <ToastProvider>
        <Toast defaultOpen type="background">
          <ToastTitle>Saved</ToastTitle>
        </Toast>
        <Toast defaultOpen variant="destructive" type="foreground">
          <ToastTitle>Failed</ToastTitle>
          <ToastClose aria-label="Dismiss failed" />
        </Toast>
        <ToastViewport />
      </ToastProvider>
    )
    expect(document.querySelectorAll('span[aria-live="polite"]')).toHaveLength(1)
    expect(document.querySelectorAll('span[aria-live="assertive"]')).toHaveLength(1)
    expect(screen.getByRole('button', { name: 'Dismiss failed' })).toBeVisible()
    await expectNoAxeViolations(document.body)
  })

  it('preserves visible errors and promotes queued errors after dismissal', () => {
    let state = createToastQueueState()
    state = enqueueToast(state, item('error-1', 'danger'), 2)
    state = enqueueToast(state, item('info-1', 'info'), 2)
    state = enqueueToast(state, item('error-2', 'danger'), 2)
    expect(state.visible.map(({ id }) => id)).toEqual(['error-1', 'error-2'])
    state = enqueueToast(state, item('error-3', 'danger'), 2)
    expect(state.pending.map(({ id }) => id)).toEqual(['error-3'])
    state = dismissToast(state, 'error-1')
    expect(state.visible.map(({ id }) => id)).toEqual(['error-2', 'error-3'])
  })
})
