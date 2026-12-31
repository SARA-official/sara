import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import messages from '../../../messages/en/crm.json'
import { CompaniesTable, type Company } from './CompaniesTable'

const { prefetch } = vi.hoisted(() => ({ prefetch: vi.fn() }))

vi.mock('next/navigation', () => ({ useRouter: () => ({ prefetch }) }))

const company: Company = {
  id: 'test/company ?#',
  tenant_id: 'test-tenant',
  name: 'TEST Firma',
  industry: null,
  website: null,
  size: null,
  contacts: {},
  metadata: {},
  created_at: null,
  updated_at: null,
}

const listIdentity = { userId: 'test-user', tenantId: 'test-tenant', workspaceId: 'test-workspace' }

function renderTable(trash = false) {
  const client = new QueryClient()
  const prefetchQuery = vi.spyOn(client, 'prefetchQuery').mockResolvedValue(undefined)
  render(
    <NextIntlClientProvider locale="en" messages={{ crm: messages }}>
      <QueryClientProvider client={client}>
        <CompaniesTable data={[company]} listIdentity={listIdentity} trash={trash} />
      </QueryClientProvider>
    </NextIntlClientProvider>
  )
  return prefetchQuery
}

describe('CompaniesTable detail prefetch', () => {
  beforeEach(() => prefetch.mockReset())

  it.each(['pointerEnter', 'focus'] as const)(
    'prefetches the encoded detail path once on %s, without prefetching on render',
    (event) => {
      const prefetchQuery = renderTable()
      expect(prefetch).not.toHaveBeenCalled()
      expect(prefetchQuery).not.toHaveBeenCalled()
      const link = screen.getByRole('link', { name: company.name })
      expect(link).toHaveAttribute('href', '/companies/test%2Fcompany%20%3F%23')

      fireEvent[event](link)

      expect(prefetch).toHaveBeenCalledTimes(1)
      expect(prefetch).toHaveBeenCalledWith('/companies/test%2Fcompany%20%3F%23')
      const scope = [listIdentity.userId, listIdentity.tenantId, listIdentity.workspaceId, company.id]
      expect(prefetchQuery.mock.calls.map(([options]) => options.queryKey)).toEqual([
        ['company-labels', ...scope],
        ['company-master-plan', ...scope],
        ['company-acceptance', ...scope, 1],
        ['company-setup', ...scope],
        ['company-setup-suggestions', ...scope],
      ])
    }
  )

  it('keeps trashed company names unlinked and does not prefetch on hover or focus', () => {
    const prefetchQuery = renderTable(true)
    expect(screen.queryByRole('link', { name: company.name })).not.toBeInTheDocument()

    const name = screen.getByText(company.name)
    fireEvent.pointerEnter(name)
    fireEvent.focus(name)

    expect(prefetch).not.toHaveBeenCalled()
    expect(prefetchQuery).not.toHaveBeenCalled()
  })
})
