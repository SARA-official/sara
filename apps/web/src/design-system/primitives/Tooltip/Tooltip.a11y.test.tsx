import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import { expectTargetSize, expectVisibleFocus } from '../../../../test/a11y/helpers'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from './Tooltip'
import styles from './Tooltip.a11y.module.css'

const source = 'src/design-system/primitives/Tooltip/Tooltip.a11y.module.css'

describe('Tooltip accessibility', () => {
  it('keeps supplementary text reachable from focus and dismissible with Escape', async () => {
    render(
      <TooltipProvider delayDuration={0}>
        <Tooltip>
          <TooltipTrigger>Explain status</TooltipTrigger>
          <TooltipContent>Supplementary status detail</TooltipContent>
        </Tooltip>
      </TooltipProvider>
    )
    const trigger = screen.getByRole('button', { name: 'Explain status' })
    expectTargetSize(trigger, {
      token: '--sara-density-hit-target',
      source: { file: source, selector: '.trigger', appliedClass: styles.trigger },
    })
    expectVisibleFocus(trigger, {
      widthToken: '--sara-border-width-focus',
      colorToken: '--sara-color-border-focus',
      source: { file: source, selector: '.trigger:focus-visible', appliedClass: styles.trigger },
    })
    trigger.focus()
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Supplementary status detail')
    await expectNoAxeViolations(document.body)
    fireEvent.keyDown(trigger, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull())
    expect(trigger).toHaveFocus()
  })

  it('dismisses supplementary text on outside pointer interaction', async () => {
    render(
      <TooltipProvider delayDuration={0}>
        <Tooltip>
          <TooltipTrigger>Explain outside behavior</TooltipTrigger>
          <TooltipContent>Outside-dismissible detail</TooltipContent>
        </Tooltip>
      </TooltipProvider>
    )

    const trigger = screen.getByRole('button', { name: 'Explain outside behavior' })
    trigger.focus()
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Outside-dismissible detail')
    fireEvent.pointerDown(document.body, { button: 0, pointerType: 'mouse' })
    await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull())
  })
})
