import { fireEvent, render, screen } from '@testing-library/react'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { CLEARED_FILTERS, ContactsFilters } from './ContactsFilters'
import { contactsListHref, contactsListQuery, readContactsListUrl } from '../model/url-state'

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, values?: Record<string, string | number>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}))
const acme = '00000000-0000-4000-8000-00000000c001'

const board = '00000000-0000-4000-8000-00000000b001'
const gone = '00000000-0000-4000-8000-00000000b002'
const names = vi.hoisted(() => ({ calls: [] as Array<{ facet: string; keys: readonly string[] }> }))

vi.mock('@/lib/queries/contacts', () => ({
  // Core answers the requested keys it still has; `gone` is linked to no contact any more.
  useContactsV2FacetNames: (_identity: unknown, facet: string, keys: readonly string[]) => {
    names.calls.push({ facet, keys })
    return {
      isPending: false,
      data: {
        data: {
          items:
            facet === 'hat' && keys.includes('00000000-0000-4000-8000-00000000b001')
              ? [
                  {
                    key: '00000000-0000-4000-8000-00000000b001',
                    label: 'Board member',
                    count: { value: 2, relation: 'exact' },
                  },
                ]
              : [],
        },
      },
    }
  },
  useContactsV2FacetSearch: () => ({
    read: {
      data: {
        data: {
          // Core keys the company facet by the company UUID its list filter takes.
          items: [
            {
              key: '00000000-0000-4000-8000-00000000c001',
              label: 'Acme',
              count: { value: 4, relation: 'exact' },
            },
          ],
          page_info: {
            mode: 'page',
            page: 1,
            page_size: 25,
            dataset_revision: 'd1',
            has_more: false,
            next_cursor: null,
            full_view_href: null,
          },
          count: { value: 1, relation: 'exact' },
          applied_filters: {},
          adjustments: [],
        },
      },
    },
  }),
}))

beforeAll(() => {
  // jsdom has no layout; the canonical select scrolls its active option.
  HTMLElement.prototype.scrollIntoView = vi.fn()
})

async function openSelect(name: string) {
  fireEvent.keyDown(screen.getByRole('combobox', { name }), { key: 'ArrowDown' })
  return screen.findAllByRole('option')
}

describe('ContactsFilters', () => {
  it('W03-A3-T02 uses the server facet result and writes a removable URL filter chip', () => {
    const onChange = vi.fn()
    render(
      <ContactsFilters
        state={readContactsListUrl(new URLSearchParams()).state}
        identity={{ userId: 'user', activeTenantId: 'tenant' }}
        onChange={onChange}
      />
    )
    fireEvent.click(screen.getByRole('checkbox', { name: /Acme/ }))
    expect(onChange).toHaveBeenCalledWith({ companyIds: [acme] })
  })

  it('A-3 sends the picked company ID through the URL into the list query', () => {
    const onChange = vi.fn()
    const initial = readContactsListUrl(new URLSearchParams()).state
    render(
      <ContactsFilters
        state={initial}
        identity={{ userId: 'user', activeTenantId: 'tenant' }}
        onChange={onChange}
      />
    )
    fireEvent.click(screen.getByRole('checkbox', { name: /Acme/ }))
    const next = { ...initial, ...onChange.mock.calls[0]![0] }
    const href = contactsListHref(next)
    expect(href).toBe(`/contacts?company=${acme}`)
    const reread = readContactsListUrl(new URL(href, 'https://example.test').searchParams)
    // A company name was rejected here as an invalid ID; the UUID key survives the round trip.
    expect(reread.invalid).toEqual([])
    expect(contactsListQuery(reread.state).company_ids).toEqual([acme])
    expect(readContactsListUrl(new URLSearchParams('company=Acme')).invalid).toEqual(['company'])
  })

  it('A-3 offers the hat and initiative catalogues and a formality filter', async () => {
    const onChange = vi.fn()
    const { rerender } = render(
      <ContactsFilters
        state={readContactsListUrl(new URLSearchParams()).state}
        identity={{ userId: 'user', activeTenantId: 'tenant' }}
        onChange={onChange}
      />
    )
    expect((await openSelect('filters.facet')).map((option) => option.textContent)).toEqual([
      'filters.company',
      'filters.initiative',
      'filters.hat',
      'filters.label',
      'filters.group',
      'filters.tag',
    ])
    fireEvent.keyDown(screen.getByRole('listbox'), { key: 'Escape' })
    const formality = await openSelect('formality')
    expect(formality.map((option) => option.textContent)).toEqual([
      'filters.formalityAny',
      'header.formalityDu',
      'header.formalitySie',
      'header.formalityUnknown',
    ])
    fireEvent.click(formality[2]!)
    expect(onChange).toHaveBeenLastCalledWith({ formality: 'Sie' })
    rerender(
      <ContactsFilters
        state={readContactsListUrl(new URLSearchParams('formality=Sie')).state}
        identity={{ userId: 'user', activeTenantId: 'tenant' }}
        onChange={onChange}
      />
    )
    fireEvent.click((await openSelect('formality'))[0]!)
    expect(onChange).toHaveBeenLastCalledWith({ formality: null })
  })

  it('A-3 shows an active formality as a removable chip', () => {
    const onChange = vi.fn()
    render(
      <ContactsFilters
        state={readContactsListUrl(new URLSearchParams('formality=du')).state}
        identity={{ userId: 'user', activeTenantId: 'tenant' }}
        onChange={onChange}
      />
    )
    expect(screen.getByText('formality: header.formalityDu')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /filters\.remove/ }))
    expect(onChange).toHaveBeenCalledWith({ formality: null })
  })

  it('names chips from a reloaded URL through Core, never showing an ID', () => {
    names.calls = []
    render(
      <ContactsFilters
        state={readContactsListUrl(new URLSearchParams(`hat=${board}&hat=${gone}`)).state}
        identity={{ userId: 'user', activeTenantId: 'tenant' }}
        onChange={vi.fn()}
      />
    )
    expect(screen.getByText('filters.hat: Board member')).toBeTruthy()
    expect(screen.getByText('filters.hat: filters.unlinked')).toBeTruthy()
    expect(screen.queryByText(new RegExp(board))).toBeNull()
    expect(names.calls).toContainEqual({ facet: 'hat', keys: [board, gone] })
  })
})

describe('F-3 maintained group filter', () => {
  it('sends a picked group through the URL into the list query', async () => {
    const onChange = vi.fn()
    const initial = readContactsListUrl(new URLSearchParams()).state
    render(
      <ContactsFilters
        state={initial}
        identity={{ userId: 'user', activeTenantId: 'tenant' }}
        onChange={onChange}
      />
    )
    fireEvent.click((await openSelect('filters.facet'))[4]!)
    fireEvent.click(screen.getByRole('checkbox', { name: /Acme/ }))
    expect(onChange).toHaveBeenCalledWith({ groupIds: [acme] })
    const next = { ...initial, ...onChange.mock.calls[0]![0] }
    const href = contactsListHref(next)
    expect(href).toBe(`/contacts?contactGroup=${acme}`)
    const reread = readContactsListUrl(new URL(href, 'https://example.test').searchParams)
    expect(reread.invalid).toEqual([])
    expect(contactsListQuery(reread.state).group_ids).toEqual([acme])
  })

  // The control itself stands in the footer of the filter menu: ContactsScreen.test.tsx clicks it.
  it('clears a group filter with the other filters', () => {
    expect(CLEARED_FILTERS).toMatchObject({ groupIds: [], labelIds: [], tags: [], formality: null })
  })
})
