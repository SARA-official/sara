import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import {
  expectNotColorOnly,
  expectTargetSize,
  expectVisibleFocus,
} from '../../../../test/a11y/helpers'
import { AlertDialog, AlertDialogContent, AlertDialogTrigger } from './AlertDialog'
import styles from './AlertDialog.a11y.module.css'

const source = 'src/design-system/primitives/AlertDialog/AlertDialog.a11y.module.css'

describe('AlertDialog accessibility', () => {
  it('requires explicit destructive policy and makes Escape and outside interaction cancel paths', async () => {
    const onConfirm = vi.fn()
    render(
      <>
        <button type="button">Outside confirmation</button>
        <AlertDialog>
          <AlertDialogTrigger>Open confirmation</AlertDialogTrigger>
          <AlertDialogContent
            title="Delete record?"
            verb="Delete"
            target="Record Alpha"
            consequence="The record cannot be restored."
            cancelLabel="Keep record"
            confirmLabel="Delete record"
            onConfirm={onConfirm}
          />
        </AlertDialog>
      </>
    )
    const trigger = screen.getByRole('button', { name: 'Open confirmation' })
    expectTargetSize(trigger, {
      token: '--sara-density-hit-target',
      source: { file: source, selector: '.trigger', appliedClass: styles.trigger },
    })
    const outside = screen.getByRole('button', { name: 'Outside confirmation' })
    fireEvent.click(trigger)
    const dialog = await screen.findByRole('alertdialog', { name: 'Delete record?' })
    expect(dialog).toHaveAccessibleDescription('Delete Record Alpha The record cannot be restored.')
    const confirm = screen.getByRole('button', { name: 'Delete record' })
    expectTargetSize(confirm, {
      token: '--sara-density-hit-target',
      source: { file: source, selector: '.button', appliedClass: styles.button },
    })
    expectVisibleFocus(confirm, {
      widthToken: '--sara-border-width-focus',
      colorToken: '--sara-color-border-focus',
      source: { file: source, selector: '.button:focus-visible', appliedClass: styles.button },
    })
    expect(() => expectNotColorOnly(confirm, 'danger')).not.toThrow()
    outside.focus()
    await waitFor(() => expect(dialog).toContainElement(document.activeElement as HTMLElement))
    await expectNoAxeViolations(document.body)
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    expect(onConfirm).not.toHaveBeenCalled()
    await waitFor(() => expect(trigger).toHaveFocus())

    fireEvent.click(trigger)
    expect(await screen.findByRole('alertdialog')).toBeVisible()
    const overlay = document.querySelector('.sara-alert-dialog__overlay')
    expect(overlay).not.toBeNull()
    fireEvent.click(overlay as HTMLElement)
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    expect(onConfirm).not.toHaveBeenCalled()
    await waitFor(() => expect(trigger).toHaveFocus())
  })
})
