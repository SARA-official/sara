import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import { expectNotColorOnly } from '../../../../test/a11y/helpers'
import { Progress } from './Progress'

describe('Progress accessibility', () => {
  it('pairs the indicator with localized status text', async () => {
    const { container } = render(
      <Progress label="Upload" statusText="4 of 10 files" value={4} max={10} />
    )
    await expectNoAxeViolations(container)
    expect(() => expectNotColorOnly(screen.getByRole('progressbar'), 'determinate')).not.toThrow()
  })
})
