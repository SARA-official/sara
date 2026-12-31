import { render, screen } from '@testing-library/react'
import { describe, it } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import { expectAccessibleName, expectVisibleFocus } from '../../../../test/a11y/helpers'
import { CanvasLayout } from './CanvasLayout'

const source = 'src/design-system/layout/CanvasLayout/CanvasLayout.module.css'

describe('CanvasLayout accessibility', () => {
  it('names and focuses the canvas and inspector regions without axe violations', async () => {
    const { container } = render(
      <CanvasLayout
        canvas={<button type="button">Canvas node</button>}
        inspector={<button type="button">Edit selection</button>}
        canvasLabel="Workflow canvas"
        inspectorLabel="Selection inspector"
      />
    )

    const canvas = screen.getByRole('region', { name: 'Workflow canvas' })
    const inspector = screen.getByRole('region', { name: 'Selection inspector' })
    expectAccessibleName(canvas)
    expectAccessibleName(inspector)
    expectVisibleFocus(canvas, {
      widthToken: '--sara-border-width-focus',
      colorToken: '--sara-color-border-focus',
      source: {
        file: source,
        selector: '.canvas:focus-visible',
        appliedClass: canvas.className,
      },
    })

    await expectNoAxeViolations(container)
  })
})
