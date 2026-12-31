vi.mock('../security/serviceRoleKey', () => ({ requestPresentsServiceRoleKey: () => false }))
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { commands, capabilities, CommandError } = vi.hoisted(() => {
  class CommandError extends Error {
    constructor(
      readonly code: string,
      readonly statusCode: number,
      message: string,
      readonly details: Record<string, unknown> = {}
    ) {
      super(message)
    }
  }
  return {
    CommandError,
    commands: {
      status: vi.fn(),
      cancel: vi.fn(),
      reconcile: vi.fn(),
      retry: vi.fn(),
      reopenDraft: vi.fn(),
    },
    capabilities: { read: vi.fn(), attachmentCandidates: vi.fn() },
  }
})

vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: FastifyRequest, _reply: FastifyReply) => {
    request.user = { id: '00000000-0000-4000-8000-000000000002' } as FastifyRequest['user']
    request.tenantId = '00000000-0000-4000-8000-000000000001'
  },
}))
vi.mock('../services/OutboundSendService', () => ({ OutboundSendCommandError: CommandError }))
vi.mock('../services/outbound/delivery/OutboundDeliveryCommands', () => ({
  outboundDeliveryCommands: commands,
}))
vi.mock('../services/outbound/capabilities/OutboundCapabilityService', () => ({
  outboundCapabilityService: capabilities,
}))

import { outboundDeliveryRoutes } from './outbound-delivery'

const actor = {
  tenantId: '00000000-0000-4000-8000-000000000001',
  userId: '00000000-0000-4000-8000-000000000002',
}
const sendId = '00000000-0000-4000-8000-000000000009'
const contactId = '00000000-0000-4000-8000-000000000005'

describe('outbound delivery routes', () => {
  let app: ReturnType<typeof Fastify>
  beforeEach(async () => {
    vi.clearAllMocks()
    app = Fastify()
    app.decorateRequest('user', undefined)
    app.decorateRequest('tenantId', undefined)
    await app.register(outboundDeliveryRoutes)
  })
  afterEach(async () => {
    await app.close()
  })

  it('reads capabilities for the authenticated actor and contact only', async () => {
    capabilities.read.mockResolvedValue({ can_compose: true })
    const response = await app.inject({
      method: 'GET',
      url: `/api/outbound/capabilities?contact_id=${contactId}`,
    })
    expect(response.statusCode).toBe(200)
    expect(capabilities.read).toHaveBeenCalledWith(actor, { contactId, draftId: undefined })
    const forged = await app.inject({
      method: 'GET',
      url: `/api/outbound/capabilities?tenant_id=${contactId}`,
    })
    expect(forged.statusCode).toBe(400)
  })

  it('answers a cancel before M2 with the honest schema_pending reason', async () => {
    commands.cancel.mockRejectedValue(
      new CommandError('CANCEL_NOT_AVAILABLE', 409, 'Not available yet', {
        reason_code: 'schema_pending',
        pending_migration: 'M2',
      })
    )
    const response = await app.inject({
      method: 'POST',
      url: `/api/outbound/send/${sendId}/cancel`,
      payload: {},
    })
    expect(response.statusCode).toBe(409)
    expect(response.json()).toEqual({
      error: {
        code: 'CANCEL_NOT_AVAILABLE',
        message: 'Not available yet',
        reason_code: 'schema_pending',
        pending_migration: 'M2',
      },
    })
    expect(commands.cancel).toHaveBeenCalledWith(actor, sendId)
  })

  it('validates reconciliation evidence before any command runs', async () => {
    const response = await app.inject({
      method: 'POST',
      url: `/api/outbound/send/${sendId}/reconcile`,
      payload: { resolution: 'sent', evidence: { source: 'provider_sent_item', reference: '' } },
    })
    expect(response.statusCode).toBe(400)
    expect(commands.reconcile).not.toHaveBeenCalled()
    commands.reconcile.mockResolvedValue({ id: sendId, state: 'sent' })
    const ok = await app.inject({
      method: 'POST',
      url: `/api/outbound/send/${sendId}/reconcile`,
      payload: {
        resolution: 'sent',
        evidence: {
          source: 'provider_sent_item',
          reference: 'gmail-1',
          detail: 'Found in the Sent folder',
          observed_at: '2026-09-19T10:00:00.000Z',
        },
      },
    })
    expect(ok.statusCode).toBe(200)
  })

  it('passes the duplicate-risk acknowledgement through and rejects unknown fields', async () => {
    commands.retry.mockResolvedValue({ id: sendId, state: 'queued' })
    const response = await app.inject({
      method: 'POST',
      url: `/api/outbound/send/${sendId}/retry`,
      payload: { acknowledge_duplicate_risk: true },
    })
    expect(response.statusCode).toBe(200)
    expect(commands.retry).toHaveBeenCalledWith(actor, sendId, { acknowledge_duplicate_risk: true })
    const forged = await app.inject({
      method: 'POST',
      url: `/api/outbound/send/${sendId}/retry`,
      payload: { status: 'sent' },
    })
    expect(forged.statusCode).toBe(400)
  })

  it('maps a missing send to 404 and a malformed id to 400', async () => {
    commands.status.mockRejectedValue(new CommandError('SEND_NOT_FOUND', 404, 'Send not found'))
    expect(
      (await app.inject({ method: 'GET', url: `/api/outbound/send/${sendId}` })).statusCode
    ).toBe(404)
    expect((await app.inject({ method: 'GET', url: '/api/outbound/send/nope' })).statusCode).toBe(
      400
    )
  })

  it('pages attachment candidates with a bounded limit', async () => {
    capabilities.attachmentCandidates.mockResolvedValue({ items: [], total: 0, next_cursor: null })
    const response = await app.inject({
      method: 'GET',
      url: '/api/outbound/attachment-candidates?search=offer&limit=10&cursor=20',
    })
    expect(response.statusCode).toBe(200)
    expect(capabilities.attachmentCandidates).toHaveBeenCalledWith(actor, {
      search: 'offer',
      limit: 10,
      cursor: '20',
    })
    expect(
      (await app.inject({ method: 'GET', url: '/api/outbound/attachment-candidates?limit=500' }))
        .statusCode
    ).toBe(400)
  })
})
