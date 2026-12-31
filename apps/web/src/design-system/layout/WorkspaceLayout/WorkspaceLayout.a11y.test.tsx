import { render, screen } from '@testing-library/react'
import { describe, it } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import { expectAccessibleName, expectVisibleFocus } from '../../../../test/a11y/helpers'
import { WorkspaceLayout } from './WorkspaceLayout'

const source = 'src/design-system/layout/WorkspaceLayout/WorkspaceLayout.module.css'

describe('WorkspaceLayout accessibility', () => {
  it('names its scrolling region and provides visible keyboard focus', async () => {
    const { container } = render(
      <WorkspaceLayout scrollRegionLabel="Task workspace">
        <h1>Tasks</h1>
      </WorkspaceLayout>
    )
    const region = screen.getByRole('region', { name: 'Task workspace' })

    expectAccessibleName(region)
    expectVisibleFocus(region, {
      widthToken: '--sara-border-width-focus',
      colorToken: '--sara-color-border-focus',
      source: {
        file: source,
        selector: '.scrollOwner:focus-visible',
        appliedClass: region.className,
      },
    })
    await expectNoAxeViolations(container)
  })
})
