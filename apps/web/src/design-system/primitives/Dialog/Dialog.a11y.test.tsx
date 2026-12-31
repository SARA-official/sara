import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import {
  expectAccessibleName,
  expectKeyboardOperable,
  expectTargetSize,
  expectVisibleFocus,
} from '../../../../test/a11y/helpers'
import { Popover, PopoverContent, PopoverTrigger } from '../Popover'
import { Dialog, DialogContent, DialogTrigger } from './Dialog'
import styles from './Dialog.a11y.module.css'

const source = 'src/design-system/primitives/Dialog/Dialog.a11y.module.css'

describe('Dialog accessibility', () => {
  it('traps and restores focus while exposing token-backed controls', async () => {
    render(
      <>
        <button type="button">Outside dialog</button>
        <Dialog>
          <DialogTrigger>Open dialog</DialogTrigger>
          <DialogContent
            title="Record details"
            description="Review the record"
            closeLabel="Close dialog"
          >
            <button type="button">Save record</button>
          </DialogContent>
        </Dialog>
      </>
    )
    const trigger = screen.getByRole('button', { name: 'Open dialog' })
    expectAccessibleName(trigger)
    expectKeyboardOperable(trigger)
    expectTargetSize(trigger, {
      token: '--sara-density-hit-target',
      source: { file: source, selector: '.trigger', appliedClass: styles.trigger },
    })
    expectVisibleFocus(trigger, {
      widthToken: '--sara-border-width-focus',
      colorToken: '--sara-color-border-focus',
      source: { file: source, selector: '.trigger:focus-visible', appliedClass: styles.trigger },
    })
    const outside = screen.getByRole('button', { name: 'Outside dialog' })
    fireEvent.click(trigger)
    const dialog = await screen.findByRole('dialog', { name: 'Record details' })
    outside.focus()
    await waitFor(() => expect(dialog).toContainElement(document.activeElement as HTMLElement))
    const close = screen.getByRole('button', { name: 'Close dialog' })
    expectTargetSize(close, {
      token: '--sara-density-hit-target',
      source: { file: source, selector: '.close', appliedClass: styles.close },
    })
    await expectNoAxeViolations(document.body)
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await waitFor(() => expect(trigger).toHaveFocus())
  })

  it('keeps a non-portalled popover in a nested dialog scope', async () => {
    render(
      <Dialog defaultOpen>
        <DialogContent title="Outer dialog" closeLabel="Close outer dialog">
          <Dialog>
            <DialogTrigger>Open nested dialog</DialogTrigger>
            <DialogContent title="Nested dialog" closeLabel="Close nested dialog">
              <Popover>
                <PopoverTrigger>Open nested options</PopoverTrigger>
                <PopoverContent portalled={false}>Nested options</PopoverContent>
              </Popover>
            </DialogContent>
          </Dialog>
        </DialogContent>
      </Dialog>
    )
    fireEvent.click(screen.getByRole('button', { name: 'Open nested dialog' }))
    await screen.findByRole('dialog', { name: 'Nested dialog' })
    fireEvent.click(screen.getByRole('button', { name: 'Open nested options' }))
    expect(await screen.findByText('Nested options')).toBeVisible()
    expect(screen.getByRole('dialog', { name: 'Nested dialog' })).toContainElement(
      screen.getByText('Nested options')
    )
  })
})
