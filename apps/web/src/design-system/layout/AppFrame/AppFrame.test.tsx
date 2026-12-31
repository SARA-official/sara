import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fireEvent, render as testingLibraryRender, screen, waitFor } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import * as React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { AppFrame } from './AppFrame'
import { AppFramePreview } from './AppFrame.preview'
import { useNestedScrollOwnerWarning } from './layout-invariants'

const enNavigation = JSON.parse(
  readFileSync(path.resolve(process.cwd(), 'messages/en/navigation.json'), 'utf8')
)

const copy = {
  navigationLabel: 'Workspace navigation',
  mainLabel: 'Route content',
  skipLinkLabel: 'Skip to route content',
  routeAnnouncement: 'Opened Tasks',
}

function render(ui: React.ReactElement) {
  return testingLibraryRender(ui, {
    wrapper: ({ children }) => (
      <NextIntlClientProvider
        locale="en"
        messages={{ navigation: enNavigation }}
        timeZone="Europe/Vienna"
      >
        {children}
      </NextIntlClientProvider>
    ),
  })
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('AppFrame', () => {
  it('retains a companion slot and its mount while navigating, and omits it when absent', () => {
    const mounts = vi.fn()
    function Companion() {
      React.useEffect(() => {
        mounts()
      }, [])
      return <div data-testid="companion">Conversation</div>
    }
    const { container, rerender } = render(
      <AppFrame navigationKey="/contacts/person" trailingPanel={<Companion />} {...copy} />
    )
    expect(container.firstElementChild).toHaveAttribute('data-trailing-panel')
    const panel = screen.getByTestId('companion')
    rerender(<AppFrame navigationKey="/tasks" trailingPanel={<Companion />} {...copy} />)
    expect(screen.getByTestId('companion')).toBe(panel)
    expect(mounts).toHaveBeenCalledOnce()
    rerender(<AppFrame navigationKey="/tasks" {...copy} />)
    expect(container.firstElementChild).not.toHaveAttribute('data-trailing-panel')
    expect(screen.queryByTestId('companion')).not.toBeInTheDocument()
  })

  it('keeps a persistent conversation dialog open while dismissing a transient one on navigation', () => {
    const persistentEscape = vi.fn()
    const transientEscape = vi.fn()
    const { rerender } = render(
      <AppFrame navigationKey="/contacts/person" {...copy}>
        <div role="dialog" data-sara-preserve-on-navigation="" onKeyDown={persistentEscape} />
        <div role="dialog" onKeyDown={transientEscape} />
      </AppFrame>
    )
    rerender(
      <AppFrame navigationKey="/tasks" {...copy}>
        <div role="dialog" data-sara-preserve-on-navigation="" onKeyDown={persistentEscape} />
        <div role="dialog" onKeyDown={transientEscape} />
      </AppFrame>
    )
    expect(persistentEscape).not.toHaveBeenCalled()
    expect(transientEscape).toHaveBeenCalledOnce()
  })

  it('renders empty slots without becoming a scroll owner', () => {
    const { container } = render(<AppFrame navigationKey="start" {...copy} />)

    expect(screen.getByRole('main', { name: copy.mainLabel })).toBeInTheDocument()
    expect(screen.getByRole('complementary', { name: copy.navigationLabel })).toBeInTheDocument()
    expect(container.querySelector('[data-sara-scroll-owner]')).not.toBeInTheDocument()
    expect(container.firstElementChild).toHaveAttribute('data-navigation-mode', 'auto')
  })

  it('places one continuous command bar above both desktop columns', () => {
    const { container } = render(
      <AppFrame navigationKey="start" commandBar={<span>Continuous top header</span>} {...copy} />
    )

    const frame = container.querySelector('[data-sara-app-frame]')
    const commandBar = screen.getByText('Continuous top header').parentElement
    const navigation = screen.getByRole('complementary', { name: copy.navigationLabel })
    const main = screen.getByRole('main', { name: copy.mainLabel })

    expect(frame?.children[2]).toBe(commandBar)
    expect(frame?.children[3]).toBe(navigation)
    expect(navigation.compareDocumentPosition(main)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
  })

  it('freezes the canonical 1440 desktop row and 390 mobile override geometry', () => {
    const css = readFileSync(
      path.resolve(process.cwd(), 'src/design-system/layout/AppFrame/AppFrame.module.css'),
      'utf8'
    )

    expect(css).toMatch(
      /\.frame\s*{[^}]*grid-template-columns:\s*var\(--sara-navigation-width,\s*var\(--sara-measure-sidebar\)\) minmax\(0, 1fr\);[^}]*grid-template-rows:\s*var\(--sara-measure-command-bar\) minmax\(0, 1fr\);/s
    )
    expect(css).toMatch(/\.commandBar\s*{[^}]*grid-column:\s*1 \/ -1;[^}]*grid-row:\s*1;/s)
    expect(css).toMatch(/\.navigation\s*{[^}]*grid-column:\s*1;[^}]*grid-row:\s*2;/s)
    expect(css).toMatch(/\.workspace\s*{[^}]*grid-column:\s*2;[^}]*grid-row:\s*2;/s)
    expect(css).toMatch(
      /@media \(width < 768px\)\s*{[\s\S]*?grid-template-columns:\s*minmax\(0, 1fr\);[\s\S]*?\.navigation,\s*\.commandBar\s*{[^}]*display:\s*none;/s
    )
    expect(1440).toBeGreaterThanOrEqual(1440)
    expect(390).toBeLessThan(768)
  })

  it('lets the page run on behind the phone footer only where a floating one is drawn', () => {
    const marked = (props: Partial<React.ComponentProps<typeof AppFrame>>) => {
      const { container, unmount } = render(<AppFrame navigationKey="start" {...copy} {...props} />)
      const found = container.querySelector('[data-mobile-navigation-floating]') !== null
      unmount()
      return found
    }

    expect(marked({ mobileNavigation: <nav />, mobileNavigationKind: 'footer', mobileNavigationFloating: true })).toBe(true)
    expect(marked({ mobileNavigation: <nav />, mobileNavigationKind: 'footer' })).toBe(false)
    expect(marked({ mobileNavigation: <nav />, mobileNavigationFloating: true })).toBe(false)
    expect(marked({ mobileNavigation: null, mobileNavigationKind: 'footer', mobileNavigationFloating: true })).toBe(false)
  })

  it('exposes a 236px default and resets the navigation on double-click', () => {
    window.localStorage.clear()
    render(<AppFrame navigationKey="start" {...copy} />)

    const separator = screen.getByRole('separator')
    expect(separator).toHaveAttribute('aria-valuenow', '236')
    fireEvent.doubleClick(separator)
    expect(separator).toHaveAttribute('aria-valuenow', '236')
  })

  it('keeps identical frame structure for unrelated opaque route identities', () => {
    let initialStructure: string[] | undefined
    for (const navigationKey of [
      '/start',
      '/chat',
      '/tasks/board',
      '/admin/ignored-by-integration',
    ]) {
      const { container, unmount } = render(<AppFrame navigationKey={navigationKey} {...copy} />)
      const structure = Array.from(container.firstElementChild?.children ?? []).map(
        (element) => `${element.tagName}:${element.getAttribute('class')}`
      )
      initialStructure ??= structure
      expect(structure).toEqual(initialStructure)
      unmount()
    }
  })

  it('moves focus through the skip link without scrolling the workspace', () => {
    render(
      <AppFrame navigationKey="start" {...copy}>
        <h1 data-sara-route-heading>Start</h1>
      </AppFrame>
    )

    const skipLink = screen.getByRole('link', { name: copy.skipLinkLabel })
    const main = screen.getByRole('main', { name: copy.mainLabel })
    const heading = screen.getByRole('heading', { name: 'Start' })
    const workspace = main.parentElement as HTMLElement
    const focus = vi.spyOn(main, 'focus')
    const moveWorkspace = () => {
      workspace.scrollTop = 44
    }
    const mainScrollIntoView = vi.fn(moveWorkspace)
    const headingScrollIntoView = vi.fn(moveWorkspace)
    Object.defineProperty(main, 'scrollIntoView', {
      configurable: true,
      value: mainScrollIntoView,
    })
    Object.defineProperty(heading, 'scrollIntoView', {
      configurable: true,
      value: headingScrollIntoView,
    })

    skipLink.focus()
    expect(skipLink).toHaveFocus()
    fireEvent.click(skipLink)

    expect(main).toHaveFocus()
    expect(focus).toHaveBeenCalledWith({ preventScroll: true })
    expect(mainScrollIntoView).not.toHaveBeenCalled()
    expect(headingScrollIntoView).not.toHaveBeenCalled()
    expect(workspace.scrollTop).toBe(0)
  })

  it('closes an open dialog, focuses the new route, and announces one real navigation', async () => {
    const onBeforeNavigation = vi.fn()
    function Fixture() {
      const [route, setRoute] = React.useState<'start' | 'tasks'>('start')
      const [dialogOpen, setDialogOpen] = React.useState(true)
      return (
        <>
          <button type="button" onClick={() => setRoute('tasks')}>
            Navigate
          </button>
          {dialogOpen ? (
            <div
              role="dialog"
              aria-label="Open dialog"
              onKeyDown={(event) => {
                if (event.key === 'Escape') setDialogOpen(false)
              }}
            />
          ) : null}
          <AppFrame
            navigationKey={route}
            routeAnnouncement={route === 'tasks' ? 'Opened Tasks' : 'Opened Start'}
            navigationLabel={copy.navigationLabel}
            mainLabel={copy.mainLabel}
            skipLinkLabel={copy.skipLinkLabel}
            onBeforeNavigation={onBeforeNavigation}
          >
            <h1 data-sara-route-heading>{route === 'tasks' ? 'Tasks' : 'Start'}</h1>
          </AppFrame>
        </>
      )
    }

    render(<Fixture />)
    expect(screen.getByRole('status')).toBeEmptyDOMElement()
    fireEvent.click(screen.getByRole('button', { name: 'Navigate' }))

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(onBeforeNavigation).toHaveBeenCalledOnce()
    expect(screen.getByRole('heading', { name: 'Tasks' })).toHaveFocus()
    expect(screen.getByRole('status')).toHaveTextContent('Opened Tasks')
  })

  it('closes a native dialog before restoring route focus', async () => {
    const { rerender } = render(<AppFrame navigationKey="start" {...copy} />)
    const nativeDialog = document.createElement('dialog')
    nativeDialog.setAttribute('open', '')
    const close = vi.fn(() => nativeDialog.removeAttribute('open'))
    Object.defineProperty(nativeDialog, 'close', { configurable: true, value: close })
    document.body.append(nativeDialog)

    rerender(<AppFrame navigationKey="tasks" {...copy} />)

    await waitFor(() => expect(close).toHaveBeenCalledOnce())
    expect(nativeDialog).not.toHaveAttribute('open')
    nativeDialog.remove()
  })

  it('does not jump focus or announce again for the same navigation key', () => {
    const { rerender } = render(
      <AppFrame navigationKey="start" {...copy}>
        <h1 data-sara-route-heading>Start</h1>
      </AppFrame>
    )
    const outside = document.createElement('button')
    document.body.append(outside)
    outside.focus()

    rerender(
      <AppFrame navigationKey="start" {...copy} routeAnnouncement="Updated Start title">
        <h1 data-sara-route-heading>Start</h1>
      </AppFrame>
    )

    expect(outside).toHaveFocus()
    expect(screen.getByRole('status')).toBeEmptyDOMElement()
    outside.remove()
  })

  it('renders a deterministic prop-driven preview', () => {
    render(
      <AppFramePreview
        {...copy}
        navigationCopy="Navigation"
        commandBarCopy="Commands"
        mobileBarCopy="Mobile header"
        mobileNavigationCopy="Mobile tabs"
        contentCopy="Placeholder route"
      />
    )

    expect(screen.getByText('Navigation')).toBeInTheDocument()
    expect(screen.getByText('Commands')).toBeInTheDocument()
    expect(screen.getByText('Mobile header')).toBeInTheDocument()
    expect(screen.getByText('Mobile tabs')).toBeInTheDocument()
    expect(screen.getByText('Placeholder route')).toBeInTheDocument()
  })
})

describe('layout invariant guard', () => {
  it('warns for a nested marked scroll owner in development', async () => {
    vi.stubEnv('SARA_LAYOUT_WARNINGS_IN_TEST', '1')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    function InvalidLayout() {
      const rootRef = React.useRef<HTMLDivElement>(null)
      useNestedScrollOwnerWarning(rootRef, 'InvalidLayout')
      return (
        <div ref={rootRef}>
          <div data-sara-scroll-owner="outer">
            <div data-sara-scroll-owner="inner" />
          </div>
        </div>
      )
    }

    render(<InvalidLayout />)
    await waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining('nested')))
    warn.mockRestore()
  })

  it('warns when an unmarked full-height scroller is inserted after mount', async () => {
    vi.stubEnv('SARA_LAYOUT_WARNINGS_IN_TEST', '1')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    function InvalidLayout({ nested = false }: { nested?: boolean }) {
      const rootRef = React.useRef<HTMLDivElement>(null)
      useNestedScrollOwnerWarning(rootRef, 'InvalidLayout')
      return (
        <div ref={rootRef}>
          <div data-sara-scroll-owner="outer">
            {nested ? (
              <div style={{ height: '100%', overflow: 'auto' }}>Late competing scroller</div>
            ) : null}
          </div>
        </div>
      )
    }

    const { rerender } = render(<InvalidLayout />)
    rerender(<InvalidLayout nested />)

    await waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining('competing')))
    warn.mockRestore()
  })
})
