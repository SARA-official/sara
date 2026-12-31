import { render, screen } from '@testing-library/react'
import { describe, it } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import { expectMotionRespected } from '../../../../test/a11y/helpers'
import { Skeleton } from './Skeleton'

describe('Skeleton accessibility', () => {
  it('stays decorative inside a named busy region', async () => {
    document.documentElement.setAttribute('data-reduced-motion', 'always')
    const { container } = render(
      <section aria-label="Loading records" aria-busy="true">
        <Skeleton data-testid="skeleton" />
      </section>
    )
    await expectNoAxeViolations(container)
    expectMotionRespected(screen.getByTestId('skeleton'))
    document.documentElement.removeAttribute('data-reduced-motion')
  })
})
