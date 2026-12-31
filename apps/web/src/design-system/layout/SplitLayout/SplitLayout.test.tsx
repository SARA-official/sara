import { readFileSync } from 'node:fs'
import path from 'node:path'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import * as React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { SPLIT_LAYOUT_TYPE, SplitLayout } from './SplitLayout'
import { SplitLayoutPreview } from './SplitLayout.preview'

const splitLayoutCss = readFileSync(
  path.resolve(process.cwd(), 'src/design-system/layout/SplitLayout/SplitLayout.module.css'),
  'utf8'
)

const baseProps = {
  primary: <button type="button">Primary action</button>,
  secondary: <button type="button">Secondary action</button>,
  primaryLabel: 'Primary workspace',
  secondaryLabel: 'Sources',
  secondaryOpen: true,
  closeSecondaryLabel: 'Close sources',
  onSecondaryClose: vi.fn(),
}

function useMobileViewport(): void {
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
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('SplitLayout', () => {
  it('assigns one independent scrolling owner to each pane', () => {
    const { container } = render(<SplitLayout {...baseProps} />)

    expect(container.firstElementChild).toHaveAttribute('data-sara-layout', SPLIT_LAYOUT_TYPE)
    expect(screen.getByRole('region', { name: 'Primary workspace' })).toHaveAttribute(
      'data-sara-scroll-owner',
      'split-primary'
    )
    expect(screen.getByRole('region', { name: 'Sources' })).toHaveAttribute(
      'data-sara-scroll-owner',
      'split-secondary'
    )
  })

  it('marks the existing primary owner only while opted-in scrolling is active', () => {
    vi.useFakeTimers()
    render(<SplitLayout {...baseProps} mobileScrollFeedback />)

    const primary = screen.getByRole('region', { name: 'Primary workspace' })
    expect(primary).toHaveAttribute('data-sara-scroll-owner', 'split-primary')
    expect(primary).not.toHaveAttribute('data-primary-scrolling')

    fireEvent.scroll(primary)
    expect(primary).toHaveAttribute('data-primary-scrolling', 'true')

    act(() => vi.advanceTimersByTime(700))
    expect(primary).not.toHaveAttribute('data-primary-scrolling')
  })

  it('publishes upward, downward, and tail movement from the same mobile scroll owner', () => {
    render(<SplitLayout {...baseProps} mobileScrollFeedback />)

    const primary = screen.getByRole('region', { name: 'Primary workspace' })
    Object.defineProperties(primary, {
      clientHeight: { configurable: true, value: 400 },
      scrollHeight: { configurable: true, value: 1_000 },
      scrollTop: { configurable: true, value: 600, writable: true },
    })

    expect(primary).toHaveAttribute('data-primary-scroll-direction', 'tail')

    fireEvent.pointerDown(primary)
    primary.scrollTop = 500
    fireEvent.scroll(primary)
    expect(primary).toHaveAttribute('data-primary-scroll-direction', 'up')

    primary.scrollTop = 540
    fireEvent.scroll(primary)
    expect(primary).toHaveAttribute('data-primary-scroll-direction', 'down')

    primary.scrollTop = 596
    fireEvent.scroll(primary)
    expect(primary).toHaveAttribute('data-primary-scroll-direction', 'tail')
  })

  it('keeps the primary pane available when the secondary pane is empty', () => {
    render(<SplitLayout {...baseProps} secondary={null} />)

    expect(screen.getByRole('region', { name: 'Primary workspace' })).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Sources' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Close sources' })).not.toBeInTheDocument()
  })

  it('uses a modal mobile sheet and restores focus after closing it', async () => {
    useMobileViewport()

    function Fixture() {
      const [open, setOpen] = React.useState(false)
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            Open sources
          </button>
          <SplitLayout
            {...baseProps}
            secondaryOpen={open}
            onSecondaryClose={() => setOpen(false)}
          />
        </>
      )
    }

    render(<Fixture />)
    const trigger = screen.getByRole('button', { name: 'Open sources' })
    trigger.focus()
    expect(trigger).toHaveFocus()
    fireEvent.click(trigger)
    expect(await screen.findByRole('dialog', { name: 'Sources' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Close sources' }))
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Sources' })).not.toBeInTheDocument()
    )
    expect(trigger).toHaveFocus()
  })

  it('warns in development when a pane contains a competing owner', async () => {
    vi.stubEnv('SARA_LAYOUT_WARNINGS_IN_TEST', '1')
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    render(
      <SplitLayout
        {...baseProps}
        primary={<div data-sara-scroll-owner="nested-owner">Nested owner</div>}
      />
    )

    await waitFor(() => expect(warning).toHaveBeenCalled())
    warning.mockRestore()
  })

  it('warns when mobile portaled secondary content contains a competing owner', async () => {
    useMobileViewport()
    vi.stubEnv('SARA_LAYOUT_WARNINGS_IN_TEST', '1')
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    render(
      <SplitLayout
        {...baseProps}
        secondary={<div data-sara-scroll-owner="nested-mobile-owner">Nested owner</div>}
      />
    )

    await waitFor(() => expect(warning).toHaveBeenCalledWith(expect.stringContaining('nested')))
    warning.mockRestore()
  })

  it('keeps focused content inside its designated pane', () => {
    render(<SplitLayout {...baseProps} />)
    const action = screen.getByRole('button', { name: 'Primary action' })

    action.focus()

    expect(action).toHaveFocus()
    expect(action.closest('[data-sara-scroll-owner]')).toHaveAttribute(
      'data-sara-scroll-owner',
      'split-primary'
    )
  })

  it('freezes the designed desktop-overlay and mobile-sheet token contracts', () => {
    expect(splitLayoutCss).toMatch(/@media \(width < 1440px\) and \(width >= 768px\)/)
    expect(splitLayoutCss).toMatch(/z-index:\s*var\(--sara-z-sources-rail-overlay\)/)
    expect(splitLayoutCss).toMatch(/box-shadow:\s*var\(--sara-shadow-sources-rail-overlay\)/)
    expect(splitLayoutCss).toMatch(/@media \(width < 768px\)/)
    expect(splitLayoutCss).toMatch(
      /max-block-size:\s*var\(--sara-measure-mobile-sheet-max-block-size\)/
    )
    expect(splitLayoutCss).toMatch(/border-radius:\s*var\(--sara-radius-sheet\)/)
    expect(splitLayoutCss).toMatch(/background:\s*var\(--sara-sheet-scrim\)/)
    expect(splitLayoutCss).toMatch(/scroll-padding-block:\s*var\(--sara-space-16\)/)
    expect(splitLayoutCss).toContain(".primary[data-mobile-scroll-feedback='true']")
    expect(splitLayoutCss).toContain('hsl(var(--sara-color-human-attention) / 82%)')
    expect(splitLayoutCss).toContain('transition: background-color var(--sara-motion-fast)')
    expect(splitLayoutCss).toContain('@media (prefers-reduced-motion: reduce)')
  })

  it('renders deterministic German preview copy supplied by the caller', () => {
    render(
      <SplitLayoutPreview
        copy={{
          primaryLabel: 'Arbeitsbereich',
          secondaryLabel: 'Quellen',
          closeSecondaryLabel: 'Quellen schließen',
          primaryHeading: 'Vorgang',
          primaryBody: 'Der Inhalt bleibt erreichbar.',
          secondaryHeading: 'Quellen',
          secondaryBody: 'Zwei Belege sind verknüpft.',
        }}
      />
    )

    expect(screen.getByRole('region', { name: 'Arbeitsbereich' })).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Quellen' })).toBeInTheDocument()
  })
})
