import { readFileSync } from 'node:fs'
import path from 'node:path'
import { render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { DocumentLayout, DOCUMENT_LAYOUT_TYPE } from './DocumentLayout'

const documentLayoutCss = readFileSync(
  path.resolve(process.cwd(), 'src/design-system/layout/DocumentLayout/DocumentLayout.module.css'),
  'utf8'
)

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('DocumentLayout', () => {
  it('declares one page scroll owner and accepts empty content', () => {
    const { container } = render(<DocumentLayout scrollRegionLabel="Document content" />)

    expect(container.firstElementChild).toHaveAttribute('data-sara-layout', DOCUMENT_LAYOUT_TYPE)
    expect(container.querySelectorAll('[data-sara-scroll-owner]')).toHaveLength(1)
    expect(screen.getByRole('region', { name: 'Document content' })).toHaveAttribute(
      'data-sara-scroll-owner',
      DOCUMENT_LAYOUT_TYPE
    )
  })

  it('reserves focus space when keyboard focus moves behind a sticky bar', () => {
    const { container } = render(
      <DocumentLayout
        scrollRegionLabel="Document content"
        stickyHeader={<span>Sticky controls</span>}
        bottomBar={<span>Document actions</span>}
      >
        <button type="button">Last action</button>
      </DocumentLayout>
    )

    const root = container.firstElementChild
    expect(root).toHaveAttribute('data-has-sticky-header', 'true')
    expect(root).toHaveAttribute('data-has-bottom-bar', 'true')
    const action = screen.getByRole('button', { name: 'Last action' })
    action.focus()
    expect(action).toHaveFocus()
    expect(action.closest('[data-sara-scroll-owner]')).toHaveAttribute(
      'data-sara-scroll-owner',
      DOCUMENT_LAYOUT_TYPE
    )
    expect(documentLayoutCss).toMatch(
      /scroll-padding-block-start:\s*calc\(var\(--sara-measure-command-bar\)/
    )
    expect(documentLayoutCss).toMatch(
      /scroll-padding-block-end:\s*calc\(var\(--sara-density-hit-target\)/
    )
  })

  it('pins the bottom bar after short content with a non-shrinking column contract', () => {
    render(
      <DocumentLayout
        scrollRegionLabel="Short document"
        bottomBar={<button type="button">Save document</button>}
      />
    )

    expect(screen.getByRole('button', { name: 'Save document' })).toBeInTheDocument()
    expect(documentLayoutCss).toMatch(
      /\.scrollOwner\s*\{[^}]*display:\s*flex[^}]*flex-direction:\s*column/s
    )
    expect(documentLayoutCss).toMatch(/\.content\s*\{[^}]*flex:\s*1 0 auto/s)
    expect(documentLayoutCss).toMatch(/\.stickyHeader,[\s\S]*?\.bottomBar\s*\{[^}]*flex:\s*none/s)
  })

  it('warns when consumer content introduces a competing full-height scroll owner', async () => {
    vi.stubEnv('SARA_LAYOUT_WARNINGS_IN_TEST', '1')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    render(
      <DocumentLayout scrollRegionLabel="Document content">
        <div data-sara-scroll-owner="consumer">Invalid nested owner</div>
      </DocumentLayout>
    )

    await waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining('nested')))
    warn.mockRestore()
  })
})
