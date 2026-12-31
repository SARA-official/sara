import { fireEvent, render, screen, within } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { useState } from 'react'
import { describe, expect, it } from 'vitest'

import deWork from '../../../messages/de/work.json'
import { WORK_VIEW_PANEL_ID, WorkHeader, type KnownCount, type WorkView } from './WorkHeader'

function Harness({ inboxCount = 3, start = 'box' }: { inboxCount?: KnownCount; start?: WorkView }) {
  const [view, setView] = useState<WorkView>(start)
  const [search, setSearch] = useState('')
  return (
    <NextIntlClientProvider locale="de" messages={{ work: deWork }}>
      <>
        <WorkHeader
          view={view}
          onViewChange={setView}
          searchValue={search}
          onSearchChange={setSearch}
          inboxCount={inboxCount}
          onAdd={() => undefined}
        />
        <div id={WORK_VIEW_PANEL_ID}>{`panel:${view}`}</div>
      </>
    </NextIntlClientProvider>
  )
}

describe('WorkHeader', () => {
  it('carries no page title in the band', () => {
    render(<Harness />)
    expect(screen.queryByText('Arbeit')).not.toBeInTheDocument()
  })

  it('offers the three views as named icon tabs wired to the panel', () => {
    render(<Harness />)
    const list = screen.getByRole('tablist', { name: 'Arbeitsansichten' })
    expect(within(list).getAllByRole('tab')).toHaveLength(3)
    expect(within(list).getByRole('tab', { name: /^Todo/ })).toHaveAttribute(
      'aria-selected',
      'true'
    )
    fireEvent.click(within(list).getByRole('tab', { name: 'Alles in Arbeit' }))
    expect(screen.getByText('panel:flow')).toBeInTheDocument()
  })

  it('shows the inbox count as a badge only away from Todo, never zero and never a dash', () => {
    const { unmount } = render(<Harness start="flow" inboxCount={3} />)
    expect(screen.getByRole('tab', { name: /^Todo/ })).toHaveTextContent('3')
    unmount()
    const zero = render(<Harness start="flow" inboxCount={0} />)
    expect(screen.getByRole('tab', { name: /^Todo/ })).toHaveTextContent('')
    zero.unmount()
    render(<Harness start="flow" inboxCount={null} />)
    expect(screen.getByRole('tab', { name: /^Todo/ })).toHaveTextContent('?')
  })

  it('has one help control in Todo and the four movement chips with unknown counts in Flow', () => {
    const { unmount } = render(<Harness />)
    expect(screen.getAllByRole('button', { name: /Was gehört hierher/ })).toHaveLength(1)
    unmount()
    render(<Harness start="flow" />)
    const chips = within(screen.getByRole('list', { name: 'Arbeit nach Bewegung' })).getAllByRole(
      'listitem'
    )
    expect(chips).toHaveLength(4)
    for (const chip of chips) expect(chip).toHaveTextContent('?')
  })
})
