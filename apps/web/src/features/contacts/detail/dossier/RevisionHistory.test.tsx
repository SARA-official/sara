import { fireEvent, render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { describe, expect, it, vi } from 'vitest'
import type { WikiRevision } from '@sara/contracts'
import crm from '../../../../../messages/en/crm.json'
import { RevisionHistory } from './RevisionHistory'

vi.mock('@/design-system', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/design-system')>()),
  SaraIcon: () => null,
}))
vi.mock('@/lib/api-config', () => ({ getApiBaseUrl: () => 'https://core.test' }))
vi.mock('@/lib/auth-utils', () => ({ getAuthHeaders: vi.fn(async () => ({})) }))
vi.mock('@/lib/api/object-wiki', () => ({
  listWikiRevisions: vi.fn(),
  ObjectWikiApiError: class extends Error {},
}))

const revision: WikiRevision = {
  revision_id: '10000000-0000-4000-8000-000000000001',
  item_key: 'atomic_unit:10000000-0000-4000-8000-000000000002',
  unit_id: '10000000-0000-4000-8000-000000000002',
  action: 'correct', status: 'applied', reverts_revision_id: null,
  editor_user_id: '10000000-0000-4000-8000-000000000003',
  created_at: '2026-10-20T18:00:00Z', applied_at: '2026-10-20T18:00:00Z', report: null,
  statement_change: {
    before: 'Lea writes invoices with Moco.',
    after: 'Lea writes invoices with sevDesk.',
    replacement_unit_id: '10000000-0000-4000-8000-000000000004',
  },
}

describe('governed correction history', () => {
  it('shows the approved agent attribution in the existing editor line', async () => {
    const load = vi.fn(async () => [{ ...revision,
      agent_origin: { agent_label: 'TEST agent', approval_ref: 'TEST 1.21 S1' },
    }])
    render(<NextIntlClientProvider locale="en" timeZone="UTC" messages={{ crm }}>
      <RevisionHistory contactId="10000000-0000-4000-8000-000000000005" loadRevisions={load} />
    </NextIntlClientProvider>)
    fireEvent.click(screen.getByRole('button', { name: 'Revision history' }))
    expect(await screen.findByTestId('dossier-revision')).toHaveTextContent(
      'Agent TEST agent on behalf of the owner (approval TEST 1.21 S1)'
    )
    expect(screen.getByTestId('dossier-revision')).not.toHaveTextContent(`Edited by: ${revision.editor_user_id}`)
  })

  it('shows the immutable before and after even when the current page has no prior statement', async () => {
    const load = vi.fn(async () => [revision])
    render(<NextIntlClientProvider locale="en" timeZone="UTC" messages={{ crm }}>
      <RevisionHistory contactId="10000000-0000-4000-8000-000000000005"
        loadRevisions={load} statementFor={() => 'A newer unrelated page statement.'} />
    </NextIntlClientProvider>)
    expect(load).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Revision history' }))
    const change = await screen.findByTestId('dossier-revision-statements')
    expect(change).toHaveTextContent('Before: Lea writes invoices with Moco.')
    expect(change).toHaveTextContent('After: Lea writes invoices with sevDesk.')
    expect(screen.queryByText(/A newer unrelated page statement/)).not.toBeInTheDocument()
  })
})
