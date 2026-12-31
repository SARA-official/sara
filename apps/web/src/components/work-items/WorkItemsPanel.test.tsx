/**
 * The dev-control work-item surface (PLG-L07). Only a loaded list may read as an empty backlog:
 * "not installed", "not loaded yet" and "failed" each say so in their own words.
 */

import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import type { ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'

import deSettings from '../../../messages/de/settings.json'
import enSettings from '../../../messages/en/settings.json'

import { WorkItemsPanel, type WorkItemView } from './WorkItemsPanel'

const ITEM: WorkItemView = {
  id: 'i1',
  title: 'Fix login',
  sources: ['manual'],
  status: 'in_progress',
  rawStatus: 'in_progress',
}

const withIntl = (node: ReactNode, locale: 'en' | 'de' = 'en') => (
  <NextIntlClientProvider
    locale={locale}
    messages={{ settings: locale === 'en' ? enSettings : deSettings }}
  >
    {node}
  </NextIntlClientProvider>
)

// The canonical select scrolls to the chosen option when it opens; jsdom has no scrollIntoView.
Element.prototype.scrollIntoView = () => undefined

describe('WorkItemsPanel', () => {
  it('says dev-control is not installed rather than showing an empty backlog', () => {
    render(
      withIntl(<WorkItemsPanel state={{ status: 'not-installed', installationState: null }} />)
    )
    expect(screen.getByText('Dev Control is not installed')).toBeInTheDocument()
    expect(screen.queryByText(/no work items yet/iu)).not.toBeInTheDocument()
    expect(screen.queryByRole('form')).not.toBeInTheDocument()
  })

  it('names an installed but inactive plugin, in German too', () => {
    render(
      withIntl(
        <WorkItemsPanel state={{ status: 'not-installed', installationState: 'disabled' }} />,
        'de'
      )
    )
    expect(screen.getByText('Dev Control ist nicht installiert')).toBeInTheDocument()
    expect(screen.getByText(/installiert, aber disabled/u)).toBeInTheDocument()
  })

  it('renders the loaded list with translated statuses and an unmapped one as unmapped', () => {
    render(
      withIntl(
        <WorkItemsPanel
          state={{
            status: 'loaded',
            items: [
              ITEM,
              { ...ITEM, id: 'i2', title: 'Triage', status: 'unknown', rawStatus: 'triage' },
            ],
            coverage: { total: 2, mapped: 1, unknown: 1, unmappedRawStatuses: ['triage'] },
            truncated: false,
          }}
        />
      )
    )
    const list = screen.getByTestId('work-item-list')
    expect(list).toHaveTextContent('Fix login')
    expect(list).toHaveTextContent('manual · In progress')
    expect(list).toHaveTextContent('unmapped (triage)')
    expect(screen.getByTestId('coverage-gap')).toHaveTextContent('1 of 2 items')
  })

  it('reports an empty backlog only when the list loaded empty, and creates through onCreate', async () => {
    const onCreate = vi.fn().mockResolvedValue(undefined)
    render(
      withIntl(
        <WorkItemsPanel
          state={{ status: 'loaded', items: [], coverage: null, truncated: false }}
          onCreate={onCreate}
        />
      )
    )
    expect(screen.getByText('No work items yet')).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: '  Ship it ' } })
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Status' }), { key: 'ArrowDown' })
    fireEvent.keyDown(await screen.findByRole('option', { name: 'Blocked' }), { key: 'Enter' })
    fireEvent.click(screen.getByRole('button', { name: 'Add work item' }))
    await waitFor(() => expect(onCreate).toHaveBeenCalledWith('Ship it', 'blocked'))
  })

  it('names a failure rather than implying an empty backlog', () => {
    render(withIntl(<WorkItemsPanel state={{ status: 'failed', reason: 'claim_refused' }} />))
    expect(screen.getByText(/claim_refused/u)).toBeInTheDocument()
    expect(screen.queryByText(/no work items yet/iu)).not.toBeInTheDocument()
  })
})
