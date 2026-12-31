import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { notesApi } from '@/lib/api/notes'
import { CompanyNotesPanel } from './CompanyNotesPanel'
import messages from '../../../../messages/en/crm.json'

vi.mock('@/lib/api/notes', () => ({ notesApi: { listNotesPage: vi.fn() } }))
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement>) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}))

const labels = {
  entityId: 'company-1',
  title: 'Notes',
  emptyLabel: 'No notes',
  loadingLabel: 'Loading notes',
  errorLabel: 'Notes are unknown',
  retryLabel: 'Try again',
}

function note(id: string) {
  return {
    id,
    tenant_id: 'tenant-1',
    owner_id: 'user-1',
    title: `Note ${id}`,
    status: 'active' as const,
    pinned: id === 'one',
    note_folder_id: null,
    current_asset_id: null,
    current_asset_version_id: null,
    preview_text: `Preview ${id}`,
    word_count: 10,
    created_at: '2026-10-01T10:00:00Z',
    updated_at: '2026-10-02T10:00:00Z',
    deleted_at: null,
  }
}

function renderPanel() {
  return render(
    <NextIntlClientProvider locale="en" messages={{ crm: messages }}>
      <CompanyNotesPanel {...labels} />
    </NextIntlClientProvider>
  )
}

describe('CompanyNotesPanel', () => {
  beforeEach(() => vi.mocked(notesApi.listNotesPage).mockReset())

  it('loads every page before presenting company notes', async () => {
    vi.mocked(notesApi.listNotesPage)
      .mockResolvedValueOnce({
        items: [note('one')],
        page_info: {
          page: 1,
          page_size: 1,
          total: 2,
          total_pages: 2,
          has_next_page: true,
          has_previous_page: false,
        },
      })
      .mockResolvedValueOnce({
        items: [note('two')],
        page_info: {
          page: 2,
          page_size: 1,
          total: 2,
          total_pages: 2,
          has_next_page: false,
          has_previous_page: true,
        },
      })

    renderPanel()

    expect(await screen.findByText('Note one')).toBeInTheDocument()
    expect(screen.getByText('Note two')).toBeInTheDocument()
    expect(notesApi.listNotesPage).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ linked_entity_id: 'company-1', page: 2, page_size: 100 })
    )
    expect(screen.getByRole('link', { name: /Note one/ })).toHaveAttribute(
      'href',
      '/notes?note=one'
    )
  })

  it('does not turn an incomplete result into a verified empty state and can retry', async () => {
    vi.mocked(notesApi.listNotesPage)
      .mockResolvedValueOnce({
        items: [],
        page_info: {
          page: 1,
          page_size: 100,
          total: 1,
          total_pages: 1,
          has_next_page: false,
          has_previous_page: false,
        },
      })
      .mockResolvedValueOnce({
        items: [],
        page_info: {
          page: 1,
          page_size: 100,
          total: 0,
          total_pages: 0,
          has_next_page: false,
          has_previous_page: false,
        },
      })

    renderPanel()
    expect(await screen.findByRole('alert')).toHaveTextContent('Notes are unknown')
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(notesApi.listNotesPage).toHaveBeenCalledTimes(2))
    expect(await screen.findByText('No notes')).toBeInTheDocument()
  })
})
