import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ContactScopeError } from '../services/contacts/read/scope/AuthorizedContactScope'

vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: { tenantId?: string; user?: { id: string } }) => {
    request.tenantId = '00000000-0000-4000-8000-000000000001'
    request.user = { id: '00000000-0000-4000-8000-000000000002' }
  },
}))
vi.mock('../config/env', () => ({ env: {} }))
vi.mock('../config/database', () => ({ getDatabase: () => ({}) }))

import { companyCommunicationRoutes, contactCommunicationRoutes } from './contact-communication'

const contactId = '00000000-0000-4000-8000-000000000003'
const account = '00000000-0000-4000-8000-000000000004'
const now = '2030-01-01T00:00:00.000Z'

const metadata = {
  scope: {
    tenant_id: '00000000-0000-4000-8000-000000000001',
    principal_id: '00000000-0000-4000-8000-000000000002',
    perspective: 'personal' as const,
    account_ids: [account],
    permission_revision: 'revision-a',
    applied_filters: { from: null, to: null },
    relevance_policy: 'address_participation' as const,
    dedup_state: 'source_message_identity_only' as const,
  },
  coverage: {
    quality: 'partial' as const,
    reason_codes: ['source_sync_incomplete'],
    sources: [{ source: 'email_message', quality: 'partial' as const }],
  },
  freshness: { state: 'current' as const, source_watermark: now, generated_at: now },
}

const service = { read: vi.fn(), metrics: vi.fn(), readCompanyMessages: vi.fn() }

async function app() {
  const server = Fastify()
  await server.register(contactCommunicationRoutes, { prefix: '/api/contacts', service })
  return server
}

async function companyApp() {
  const server = Fastify()
  await server.register(companyCommunicationRoutes, { prefix: '/api/companies', service })
  return server
}

beforeEach(() => {
  service.read.mockReset()
  service.metrics.mockReset()
  service.readCompanyMessages.mockReset()
})

describe('company communication list route', () => {
  it('serves the canonical message envelope and passes only company-scoped filters', async () => {
    service.readCompanyMessages.mockResolvedValue({
      ...metadata,
      scope: { ...metadata.scope, company_id: contactId },
      data: {
        items: [
          {
            id: '00000000-0000-4000-8000-000000000501',
            kind: 'messages',
            occurred_at: now,
            subject: 'Offer',
            direction: 'inbound',
            message_count_in_scope: 1,
            message_count_total: null,
            metric_scope: 'filtered',
            latest_message_id: '00000000-0000-4000-8000-000000000501',
          },
        ],
        count: { value: 1, relation: 'lower_bound' },
        page_info: {
          mode: 'cursor',
          page: null,
          page_size: 25,
          dataset_revision: 'dataset-a',
          has_more: false,
          next_cursor: null,
          full_view_href: null,
        },
      },
    })
    const server = await companyApp()
    const response = await server.inject({
      method: 'GET',
      url: `/api/companies/${contactId}/communication?section=messages&perspective=personal&account_ids=${account}`,
    })
    expect(response.statusCode).toBe(200)
    expect(response.json().data.items[0]).toMatchObject({
      evidence_href: '/emails?message=00000000-0000-4000-8000-000000000501',
      evidence_kind: 'message',
    })
    expect(service.readCompanyMessages).toHaveBeenCalledWith(expect.anything(), contactId, {
      section: 'messages',
      limit: 25,
      cursor: undefined,
      direction: undefined,
      accountIds: [account],
      from: undefined,
      to: undefined,
    })
  })

  it('rejects non-message sections and maps unreadable company scope without leaking it', async () => {
    const server = await companyApp()
    for (const url of [
      `/api/companies/${contactId}/communication?section=threads&perspective=personal`,
      `/api/companies/${contactId}/communication?section=messages&perspective=personal&address_ids=${account}`,
    ]) {
      const invalid = await server.inject({ method: 'GET', url })
      expect(invalid.statusCode, url).toBe(400)
    }
    expect(service.readCompanyMessages).not.toHaveBeenCalled()

    service.readCompanyMessages.mockRejectedValueOnce(new ContactScopeError('not_found'))
    const missing = await server.inject({
      method: 'GET',
      url: `/api/companies/${contactId}/communication?section=messages&perspective=personal`,
    })
    expect(missing.statusCode).toBe(404)
  })
})

describe('contact communication metrics route', () => {
  it('turns local dates in their zone into a half-open UTC window and passes the same filters', async () => {
    service.metrics.mockResolvedValue({
      ...metadata,
      data: {
        contact_id: contactId,
        exchange: {
          state: 'measured',
          inbound: { value: 2, relation: 'lower_bound' },
          outbound: { value: 2, relation: 'lower_bound' },
          ratio_bps: { inbound: 5000, outbound: 5000 },
        },
        reply_latency: {
          definition: 'header_reply_pairs_v1',
          unit: 'seconds',
          min_sample: 3,
          yours: {
            state: 'insufficient_sample',
            median_seconds: null,
            sample_size: 0,
            reason_code: 'source_sync_incomplete',
          },
          theirs: {
            state: 'insufficient_sample',
            median_seconds: null,
            sample_size: 1,
            reason_code: 'source_sync_incomplete',
          },
        },
      },
    })
    const server = await app()
    const response = await server.inject({
      method: 'GET',
      url: `/api/contacts/${contactId}/communication/metrics?perspective=personal&account_ids=${account}&from_date=2030-03-31&to_date=2030-03-31&time_zone=Europe/Vienna`,
    })
    expect(response.statusCode).toBe(200)
    expect(response.json().data.exchange.ratio_bps).toEqual({ inbound: 5000, outbound: 5000 })
    expect(service.metrics).toHaveBeenCalledWith(expect.anything(), contactId, {
      accountIds: [account],
      addressIds: undefined,
      // 31 March 2030 is the spring DST switch in Vienna: 23 hours long.
      from: '2030-03-30T23:00:00.000Z',
      to: '2030-03-31T22:00:00.000Z',
    })
  })

  it('refuses invalid filters before reading and maps scope errors', async () => {
    const server = await app()
    for (const url of [
      `/api/contacts/${contactId}/communication/metrics?from_date=2030-01-02`,
      `/api/contacts/${contactId}/communication/metrics?from_date=2030-01-02&to_date=2030-01-01&time_zone=UTC`,
      `/api/contacts/${contactId}/communication/metrics?section=messages`,
      `/api/contacts/not-a-uuid/communication/metrics`,
    ]) {
      const response = await server.inject({ method: 'GET', url })
      expect(response.statusCode, url).toBe(400)
    }
    expect(service.metrics).not.toHaveBeenCalled()
    service.metrics.mockRejectedValueOnce(new ContactScopeError('not_found'))
    const missing = await server.inject({
      method: 'GET',
      url: `/api/contacts/${contactId}/communication/metrics`,
    })
    expect(missing.statusCode).toBe(404)
    service.metrics.mockRejectedValueOnce(new ContactScopeError('forbidden'))
    const forbidden = await server.inject({
      method: 'GET',
      url: `/api/contacts/${contactId}/communication/metrics?account_ids=${account}`,
    })
    expect(forbidden.statusCode).toBe(403)
  })
})

describe('contact communication list route', () => {
  it('serves each row with its reply context and drilldown', async () => {
    service.read.mockResolvedValue({
      ...metadata,
      data: {
        items: [
          {
            id: '00000000-0000-4000-8000-000000000501',
            kind: 'messages',
            occurred_at: now,
            subject: 'Offer',
            direction: 'inbound',
            message_count_in_scope: 1,
            message_count_total: null,
            metric_scope: 'filtered',
            latest_message_id: '00000000-0000-4000-8000-000000000501',
            reply: {
              message_id: '00000000-0000-4000-8000-000000000501',
              thread_id: '00000000-0000-4000-8000-000000000401',
              subject: 'Offer',
              to: ['anna@invalid.test'],
              account_id: account,
              available: false,
              reason_code: 'sender_reauth_required',
            },
          },
        ],
        count: { value: 1, relation: 'lower_bound' },
        page_info: {
          mode: 'cursor',
          page: null,
          page_size: 25,
          dataset_revision: 'dataset-a',
          has_more: false,
          next_cursor: null,
          full_view_href: null,
        },
      },
    })
    const server = await app()
    const response = await server.inject({
      method: 'GET',
      url: `/api/contacts/${contactId}/communication?section=messages&perspective=personal`,
    })
    expect(response.statusCode).toBe(200)
    expect(response.json().data.items[0]).toMatchObject({
      evidence_href: '/emails?message=00000000-0000-4000-8000-000000000501',
      evidence_kind: 'message',
      reply: { available: false, reason_code: 'sender_reauth_required' },
    })
  })
})
