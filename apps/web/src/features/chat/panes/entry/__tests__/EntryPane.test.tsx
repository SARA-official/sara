import { fireEvent, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { EntryPane, type EntryPaneProps } from '../EntryPane'
import { renderWithChatMessages, testStarters } from './render'

function entryProps(overrides: Partial<EntryPaneProps> = {}): EntryPaneProps {
  return {
    starters: [],
    onInsertStarter: vi.fn(),
    portraitSrc: null,
    ...overrides,
  }
}

describe('EntryPane — composition', () => {
  it('asks the headline as the pane heading and says nothing else', () => {
    const { container } = renderWithChatMessages(<EntryPane {...entryProps()} />)

    const heading = screen.getByRole('heading', { level: 1 })
    expect(heading).toHaveTextContent('What should I look into?')
    /* The explanatory paragraph was cut on 2026-08-13 (owner). The pane holds no prose slot at all
       now, so a reader meets the question and the chips — nothing describing the product to
       itself. */
    expect(container.querySelector('p')).toBeNull()

    // The pane is named by its own headline, so the screen reader hears one entry region.
    expect(screen.getByRole('region', { name: 'What should I look into?' })).toBeInTheDocument()
  })

  it('addresses the reader by name when the shell knows one', () => {
    renderWithChatMessages(<EntryPane {...entryProps({ userName: 'Fabian' })} />)

    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(
      'What should I look into, Fabian?'
    )
  })

  it('translates the whole composition, chrome and starters alike', () => {
    renderWithChatMessages(<EntryPane {...entryProps({ starters: testStarters })} />, {
      locale: 'de',
    })

    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Was soll ich mir ansehen?')
    expect(
      screen.getByRole('button', { name: 'Das Maschinengeschäft dokumentieren' })
    ).toBeInTheDocument()
  })
})

describe('EntryPane — portrait', () => {
  it('renders the 56px still when an asset exists', () => {
    const { container } = renderWithChatMessages(
      <EntryPane {...entryProps({ portraitSrc: '/employee_avatars/sara.jpg' })} />
    )

    const portrait = container.querySelector('[data-portrait]')
    expect(portrait).toHaveAttribute('data-portrait', 'still')

    const image = container.querySelector('img')
    expect(image).toHaveAttribute('src', '/employee_avatars/sara.jpg')
    expect(image).toHaveAttribute('width', '56')
    expect(image).toHaveAttribute('height', '56')
  })

  it('leaves the space empty rather than standing a mark in it when there is no asset', () => {
    const { container } = renderWithChatMessages(<EntryPane {...entryProps()} />)

    const portrait = container.querySelector('[data-portrait]')
    expect(portrait).toHaveAttribute('data-portrait', 'absent')
    expect(portrait?.childElementCount).toBe(0)
    expect(container.querySelector('img')).toBeNull()
    expect(container.querySelector('svg')).toBeNull()
  })

  it('never announces the portrait, so the headline stays the first thing heard', () => {
    const { container } = renderWithChatMessages(
      <EntryPane {...entryProps({ portraitSrc: '/employee_avatars/sara.jpg' })} />
    )

    expect(container.querySelector('[data-portrait]')).toHaveAttribute('aria-hidden', 'true')
    expect(container.querySelector('img')).toHaveAttribute('alt', '')
  })
})

describe('EntryPane — starters', () => {
  it('renders one chip per starter with saved text', () => {
    renderWithChatMessages(<EntryPane {...entryProps({ starters: testStarters })} />)

    const chips = screen.getAllByRole('button')
    expect(chips.map((chip) => chip.textContent)).toEqual([
      'Document the industrial machinery business',
      'Summarise the Kranova thread',
      'List the invoices over 30 days',
    ])
  })

  it('keeps the reserved chip row empty when there are no starters', () => {
    renderWithChatMessages(<EntryPane {...entryProps()} />)

    expect(screen.getByRole('list')).toBeEmptyDOMElement()
    expect(screen.queryAllByRole('button')).toHaveLength(0)
  })

  it('inserts the starter and offers nothing that could send it', () => {
    const onInsertStarter = vi.fn()
    renderWithChatMessages(
      <EntryPane {...entryProps({ starters: testStarters, onInsertStarter })} />
    )

    fireEvent.click(screen.getByRole('button', { name: 'Summarise the Kranova thread' }))

    expect(onInsertStarter).toHaveBeenCalledTimes(1)
    expect(onInsertStarter).toHaveBeenCalledWith(testStarters[1])

    // Insert-only: the chip hands over the starter and nothing else. There is no submit control on
    // the pane, and every chip is type="button" so it cannot submit a surrounding form either.
    for (const chip of screen.getAllByRole('button')) {
      expect(chip).toHaveAttribute('type', 'button')
    }
  })

  it('passes the saved text unchanged to the composer', () => {
    const onInsertStarter = vi.fn()
    renderWithChatMessages(
      <EntryPane {...entryProps({ starters: testStarters, onInsertStarter })} />
    )

    fireEvent.click(
      screen.getByRole('button', { name: 'Document the industrial machinery business' })
    )

    const [starter] = onInsertStarter.mock.calls[0] as [(typeof testStarters)[number]]
    expect(starter.text).toBe('Document the industrial machinery business')
    expect(starter.id).toBe('machinery-dossier')
  })

  it('renders a leading glyph only where the starter names one', () => {
    renderWithChatMessages(<EntryPane {...entryProps({ starters: testStarters })} />)

    const withIcon = screen.getByRole('button', {
      name: 'Document the industrial machinery business',
    })
    const withoutIcon = screen.getByRole('button', { name: 'List the invoices over 30 days' })

    expect(withIcon.querySelector('svg')).not.toBeNull()
    expect(withoutIcon.querySelector('svg')).toBeNull()
  })

  it('reports the starter count on the pane for the shell and the visual matrix', () => {
    const { container } = renderWithChatMessages(
      <EntryPane {...entryProps({ starters: testStarters })} />
    )

    expect(container.querySelector('[data-sara-chat-pane="entry"]')).toHaveAttribute(
      'data-starter-count',
      '3'
    )
  })
})
