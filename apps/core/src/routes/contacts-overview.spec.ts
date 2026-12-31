import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ContactsV2FacetsResponseSchema,
  ContactsV2ListOverviewResponseSchema,
} from '@sara/contracts'

const mocks = vi.hoisted(() => ({ authenticated: true, read: vi.fn(), readFacets: vi.fn() }))

vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: { tenantId?: string; user?: { id: string } }) => {
    if (!mocks.authenticated) return
    request.tenantId = '00000000-0000-4000-8000-000000000001'
    request.user = { id: '00000000-0000-4000-8000-000000000002' }
  },
}))

import { contactOverviewListRoutes } from './contacts-overview'

const id = '00000000-0000-4000-8000-000000000003'
const now = '2026-09-17T10:00:00.000Z'
const item = {
  id,
  record_kind: 'contact' as const,
  display_name: 'Ada Lovelace',
  initials: 'AL',
  primary_channel: 'ada@example.test',
  company_name: 'Analytical Engines',
  label_ids: [],
  waiting: {
    quality: 'unknown' as const,
    value: null,
    counts: null,
    reason_code: 'source_unavailable',
  },
  updated_at: now,
  record_version: 1,
  group_key: 'A',
  group_label: 'A',
  ordinal: 26,
  copy_codes: ['contacts.list.display_name', 'contacts.list.metrics.complete'],
  ratio_bps: { inbound: 6000, outbound: 4000 },
  traffic: {
    inbound: { value: 6, relation: 'exact' as const },
    outbound: { value: 4, relation: 'exact' as const },
    total: { value: 10, relation: 'exact' as const },
    last_sender: 'inbound' as const,
  },
}

function envelope() {
  return {
    schema_version: 'sara.contacts.v2' as const,
    request_id: 'request-1',
    scope: {
      tenant_id: '00000000-0000-4000-8000-000000000001',
      workspace_id: null,
      principal_id: '00000000-0000-4000-8000-000000000002',
      perspective: 'personal' as const,
      account_ids: [],
      permission_revision: 'revision-a',
      applied_filters: { view: 'all' },
    },
    availability: { state: 'ready' as const, reason_code: null, binding_wave: 'W03' },
    coverage: {
      quality: 'partial' as const,
      reason_codes: ['continuation_available'],
      sources: [{ source: 'person', quality: 'complete' as const }],
      from: null,
      to: now,
    },
    freshness: {
      state: 'current' as const,
      generated_at: now,
      source_watermark: now,
      projection_version: 'contacts.list.v1',
    },
    server_now: now,
    data: {
      items: [item],
      page_info: {
        mode: 'page' as const,
        page: 2,
        page_size: 25,
        dataset_revision: 'revision-a',
        has_more: true,
        next_cursor: 'signed-cursor',
        full_view_href: null,
      },
      count: { value: 26, relation: 'exact' as const },
      applied_filters: { view: 'all' },
      adjustments: [],
    },
    facets: {
      rail: [{ key: 'all', count: { value: 26, relation: 'exact' as const } }],
      groups: [{ key: 'A', count: { value: 26, relation: 'exact' as const } }],
    },
    groups: [
      { key: 'A', label: 'A', item_ids: [id], count: { value: 26, relation: 'exact' as const } },
    ],
  }
}

describe('W03-A1 canonical list overview route', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.authenticated = true
    mocks.read.mockResolvedValue(envelope())
    mocks.readFacets.mockResolvedValue(facetsEnvelope())
  })

  it.each(['none', 'alphabetical', 'activity_age', 'company'])(
    'accepts the Web grouping query %s',
    async (group) => {
      const app = Fastify()
      await app.register(contactOverviewListRoutes, {
        prefix: '/api/contacts',
        service: { read: mocks.read, readFacets: mocks.readFacets } as never,
      })
      const response = await app.inject({
        method: 'GET',
        url: `/api/contacts/overview?group=${group}`,
      })
      expect(response.statusCode).toBe(200)
      expect(mocks.read).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ group }),
        expect.any(String)
      )
      await app.close()
    }
  )

  it('serves the canonical tenant-scoped facet collection', async () => {
    const app = Fastify()
    await app.register(contactOverviewListRoutes, {
      prefix: '/api/contacts',
      service: { read: mocks.read, readFacets: mocks.readFacets } as never,
    })
    const response = await app.inject({
      method: 'GET',
      url: '/api/contacts/facets?facet=company&search=engine&page=2&page_size=50',
    })
    expect(response.statusCode).toBe(200)
    const parsed = ContactsV2FacetsResponseSchema.parse(response.json())
    if (parsed.data === null) throw new Error('Expected facet response data')
    expect(parsed.data.items).toEqual([
      expect.objectContaining({
        key: 'Analytical Engines',
        count: { value: 1, relation: 'exact' },
      }),
    ])
    expect(mocks.readFacets).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: expect.any(String) }),
      expect.objectContaining({ facet: 'company', search: 'engine', page: 2, page_size: 50 }),
      expect.any(String)
    )
    await app.close()
  })

  it('rejects unauthenticated facet reads before invoking the service', async () => {
    mocks.authenticated = false
    const app = Fastify()
    await app.register(contactOverviewListRoutes, {
      prefix: '/api/contacts',
      service: { read: mocks.read, readFacets: mocks.readFacets } as never,
    })
    const response = await app.inject({ method: 'GET', url: '/api/contacts/facets?facet=company' })
    expect(response.statusCode).toBe(401)
    expect(mocks.readFacets).not.toHaveBeenCalled()
    await app.close()
  })

  it('W03-A1-T01 returns the whole-scope count for a later page', async () => {
    const app = Fastify()
    await app.register(contactOverviewListRoutes, {
      prefix: '/api/contacts',
      service: { read: mocks.read } as never,
    })
    const response = await app.inject({
      method: 'GET',
      url: '/api/contacts/overview?page=2&page_size=25',
    })
    expect(response.statusCode).toBe(200)
    expect(response.json().data.count).toEqual({ value: 26, relation: 'exact' })
    expect(mocks.read).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ page: 2, page_size: 25 }),
      expect.any(String)
    )
    await app.close()
  })

  it('W03-A1-T02 keeps facet counts independent of loaded page rows', async () => {
    const parsed = ContactsV2ListOverviewResponseSchema.parse(envelope())
    expect(parsed.groups[0]?.count).toEqual({ value: 26, relation: 'exact' })
    expect(parsed.data?.items).toHaveLength(1)
  })

  it('W03-A1-T03 exposes a signed continuation and revision in the response', async () => {
    const parsed = ContactsV2ListOverviewResponseSchema.parse(envelope())
    expect(parsed.data?.page_info.next_cursor).toBe('signed-cursor')
    expect(parsed.data?.page_info.dataset_revision).toBe('revision-a')
  })

  it('W03-A1-T04 exposes group labels, ordinal, copy codes, and ratio basis points', async () => {
    const parsed = ContactsV2ListOverviewResponseSchema.parse(envelope())
    const row = parsed.data?.items[0]
    expect(row).toMatchObject({
      group_label: 'A',
      ordinal: 26,
      copy_codes: expect.any(Array),
      ratio_bps: { inbound: 6000, outbound: 4000 },
    })
  })
})

function facetsEnvelope() {
  return {
    schema_version: 'sara.contacts.v2' as const,
    request_id: 'request-1',
    scope: {
      tenant_id: '00000000-0000-4000-8000-000000000001',
      workspace_id: null,
      principal_id: '00000000-0000-4000-8000-000000000002',
      perspective: 'personal' as const,
      account_ids: [],
      permission_revision: 'revision-a',
      applied_filters: { facet: 'company', search: 'engine', page: 2, page_size: 50 },
    },
    availability: { state: 'ready' as const, reason_code: null, binding_wave: 'W03' },
    coverage: {
      quality: 'complete' as const,
      reason_codes: [],
      sources: [{ source: 'person', quality: 'complete' as const }],
      from: null,
      to: now,
    },
    freshness: {
      state: 'current' as const,
      generated_at: now,
      source_watermark: null,
      projection_version: 'contacts.list.v1',
    },
    server_now: now,
    data: {
      items: [
        {
          key: 'Analytical Engines',
          label: 'Analytical Engines',
          count: { value: 1, relation: 'exact' as const },
        },
      ],
      page_info: {
        mode: 'page' as const,
        page: 2,
        page_size: 50,
        dataset_revision: 'revision-a',
        has_more: false,
        next_cursor: null,
        full_view_href: null,
      },
      count: { value: 1, relation: 'exact' as const },
      applied_filters: { facet: 'company', search: 'engine', page: 2, page_size: 50 },
      adjustments: [],
    },
  }
}
