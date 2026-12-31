import type { ComponentProps } from 'react'
import { NextIntlClientProvider } from 'next-intl'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import enSettings from '@/../messages/en/settings.json'
import enKnowledge from '@/../messages/en/knowledge.json'
import type { ObjectWikiOverviewResponse } from '@sara/contracts'
import { WikiEditorPage } from './WikiEditorPage'

vi.mock('@/components/knowledge/ObjectWikiBoundary', () => ({
  ObjectWikiBoundary: ({ objectType }: { objectType: string }) => <div>Wiki: {objectType}</div>,
}))

const summary = { total: 2, rewriting: 0, outdated: 0, needs_you: 0, thin: 1, current: 1 }
const first: ObjectWikiOverviewResponse = {
  pages: [{ object_type: 'contact', object_id: '1', name: 'Ada', state: 'thin', needs_you_count: 0, unit_count: 1 }],
  summary, total: 2, has_more: true, truncated: true,
}
const second: ObjectWikiOverviewResponse = {
  pages: [{ object_type: 'company', object_id: '2', name: 'Example', state: 'current', needs_you_count: 0, unit_count: 5 }],
  summary, total: 2, has_more: false, truncated: false,
}

function show(loadOverview: NonNullable<ComponentProps<typeof WikiEditorPage>['loadOverview']>) {
  return render(<NextIntlClientProvider locale="en" messages={{ settings: enSettings, knowledge: enKnowledge }}>
    <WikiEditorPage loadOverview={loadOverview} loadObjects={async () => ({ objects: [], paging: { limit: 50, offset: 0, has_more: false }, generated_at: '' })} />
  </NextIntlClientProvider>)
}

describe('WikiEditorPage overview', () => {
  it('offers all pages through pagination and opens a company', async () => {
    const load = vi.fn(async (input = {}) => 'offset' in input && input.offset ? second : first)
    show(load)
    expect(await screen.findByText('Ada')).toBeInTheDocument()
    expect(screen.getByText(/2 pages/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
    expect(await screen.findByText('Example')).toBeInTheDocument()
    expect(load).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 1 }))
    fireEvent.click(screen.getByRole('button', { name: /Example/ }))
    expect(screen.getByText('Wiki: company')).toBeInTheDocument()
  })

  it('searches on the server and allows retry after an error', async () => {
    const load = vi.fn().mockRejectedValueOnce(new Error('unavailable')).mockResolvedValue(first)
    show(load)
    fireEvent.click(await screen.findByRole('button', { name: 'Reload overview' }))
    expect(await screen.findByText('Ada')).toBeInTheDocument()
    fireEvent.change(screen.getByRole('textbox', { name: 'Find a page by name' }), { target: { value: 'Ada' } })
    await waitFor(() => expect(load).toHaveBeenLastCalledWith(expect.objectContaining({ q: 'Ada', offset: 0 })))
  })
})
