import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { assetsAPI } from '@/lib/api/assets'
import { CompanyDocumentsPanel } from './CompanyDocumentsPanel'

vi.mock('@/lib/api/assets', () => ({
  assetsAPI: { listAssets: vi.fn() },
}))

vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement>) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}))

const labels = {
  entityId: 'company-1',
  title: 'Documents',
  emptyLabel: 'No documents',
  loadingLabel: 'Loading documents',
  errorLabel: 'Documents are unknown',
  retryLabel: 'Try again',
}

function asset(id: string) {
  return {
    id,
    owner_id: 'user-1',
    title: `Document ${id}`,
    description: null,
    original_filename: `${id}.pdf`,
    mime: 'application/pdf',
    size_bytes: 2048,
    current_version: 1,
    status: 'ready',
    created_at: '2026-10-01T10:00:00Z',
    updated_at: '2026-10-02T10:00:00Z',
    type: 'document' as const,
    tags: [],
    folders: [],
    entity_links: [{ entity_type: 'company', entity_id: 'company-1' }],
    current_version_info: null,
  }
}

describe('CompanyDocumentsPanel', () => {
  beforeEach(() => {
    vi.mocked(assetsAPI.listAssets).mockReset()
  })

  it('follows every cursor before presenting the complete linked document list', async () => {
    vi.mocked(assetsAPI.listAssets)
      .mockResolvedValueOnce({ items: [asset('one')], next_cursor: 'next-page' })
      .mockResolvedValueOnce({ items: [asset('two')], next_cursor: null })

    render(<CompanyDocumentsPanel {...labels} />)

    expect(await screen.findByText('Document one')).toBeInTheDocument()
    expect(screen.getByText('Document two')).toBeInTheDocument()
    expect(assetsAPI.listAssets).toHaveBeenNthCalledWith(1, {
      entity_type: 'company',
      entity_id: 'company-1',
      cursor: undefined,
      limit: 100,
    })
    expect(assetsAPI.listAssets).toHaveBeenNthCalledWith(2, {
      entity_type: 'company',
      entity_id: 'company-1',
      cursor: 'next-page',
      limit: 100,
    })
    expect(screen.getByRole('link', { name: /Document one/ })).toHaveAttribute(
      'href',
      '/dam?asset=one'
    )
  })

  it('keeps a failed read visibly unknown and retries it', async () => {
    vi.mocked(assetsAPI.listAssets)
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ items: [], next_cursor: null })

    render(<CompanyDocumentsPanel {...labels} />)

    expect(await screen.findByRole('alert')).toHaveTextContent('Documents are unknown')
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))

    await waitFor(() => expect(assetsAPI.listAssets).toHaveBeenCalledTimes(2))
    expect(await screen.findByText('No documents')).toBeInTheDocument()
  })
})
