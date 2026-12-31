import { readFileSync } from 'node:fs'
import path from 'node:path'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'

import { Button } from '../Button'
import buttonStyles from '../Button/Button.module.css'
import { Popover, PopoverContent, PopoverTrigger } from './Popover'

describe('Popover', () => {
  it('opens interactive content and restores focus after Escape', async () => {
    render(
      <Popover>
        <PopoverTrigger>Open options</PopoverTrigger>
        <PopoverContent>
          <button type="button">First option</button>
        </PopoverContent>
      </Popover>
    )

    const trigger = screen.getByRole('button', { name: 'Open options' })
    fireEvent.click(trigger)
    expect(await screen.findByRole('button', { name: 'First option' })).toBeVisible()
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await waitFor(() => expect(trigger).toHaveFocus())
  })

  it('can remain in a parent modal stacking scope', () => {
    render(
      <Popover defaultOpen>
        <PopoverTrigger>Open local options</PopoverTrigger>
        <PopoverContent portalled={false}>Local content</PopoverContent>
      </Popover>
    )

    expect(screen.getByText('Local content')).toHaveClass('sara-popover__content')
  })

  it('closes on outside interaction', async () => {
    render(
      <Popover>
        <PopoverTrigger>Open dismissible options</PopoverTrigger>
        <PopoverContent>Dismissible content</PopoverContent>
      </Popover>
    )

    fireEvent.click(screen.getByRole('button', { name: 'Open dismissible options' }))
    expect(await screen.findByText('Dismissible content')).toBeVisible()
    fireEvent.pointerDown(document.body, { button: 0, pointerType: 'mouse' })
    fireEvent.click(document.body)
    await waitFor(() => expect(screen.queryByText('Dismissible content')).not.toBeInTheDocument())
  })
  it('adds no hit target of its own for a bare trigger', () => {
    render(
      <Popover>
        <PopoverTrigger appearance="bare">Bare trigger</PopoverTrigger>
        <PopoverContent>Content</PopoverContent>
      </Popover>
    )
    expect(screen.getByRole('button', { name: 'Bare trigger' })).toHaveAttribute('data-trigger-appearance', 'bare')
  })

  it('preserves outside-touch cancellation and controlled state', async () => {
    const onOpenChange = vi.fn()
    const popover = (cancelOutside: boolean, open = true) => (
      <Popover open={open} onOpenChange={onOpenChange}>
        <PopoverTrigger>Controlled options</PopoverTrigger>
        <PopoverContent onInteractOutside={(event) => { if (cancelOutside) event.preventDefault() }}>
          Controlled content
        </PopoverContent>
      </Popover>
    )
    const { rerender } = render(popover(true))
    // Radix registers its document pointer listener on the next task.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    fireEvent.pointerDown(document.documentElement, { button: 0, pointerType: 'touch' })
    fireEvent.click(document.documentElement)
    expect(onOpenChange).not.toHaveBeenCalled()
    expect(screen.getByText('Controlled content')).toBeVisible()

    rerender(popover(false))
    fireEvent.pointerDown(document.documentElement, { button: 0, pointerType: 'touch' })
    fireEvent.click(document.documentElement)
    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(screen.getByText('Controlled content')).toBeVisible()
    rerender(popover(false, false))
    await waitFor(() => expect(screen.queryByText('Controlled content')).not.toBeInTheDocument())
  })

  // Trigger ownership matrix (decided 2026-11-13). The trigger adds no frame, size or padding; each cell takes
  // border-width, min-height and padding-inline from the Button it wraps. Expected at size md:
  //   ghost     1px transparent border | min-height 44px | padding-inline 16px
  //   secondary 1px coloured border    | min-height 44px | padding-inline 16px
  //   primary   1px filled border      | min-height 44px | padding-inline 16px
  it.each(['ghost', 'secondary', 'primary'] as const)('lets a %s Button own the look of the trigger', (variant) => {
    render(
      <Popover>
        <PopoverTrigger asChild>
          <Button variant={variant}>Matrix</Button>
        </PopoverTrigger>
        <PopoverContent>Content</PopoverContent>
      </Popover>
    )
    const trigger = screen.getByRole('button', { name: 'Matrix' })
    const variantClass = {
      ghost: buttonStyles.variantGhost,
      secondary: buttonStyles.variantSecondary,
      primary: buttonStyles.variantPrimary,
    }[variant]
    expect(trigger).toHaveClass('sara-popover__trigger', buttonStyles.button, variantClass, buttonStyles.sizeMd)
    expect(trigger).not.toHaveAttribute('data-trigger-appearance')
    const css = readFileSync(path.resolve(process.cwd(), 'src/design-system/primitives/Popover/Popover.css'), 'utf8')
    const ownDeclarations = [...css.matchAll(/([^{}]*__trigger[^{}]*)\{([^}]*)\}/g)].map((match) => match[2]).join('\n')
    expect(ownDeclarations).not.toMatch(/min-(block|inline)-size|padding|border-width|border:\s*var|block-size:/)
  })

  it('drops the inner padding only when flush is set', () => {
    render(
      <Popover open>
        <PopoverTrigger>Open</PopoverTrigger>
        <PopoverContent flush aria-label="Flush">
          <span>Body</span>
        </PopoverContent>
      </Popover>
    )
    expect(screen.getByRole('dialog', { name: 'Flush' })).toHaveAttribute('data-flush', 'true')
  })
})
