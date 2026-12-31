import { render, screen } from '@testing-library/react'
import * as React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import { expectAccessibleName, expectKeyboardOperable } from '../../../../test/a11y/helpers'
import { SplitLayout } from './SplitLayout'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('SplitLayout accessibility', () => {
  it('names both scrolling regions and exposes a keyboard-operable close action', async () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn().mockImplementation((media: string) => ({
        matches: media === '(width < 768px)',
        media,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }))
    )

    function Fixture() {
      const [open, setOpen] = React.useState(true)
      return (
        <SplitLayout
          primary={<button type="button">Open record</button>}
          secondary={<a href="#source">Source record</a>}
          primaryLabel="Primary workspace"
          secondaryLabel="Sources"
          secondaryOpen={open}
          closeSecondaryLabel="Close sources"
          onSecondaryClose={() => setOpen(false)}
        />
      )
    }

    render(<Fixture />)

    expect(screen.getByRole('dialog', { name: 'Sources' })).toBeInTheDocument()
    expectAccessibleName(screen.getByRole('region', { name: 'Sources' }))

    const closeAction = screen.getByRole('button', { name: 'Close sources' })
    expectKeyboardOperable(closeAction)

    await expectNoAxeViolations(document.body)
  })
})
