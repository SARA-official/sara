import { fireEvent, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { SourcesRail, type SourcesRailProps } from '../SourcesRail'
import { makeSource, makeSources, renderWithChatMessages } from './render'

function railProps(overrides: Partial<SourcesRailProps> = {}): SourcesRailProps {
  return {
    sources: [],
    messageId: 'message-1',
    activeSourceId: null,
    onSelectSource: vi.fn(),
    onOpenPeek: vi.fn(),
    onClose: vi.fn(),
    isLoading: false,
    emptyReason: null,
    ...overrides,
  }
}

const mixedSources = [
  makeSource({ id: 'a', ordinal: 1, kind: 'email', title: 'Verlängerung Oktober 2025' }),
  makeSource({ id: 'b', ordinal: 2, kind: 'email', title: 'Kündigungsfrist 90 Tage' }),
  makeSource({ id: 'c', ordinal: 3, kind: 'file', title: 'Margen 2022–2024' }),
  makeSource({ id: 'd', ordinal: 14, kind: 'note', title: 'Telefonat Porto' }),
]

describe('SourcesRail — kind segment', () => {
  it('offers All, Emails, Files and Notes with their counts', () => {
    renderWithChatMessages(<SourcesRail {...railProps({ sources: mixedSources })} />)

    const segment = screen.getByRole('group', { name: 'Filter sources by kind' })
    const options = within(segment).getAllByRole('button')

    expect(options.map((option) => option.textContent)).toEqual([
      'All44 sources',
      'Emails22 sources',
      'Files11 source',
      'Notes11 source',
    ])
    expect(options[0]).toHaveAttribute('aria-pressed', 'true')
  })

  it('filters the rows to the selected kind and keeps All as the true total', () => {
    renderWithChatMessages(<SourcesRail {...railProps({ sources: mixedSources })} />)

    fireEvent.click(screen.getByRole('button', { name: /^Emails/ }))

    expect(screen.getAllByRole('listitem')).toHaveLength(2)
    expect(screen.getByText('Verlängerung Oktober 2025')).toBeInTheDocument()
    expect(screen.queryByText('Margen 2022–2024')).not.toBeInTheDocument()
    expect(screen.getByText('2 of 4 sources shown')).toBeInTheDocument()
  })

  it('closes the balance line with the full breakdown while All is selected', () => {
    renderWithChatMessages(<SourcesRail {...railProps({ sources: mixedSources })} />)

    expect(screen.getByText('4 sources · 2 emails · 1 file · 1 note')).toBeInTheDocument()
  })
})

describe('SourcesRail — rows', () => {
  it('renders the citation ordinal as #14 and never a lettered id', () => {
    renderWithChatMessages(<SourcesRail {...railProps({ sources: mixedSources })} />)

    expect(screen.getByText('#14')).toBeInTheDocument()
    expect(screen.queryByText('S14')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Source 14/ })).toBeInTheDocument()
  })

  it('keeps the rows in citation order', () => {
    renderWithChatMessages(<SourcesRail {...railProps({ sources: mixedSources })} />)

    const ordinals = screen
      .getAllByRole('listitem')
      .map((row) => within(row).getByText(/^#/).textContent)

    expect(ordinals).toEqual(['#1', '#2', '#3', '#14'])
  })

  it('selects the source and opens the peek from one activation', () => {
    const onSelectSource = vi.fn()
    const onOpenPeek = vi.fn()
    renderWithChatMessages(
      <SourcesRail {...railProps({ sources: mixedSources, onSelectSource, onOpenPeek })} />
    )

    fireEvent.click(screen.getByRole('button', { name: /Source 14/ }))

    expect(onSelectSource).toHaveBeenCalledWith('d')
    expect(onOpenPeek).toHaveBeenCalledWith('d')
  })

  it('names a source the backend recorded as a gap', () => {
    renderWithChatMessages(
      <SourcesRail
        {...railProps({
          sources: [makeSource({ id: 'x', ordinal: 4, purpose: 'limitation', title: 'Porto' })],
        })}
      />
    )

    expect(screen.getByText('Not reachable')).toBeInTheDocument()
  })

  it('shows the stored excerpt verbatim and does not translate it with the chrome', () => {
    const source = makeSource({
      id: 'quote',
      ordinal: 6,
      excerpt: 'Die Instandhaltung geht mit dieser Verlängerung auf Sie über.',
    })

    const english = renderWithChatMessages(<SourcesRail {...railProps({ sources: [source] })} />)
    const englishExcerpt = screen.getByText(/Die Instandhaltung/).textContent
    english.unmount()

    renderWithChatMessages(<SourcesRail {...railProps({ sources: [source] })} />, { locale: 'de' })

    expect(screen.getByText(/Die Instandhaltung/).textContent).toBe(englishExcerpt)
    expect(screen.getByRole('heading', { name: 'Quellen' })).toBeInTheDocument()
  })
})

describe('SourcesRail — reveal step', () => {
  it('offers +10 beyond the first page and reveals the next ten', () => {
    const onPrefetchMore = vi.fn()
    renderWithChatMessages(
      <SourcesRail {...railProps({ sources: makeSources(24), onPrefetchMore })} />
    )

    expect(screen.getAllByRole('listitem')).toHaveLength(10)
    const more = screen.getByRole('button', { name: 'Show 10 more sources' })
    expect(more).toHaveTextContent('+10')

    fireEvent.click(more)

    expect(screen.getAllByRole('listitem')).toHaveLength(20)
    expect(onPrefetchMore).toHaveBeenCalledWith(20)
    expect(screen.getByRole('button', { name: 'Show 4 more sources' })).toHaveTextContent('+4')
  })

  it('names what loads instead of the affordance while the next page is on its way', () => {
    renderWithChatMessages(
      <SourcesRail {...railProps({ sources: makeSources(24), isLoadingMore: true })} />
    )

    expect(screen.getByText('Loading 10 more sources')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Show 10 more/ })).not.toBeInTheDocument()
  })

  it('starts the window and the segment over when the rail moves to another turn', () => {
    const view = renderWithChatMessages(
      <SourcesRail {...railProps({ sources: makeSources(24), messageId: 'message-1' })} />
    )

    fireEvent.click(screen.getByRole('button', { name: 'Show 10 more sources' }))
    expect(screen.getAllByRole('listitem')).toHaveLength(20)

    view.rerender(
      <SourcesRail {...railProps({ sources: makeSources(24), messageId: 'message-2' })} />
    )

    expect(screen.getAllByRole('listitem')).toHaveLength(10)
  })
})

describe('SourcesRail — loading and empty', () => {
  it('names what loads beside a loader circle and shows no rows', () => {
    renderWithChatMessages(<SourcesRail {...railProps({ isLoading: true })} />)

    const status = screen.getByRole('status')
    expect(status).toHaveTextContent('Loading the sources for this answer')
    expect(status).toHaveAttribute('aria-busy', 'true')
    expect(screen.queryAllByRole('listitem')).toHaveLength(0)
  })

  it('renders the three empty reasons distinctly', () => {
    const noTurn = renderWithChatMessages(
      <SourcesRail {...railProps({ messageId: null, emptyReason: 'no_turn_selected' })} />
    )
    expect(screen.getByText('Select an answer to see the sources behind it.')).toBeInTheDocument()
    noTurn.unmount()

    const noSources = renderWithChatMessages(
      <SourcesRail {...railProps({ emptyReason: 'no_sources' })} />
    )
    expect(screen.getByText('This answer cites no sources.')).toBeInTheDocument()
    expect(screen.queryByText(/could not be sourced/)).not.toBeInTheDocument()
    noSources.unmount()

    renderWithChatMessages(
      <SourcesRail
        {...railProps({
          emptyReason: 'partial_coverage',
          sources: [
            makeSource({
              id: 'gap',
              ordinal: 2,
              purpose: 'limitation',
              title: 'Werkstattrechnungen Q1 2024',
              excerpt: 'Die Rechnungen aus Q1 haben wir damals per Post geschickt.',
            }),
          ],
        })}
      />
    )
    const panel = document.querySelector<HTMLElement>('[data-sara-chat-gap-panel]')
    expect(panel).not.toBeNull()
    expect(within(panel!).getByText('One thing could not be sourced')).toBeInTheDocument()
    expect(within(panel!).getByText('Werkstattrechnungen Q1 2024')).toBeInTheDocument()
    expect(
      within(panel!).getByText('Die Rechnungen aus Q1 haben wir damals per Post geschickt.')
    ).toBeInTheDocument()
  })

  it('offers one action on partial coverage, and only when the backend allows a retry', () => {
    const onRetryCoverage = vi.fn()
    const view = renderWithChatMessages(
      <SourcesRail {...railProps({ emptyReason: 'partial_coverage', onRetryCoverage })} />
    )

    fireEvent.click(screen.getByRole('button', { name: 'Try that step again' }))
    expect(onRetryCoverage).toHaveBeenCalledTimes(1)
    view.unmount()

    renderWithChatMessages(<SourcesRail {...railProps({ emptyReason: 'partial_coverage' })} />)
    expect(screen.queryByRole('button', { name: 'Try that step again' })).not.toBeInTheDocument()
  })

  it('closes the rail from its own control', () => {
    const onClose = vi.fn()
    renderWithChatMessages(<SourcesRail {...railProps({ onClose })} />)

    fireEvent.click(screen.getByRole('button', { name: 'Close sources' }))

    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
