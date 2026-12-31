import { describe, expect, it } from 'vitest'
import {
  contactTabHref,
  contactsListHref,
  contactsListQuery,
  readContactTab,
  readContactsListUrl,
  safeContactsReturn,
} from './url-state'

const first = '00000000-0000-4000-8000-000000000001'
const second = '00000000-0000-4000-8000-000000000002'

describe('Contacts v2 URL state', () => {
  it('normalizes repeated IDs without losing tags containing commas', () => {
    const { state, invalid } = readContactsListUrl(
      new URLSearchParams(
        `company=${second}&company=${first}&company=${first}&tag=research%2C+policy&tags=legacy%2Cone&page=3`
      )
    )
    expect(invalid).toEqual([])
    expect(state.companyIds).toEqual([first, second])
    expect(state.tags).toEqual(['legacy', 'one', 'research, policy'])
    const href = contactsListHref(state)
    expect(href).toContain(`company=${first}&company=${second}`)
    expect(readContactsListUrl(new URL(href, 'https://example.test').searchParams).state).toEqual(
      state
    )
  })

  it('reports bad values and confines return links to the list route', () => {
    const parsed = readContactsListUrl(new URLSearchParams('view=wrong&page=-1&tenant_id=other'))
    expect(parsed.invalid).toEqual(['page', 'tenant_id', 'view'])
    expect(parsed.state.view).toBe('all')
    expect(safeContactsReturn('//outside.test/contacts')).toBe('/contacts')
    expect(safeContactsReturn('/contacts/import')).toBe('/contacts')
    expect(safeContactsReturn(`/contacts?company=${first}&page=3`)).toBe(
      `/contacts?company=${first}&page=3`
    )
    expect(safeContactsReturn(`/contacts?formality=Sie&projectId=${first}&page=3`)).toBe(
      `/contacts?formality=Sie&projectId=${first}&page=3`
    )
  })

  it('keeps only the selected detail tab when changing tabs', () => {
    const href = contactTabHref(
      first,
      'data',
      new URLSearchParams(
        `tab=dossier&source=private&mergedFrom=${first}&return=%2Fcontacts%3Fpage%3D3`
      )
    )
    const params = new URL(href, 'https://example.test').searchParams
    expect(readContactTab(params)).toBe('data')
    expect(params.has('source')).toBe(false)
    // The "merged into this contact" notice belongs to the arrival, not to every later tab.
    expect(params.has('mergedFrom')).toBe(false)
    expect(params.get('return')).toBe('/contacts?page=3')
  })

  it('round-trips grouped paging and a deep-linked peek without accepting unknown groups', () => {
    const peek = first
    const parsed = readContactsListUrl(
      new URLSearchParams(`group=company&peek=${peek}&page=4&cursor=signed`)
    )
    expect(parsed.invalid).toEqual([])
    expect(parsed.state.group).toBe('company')
    expect(parsed.state.peekContactId).toBe(peek)
    expect(
      readContactsListUrl(
        new URL(contactsListHref(parsed.state), 'https://example.test').searchParams
      ).state
    ).toEqual(parsed.state)
    expect(readContactsListUrl(new URLSearchParams('group=made-up')).invalid).toEqual(['group'])
  })

  it('A-3 sends formality and the legacy introducedBy/projectId links to Core', () => {
    const { state, invalid } = readContactsListUrl(
      new URLSearchParams(
        `formality=unknown&introducedBy=${first}&projectId=${second}&initiative=${first}`
      )
    )
    expect(invalid).toEqual([])
    expect(contactsListQuery(state)).toMatchObject({
      formality: 'unknown',
      introduced_by: first,
      // The legacy page's project is an initiative; it joins the initiative filter.
      initiative_ids: [first, second],
    })
    const plain = contactsListQuery(readContactsListUrl(new URLSearchParams()).state)
    expect(plain.formality).toBeUndefined()
    expect(plain.introduced_by).toBeUndefined()
    expect(plain.initiative_ids).toEqual([])
  })
})
