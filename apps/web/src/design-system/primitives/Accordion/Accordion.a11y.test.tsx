import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import {
  expectAccessibleName,
  expectTargetSize,
  expectVisibleFocus,
} from '../../../../test/a11y/helpers'
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from './Accordion'
import styles from './Accordion.module.css'

const source = 'src/design-system/primitives/Accordion/Accordion.module.css'

describe('Accordion accessibility', () => {
  it('provides named 44px heading buttons with visible token focus', async () => {
    const { container } = render(
      <Accordion type="single" collapsible defaultValue="first">
        <AccordionItem value="first">
          <AccordionTrigger>First question</AccordionTrigger>
          <AccordionContent>First answer</AccordionContent>
        </AccordionItem>
        <AccordionItem value="second">
          <AccordionTrigger>Second question</AccordionTrigger>
          <AccordionContent>Second answer</AccordionContent>
        </AccordionItem>
      </Accordion>
    )

    for (const trigger of screen.getAllByRole('button')) {
      expectAccessibleName(trigger)
      expectTargetSize(trigger, {
        min: 44,
        token: '--sara-control-height-lg',
        source: { file: source, selector: '.trigger', appliedClass: styles.trigger },
      })
      expectVisibleFocus(trigger, {
        widthToken: '--sara-border-width-focus',
        colorToken: '--sara-color-border-focus',
        source: {
          file: source,
          selector: '.trigger:focus-visible',
          appliedClass: styles.trigger,
        },
      })
    }

    await expectNoAxeViolations(container)
  })

  it('supports keyboard traversal and Space activation without trapping focus', async () => {
    const user = userEvent.setup()
    render(
      <Accordion type="single" collapsible>
        <AccordionItem value="first">
          <AccordionTrigger>First question</AccordionTrigger>
          <AccordionContent>First answer</AccordionContent>
        </AccordionItem>
        <AccordionItem value="second">
          <AccordionTrigger>Second question</AccordionTrigger>
          <AccordionContent>Second answer</AccordionContent>
        </AccordionItem>
      </Accordion>
    )
    const first = screen.getByRole('button', { name: 'First question' })
    const second = screen.getByRole('button', { name: 'Second question' })

    first.focus()
    fireEvent.keyDown(first, { key: 'ArrowDown' })
    expect(second).toHaveFocus()
    await user.keyboard(' ')
    expect(second).toHaveAttribute('aria-expanded', 'true')
    expect(fireEvent.keyDown(second, { key: 'Tab' })).toBe(true)
  })
})
