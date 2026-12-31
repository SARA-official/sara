import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'

import { Button } from '../Button'
import buttonStyles from '../Button/Button.module.css'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from './Tooltip'

describe('Tooltip', () => {
  it('shows supplementary content on keyboard focus and closes on Escape', async () => {
    render(
      <TooltipProvider delayDuration={0}>
        <Tooltip>
          <TooltipTrigger>Explain status</TooltipTrigger>
          <TooltipContent>Supplementary status detail</TooltipContent>
        </Tooltip>
      </TooltipProvider>
    )

    const trigger = screen.getByRole('button', { name: 'Explain status' })
    trigger.focus()
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Supplementary status detail')
    fireEvent.keyDown(trigger, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument())
    expect(trigger).toHaveFocus()
  })

  it('keeps tooltip content non-interactive', async () => {
    render(
      <TooltipProvider delayDuration={0}>
        <Tooltip defaultOpen>
          <TooltipTrigger>Show hint</TooltipTrigger>
          <TooltipContent>Hint only</TooltipContent>
        </Tooltip>
      </TooltipProvider>
    )

    await screen.findByRole('tooltip')
    const content = document.querySelector<HTMLElement>('.sara-tooltip__content')
    expect(content).toHaveTextContent('Hint only')
  })

  it('paints nothing for a bare trigger', () => {
    render(
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger appearance="bare">Bare</TooltipTrigger>
          <TooltipContent>Hint</TooltipContent>
        </Tooltip>
      </TooltipProvider>
    )
    expect(screen.getByText('Bare')).toHaveAttribute('data-trigger-appearance', 'bare')
  })

  // Trigger ownership matrix (decided 2026-11-13). The trigger adds no frame, size or padding; each cell takes
  // border-width, min-height and padding-inline from the Button it wraps. Expected at size md:
  //   ghost     1px transparent border | min-height 44px | padding-inline 16px
  //   secondary 1px coloured border    | min-height 44px | padding-inline 16px
  //   primary   1px filled border      | min-height 44px | padding-inline 16px
  it.each(['ghost', 'secondary', 'primary'] as const)('lets a %s Button own the look of the trigger', (variant) => {
    render(
      <TooltipProvider><Tooltip>
        <TooltipTrigger asChild>
          <Button variant={variant}>Matrix</Button>
        </TooltipTrigger>
        <TooltipContent>Hint</TooltipContent>
      </Tooltip></TooltipProvider>
    )
    const trigger = screen.getByRole('button', { name: 'Matrix' })
    const variantClass = {
      ghost: buttonStyles.variantGhost,
      secondary: buttonStyles.variantSecondary,
      primary: buttonStyles.variantPrimary,
    }[variant]
    expect(trigger).toHaveClass('sara-tooltip__trigger', buttonStyles.button, variantClass, buttonStyles.sizeMd)
    expect(trigger).not.toHaveAttribute('data-trigger-appearance')
    const css = readFileSync(path.resolve(process.cwd(), 'src/design-system/primitives/Tooltip/Tooltip.css'), 'utf8')
    const ownDeclarations = [...css.matchAll(/([^{}]*__trigger[^{}]*)\{([^}]*)\}/g)].map((match) => match[2]).join('\n')
    expect(ownDeclarations).not.toMatch(/min-(block|inline)-size|padding|border-width|border:\s*var|block-size:/)
  })
})
