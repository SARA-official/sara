import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ContactsFilters } from './ContactsFilters'
import { readContactsListUrl } from '../model/url-state'

/**
 * F-3: a facet catalogue Core cannot serve. The filter panel says why the list is empty instead of
 * showing nothing, which would read as "there are no groups".
 */

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, values?: Record<string, string | number>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}))
vi.mock('@/lib/queries/contacts', () => ({
  useContactsV2FacetNames: () => ({ isPending: false, data: { data: { items: [] } } }),
  // Core answered, but has no catalogue to serve: `data` is null and the reason is named.
  useContactsV2FacetSearch: () => ({
    read: {
      data: {
        availability: {
          state: 'implementing',
          reason_code: 'contact_group_schema_pending',
          binding_wave: 'W03',
        },
        data: null,
      },
    },
  }),
}))

describe('ContactsFilters with a facet catalogue Core cannot serve', () => {
  it('names the reason instead of leaving the value list silently empty', () => {
    render(
      <ContactsFilters
        state={readContactsListUrl(new URLSearchParams()).state}
        identity={{ userId: 'user', activeTenantId: 'tenant' }}
        onChange={vi.fn()}
      />
    )
    expect(screen.getByText('filters.groupsPending')).toBeTruthy()
    // Nothing is offered to pick, and no count is shown that was never measured.
    expect(screen.queryByText('0')).toBeNull()
  })
})
