import { render, screen } from '@testing-library/react'
import { describe, it } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import { expectAccessibleName, expectVisibleFocus } from '../../../../test/a11y/helpers'
import { DocumentLayout } from './DocumentLayout'

const source = 'src/design-system/layout/DocumentLayout/DocumentLayout.module.css'

describe('DocumentLayout accessibility', () => {
  it('names its scrolling region and provides visible keyboard focus', async () => {
    const { container } = render(
      <DocumentLayout scrollRegionLabel="Document content">
        <h1>Profile</h1>
      </DocumentLayout>
    )
    const region = screen.getByRole('region', { name: 'Document content' })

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
