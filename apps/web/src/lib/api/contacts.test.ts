import { beforeEach, describe, expect, it, vi } from 'vitest'

const getApiBaseUrl = vi.hoisted(() => vi.fn(() => 'https://api.example.test'))
const getAuthHeaders = vi.hoisted(() => vi.fn(async () => ({ Authorization: 'Bearer test-token' })))

vi.mock('../api-config', () => ({ getApiBaseUrl }))
vi.mock('../auth-utils', () => ({ getAuthHeaders }))

import {
  ContactsV2HttpError,
  getContactsV2BulkOutcomes,
  getContactsV2FacetSearch,
  getContactsV2Labels,
  reorderContactsV2Labels,
  setContactsV2Favourite,
  createContactsV2Selection,
  startContactsImport,
  updateContactsV2Preferences,
} from './contacts'

describe('Contacts v2 API owner', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    vi.stubGlobal('fetch', vi.fn())
  })

  it('uses the authenticated Core path for label reads', async () => {
    vi.mocked(fetch).mockResolvedValue(new Response(JSON.stringify({ items: [] }), { status: 200 }))
    await expect(getContactsV2Labels()).resolves.toEqual([])
    const [url, request] = vi.mocked(fetch).mock.calls[0]
    expect(url).toBe('https://api.example.test/api/contacts/labels')
    expect(new Headers(request?.headers).get('Authorization')).toBe('Bearer test-token')
    expect(new Headers(request?.headers).get('X-Contacts-Contract')).toBe('sara.contacts.v2')
  })

  it('validates and serializes explicit favourite writes', async () => {
    vi.mocked(fetch).mockResolvedValue(
      new Response(JSON.stringify({ is_favourite: true, record_version: 2 }), { status: 200 })
    )
    await setContactsV2Favourite('00000000-0000-4000-8000-000000000001', {
      is_favourite: true,
      expected_version: 1,
    })
    const [, request] = vi.mocked(fetch).mock.calls[0]
    expect(request?.method).toBe('PUT')
    expect(JSON.parse(String(request?.body))).toMatchObject({
      is_favourite: true,
      expected_version: 1,
    })
  })

  it('serializes selection snapshots through the same API owner', async () => {
    vi.mocked(fetch).mockResolvedValue(
      new Response(
        JSON.stringify({
          token: 'signed',
          target_count: 2,
          expires_at: '2026-09-17T00:00:00.000Z',
          query_hash: 'hash',
          mode: 'current_page',
        }),
        { status: 201 }
      )
    )
    await createContactsV2Selection({
      request_key: 'selection-1',
      mode: 'current_page',
      contact_ids: ['00000000-0000-4000-8000-000000000001'],
      query: { record_domain: 'active', page: 1, page_size: 25 },
    })
    expect(vi.mocked(fetch).mock.calls[0][0]).toBe(
      'https://api.example.test/api/contacts/selections'
    )
  })

  // Review decisions and merges moved to `./contacts-review`, the one client for those endpoints.
  it('keeps import on its server-owned endpoint', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(JSON.stringify({ job_id: 'job-1', status: 'pending' }), { status: 202 })
    )
    await startContactsImport(new File(['email,name'], 'contacts.csv', { type: 'text/csv' }))
    expect(vi.mocked(fetch).mock.calls.map(([url]) => url)).toEqual([
      'https://api.example.test/api/contacts/import',
    ])
  })

  it("keeps Core's error code on a failed request, in both body shapes", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'catalogue_changed' }), { status: 409 })
    )
    const plain = await reorderContactsV2Labels([
      { id: '00000000-0000-4000-8000-000000000001', expected_version: 2 },
    ]).catch((error: unknown) => error)
    expect(plain).toBeInstanceOf(ContactsV2HttpError)
    expect(plain).toMatchObject({ status: 409, code: 'catalogue_changed' })
    const [url, request] = vi.mocked(fetch).mock.calls[0]
    expect(url).toBe('https://api.example.test/api/contacts/labels/order')
    expect(request?.method).toBe('PUT')
    expect(JSON.parse(String(request?.body))).toEqual({
      items: [{ id: '00000000-0000-4000-8000-000000000001', expected_version: 2 }],
    })
    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(
        JSON.stringify({ error: { code: 'CONTACT_IN_TRASH', message: 'in the trash' } }),
        { status: 409 }
      )
    )
    const nested = await getContactsV2Labels().catch((error: unknown) => error)
    expect(nested).toMatchObject({ status: 409, code: 'CONTACT_IN_TRASH', detail: 'in the trash' })
  })

  it('pages bulk outcomes by kind after a contact cursor', async () => {
    vi.mocked(fetch).mockResolvedValue(
      new Response(JSON.stringify({ items: [], total: 0, has_more: false, next_cursor: null }), {
        status: 200,
      })
    )
    await getContactsV2BulkOutcomes('00000000-0000-4000-8000-0000000000aa', {
      outcomes: ['forbidden', 'missing'],
      after: '00000000-0000-4000-8000-000000000001',
      limit: 25,
    })
    const url = new URL(String(vi.mocked(fetch).mock.calls[0][0]))
    expect(url.pathname).toBe(
      '/api/contacts/bulk-jobs/00000000-0000-4000-8000-0000000000aa/outcomes'
    )
    expect(url.searchParams.getAll('outcome')).toEqual(['forbidden', 'missing'])
    expect(url.searchParams.get('after')).toBe('00000000-0000-4000-8000-000000000001')
    expect(url.searchParams.get('limit')).toBe('25')
  })

  it('asks Core for the names of URL filter values by key', async () => {
    vi.mocked(fetch).mockResolvedValue(new Response('{}', { status: 500 }))
    await getContactsV2FacetSearch({ facet: 'hat', keys: ['a', 'b'], page_size: 100 }).catch(
      () => undefined
    )
    const url = new URL(String(vi.mocked(fetch).mock.calls[0][0]))
    expect(url.searchParams.getAll('keys')).toEqual(['a', 'b'])
  })

  it('never sends the read-only choices state back with preferences', async () => {
    const stored = {
      quiet_after_days: 60,
      view_mode: 'list' as const,
      column_set: ['name'],
      sort_key: null,
      group_key: null,
      page_size: 50 as const,
      rail_state: null,
      record_version: 3,
    }
    vi.mocked(fetch).mockResolvedValue(
      new Response(JSON.stringify({ ...stored, choices: 'ready' }), { status: 200 })
    )
    await updateContactsV2Preferences({ ...stored, choices: 'ready' })
    const body = JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body))
    expect(body).toEqual(stored)
  })
})
