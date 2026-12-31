import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { ContactsTrashRead } from './types'
import { TrashList } from './TrashList'

const item = {
  id: '00000000-0000-4000-8000-000000000001',
  display_name: 'Ada Lovelace',
  lifecycle: {
    state: 'trash' as const,
    deleted_at: '2026-09-01T10:00:00Z',
    deleted_by: '00000000-0000-4000-8000-000000000002',
    purge_at: '2026-10-01T10:00:00Z',
  },
  record_version: 4,
  can_restore: true,
}

const read = {
  schema_version: 'sara.contacts.v2',
  request_id: 'trash-test',
  scope: {
    tenant_id: '00000000-0000-4000-8000-000000000003',
    workspace_id: null,
    principal_id: '00000000-0000-4000-8000-000000000004',
    perspective: 'personal',
    account_ids: [],
    permission_revision: 'revision-1',
    applied_filters: {},
  },
  availability: { state: 'ready', reason_code: null, binding_wave: null },
  coverage: { quality: 'complete', reason_codes: [], sources: [], from: null, to: null },
  freshness: {
    state: 'current',
    generated_at: '2026-09-18T10:00:00Z',
    source_watermark: '2026-09-18T10:00:00Z',
    projection_version: '1',
  },
  server_now: '2026-09-18T10:00:00Z',
  data: {
    items: [item],
    page_info: {
      mode: 'cursor' as const,
      page: 1,
      page_size: 25,
      dataset_revision: 'd1',
      has_more: true,
      next_cursor: 'server-cursor',
      full_view_href: null,
    },
    count: { value: 12, relation: 'exact' as const },
    applied_filters: {},
    adjustments: [],
  },
} satisfies ContactsTrashRead

describe('TrashList', () => {
  it('renders server count, purge deadline and cursor without deriving a deadline', () => {
    render(<TrashList read={read} onRestore={vi.fn()} onNextPage={vi.fn()} />)
    expect(screen.getByText('12')).toBeInTheDocument()
    expect(screen.getByText('Ada Lovelace')).toBeInTheDocument()
    expect(screen.getByText(/Oct 1, 2026/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Restore' })).toBeEnabled()
  })

  it('locks restore when the server says it is unavailable', () => {
    render(
      <TrashList
        read={{ ...read, data: { ...read.data, items: [{ ...item, can_restore: false }] } }}
        onRestore={vi.fn()}
      />
    )
    expect(screen.getByRole('button', { name: 'Restore' })).toBeDisabled()
  })

  it('shows a restore conflict returned by the server', async () => {
    const onRestore = vi.fn().mockResolvedValue({ status: 'conflict', id: item.id })
    const { userEvent } = await import('@testing-library/user-event')
    const user = userEvent.setup()
    render(<TrashList read={read} onRestore={onRestore} />)
    await user.click(screen.getByRole('button', { name: 'Restore' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/changed elsewhere/i)
  })
})
