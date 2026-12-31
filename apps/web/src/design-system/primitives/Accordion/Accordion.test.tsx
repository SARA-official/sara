import { readFileSync } from 'node:fs'
import path from 'node:path'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createRef } from 'react'
import { describe, expect, it } from 'vitest'

import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from './Accordion'
import { AccordionPreview } from './Accordion.preview'

const accordionCss = readFileSync(
  path.resolve(process.cwd(), 'src/design-system/primitives/Accordion/Accordion.module.css'),
  'utf8'
)

function renderAccordion(type: 'single' | 'multiple' = 'single') {
  return render(
    type === 'single' ? (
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
    ) : (
      <Accordion type="multiple" defaultValue={['first']}>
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
  )
}

describe('Accordion', () => {
  it('uses the existing density row-gap token for trigger block padding', () => {
    expect(accordionCss).toMatch(
      /\.trigger\s*\{[^}]*padding:\s*calc\(var\(--sara-density-row-gap\) \/ 2\) var\(--sara-space-2\)/s
    )
    expect(accordionCss).not.toContain('--sara-density-control-padding-block')
  })

  it('exposes expanded state and toggles a single item', async () => {
    const user = userEvent.setup()
    renderAccordion()
    const first = screen.getByRole('button', { name: 'First question' })
    const second = screen.getByRole('button', { name: 'Second question' })

    expect(first).toHaveAttribute('aria-expanded', 'true')
    expect(first.querySelector('[data-state-shape="expanded:chevron"]')).toBeInTheDocument()
    await user.click(second)

    expect(first).toHaveAttribute('aria-expanded', 'false')
    expect(second).toHaveAttribute('aria-expanded', 'true')
  })

  it('preserves the multiple-selection root API', async () => {
    const user = userEvent.setup()
    renderAccordion('multiple')
    const first = screen.getByRole('button', { name: 'First question' })
    const second = screen.getByRole('button', { name: 'Second question' })

    await user.click(second)

    expect(first).toHaveAttribute('aria-expanded', 'true')
    expect(second).toHaveAttribute('aria-expanded', 'true')
  })

  it('supports Radix arrow, Home, and End navigation while skipping disabled items', async () => {
    const user = userEvent.setup()
    render(
      <Accordion type="multiple">
        <AccordionItem value="first">
          <AccordionTrigger>First question</AccordionTrigger>
          <AccordionContent>First answer</AccordionContent>
        </AccordionItem>
        <AccordionItem value="disabled" disabled>
          <AccordionTrigger>Disabled question</AccordionTrigger>
          <AccordionContent>Disabled answer</AccordionContent>
        </AccordionItem>
        <AccordionItem value="last">
          <AccordionTrigger>Last question</AccordionTrigger>
          <AccordionContent>Last answer</AccordionContent>
        </AccordionItem>
      </Accordion>
    )
    const first = screen.getByRole('button', { name: 'First question' })
    const last = screen.getByRole('button', { name: 'Last question' })

    first.focus()
    await user.keyboard('{ArrowDown}')
    expect(last).toHaveFocus()
    await user.keyboard('{Home}')
    expect(first).toHaveFocus()
    await user.keyboard('{End}')
    expect(last).toHaveFocus()
  })

  it('forwards refs, data attributes, and consumer classes last', () => {
    const rootRef = createRef<HTMLDivElement>()
    const triggerRef = createRef<HTMLButtonElement>()
    render(
      <Accordion ref={rootRef} type="single" className="root-consumer" data-testid="root">
        <AccordionItem value="first" className="item-consumer" data-testid="item">
          <AccordionTrigger ref={triggerRef} className="trigger-consumer" data-testid="trigger">
            First question
          </AccordionTrigger>
          <AccordionContent className="content-consumer" data-testid="content">
            First answer
          </AccordionContent>
        </AccordionItem>
      </Accordion>
    )

    expect(rootRef.current).toBe(screen.getByTestId('root'))
    expect(rootRef.current?.className.split(' ').at(-1)).toBe('root-consumer')
    expect(screen.getByTestId('item').className.split(' ').at(-1)).toBe('item-consumer')
    expect(triggerRef.current).toBe(screen.getByTestId('trigger'))
    expect(triggerRef.current?.className.split(' ').at(-1)).toBe('trigger-consumer')
    expect(screen.getByTestId('content').className.split(' ').at(-1)).toBe('content-consumer')
  })

  it('renders copy-complete single, multiple, and disabled preview examples', () => {
    render(
      <AccordionPreview
        singleLabel="Single disclosure"
        multipleLabel="Multiple disclosures"
        disabledLabel="Unavailable disclosures"
        items={[{ value: 'first', trigger: 'First question', content: 'First answer' }]}
      />
    )

    expect(screen.getByRole('region', { name: 'Single disclosure' })).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Multiple disclosures' })).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Unavailable disclosures' })).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: 'First question' })).toHaveLength(3)
  })
})
